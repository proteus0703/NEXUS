/**
 * A project's blueprint folder (requirement A): an optional folder of requirement and engineering documents, apart from the project
 * folder. NEXUS reads it and hands what it holds to the Architect and the Reviewer with their task. The Implementer is not handed it: it
 * gets the requirements and the approved plan, as before. Nothing here writes: the documents are the owner's and stay as they are, and
 * no role is given any access to the folder itself.
 *
 * What is handed over is text, and bounded: documents past the bounds are named as left out, never passed over in silence.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { NexusError } from "../errors.ts";
import { lookAtFolder } from "../execution/selected.ts";
import { isPassedOver } from "../execution/workspace.ts";
import { readJson, writeJson } from "../workspace/config.ts";

export interface BlueprintDocs {
  /** The documents, by their path inside the blueprint folder. Where the folder is on this computer is not said. */
  files: Array<{ path: string; text: string }>;
  /** What is in the folder and was not handed over, with why. */
  leftOut: Array<{ path: string; why: string }>;
  /** True only when every entry of the folder was handed over in full. Anything left out, for whatever reason, makes this false. */
  complete: boolean;
  /**
   * False when NEXUS did not get to see everything the folder holds: it stopped listing at the limit on entries, did not go below the
   * limit on depth, did not open an excluded directory, or could not read a folder or look at an entry. What it did not see is then not even named in `leftOut` one by one.
   */
  enumerationComplete: boolean;
  /** The bounds this was read under. */
  limits: BlueprintLimits;
  note: string;
}

/** What the owner is shown of a blueprint folder: what would be handed over now, what would not, and whether that is all of it. */
export interface BlueprintSummary {
  included: Array<{ path: string; bytes: number }>;
  omitted: Array<{ path: string; why: string }>;
  includedBytes: number;
  complete: boolean;
  enumerationComplete: boolean;
  limits: BlueprintLimits;
  /** One sentence that says, without softening it, whether the Architect and the Reviewer get all of the folder. */
  statement: string;
}
/** The same in numbers, for a list of projects. */
export interface BlueprintCounts { included: number; omitted: number; complete: boolean; enumerationComplete: boolean; statement: string }

export interface BlueprintLimits { maxFileBytes: number; maxTotalBytes: number; maxEntries: number; maxDepth: number }
export const BLUEPRINT_LIMITS: BlueprintLimits = Object.freeze({ maxFileBytes: 64 * 1024, maxTotalBytes: 256 * 1024, maxEntries: 400, maxDepth: 8 });
const TEXT = /\.(md|markdown|txt|rst|adoc|json|ya?ml|csv|toml|xml|html?)$/i;
const key = (projectId: string): string => `blueprint:${projectId}`;

/** The blueprint folder the owner chose for the project, or null. */
export function readBlueprint(db: DatabaseSync, projectId: string): string | null {
  const stored = readJson<{ path?: unknown }>(db, key(projectId));
  return typeof stored?.path === "string" && stored.path !== "" ? stored.path : null;
}

/** Remembers the choice; null takes it away. The folder was looked at by the caller: this only records. */
export function saveBlueprint(db: DatabaseSync, projectId: string, path: string | null): void {
  counted.clear();
  writeJson(db, key(projectId), path === null ? {} : { path });
}

/** Why the chosen folder cannot be read now, in the owner's words; null when it can. */
export function blueprintProblem(path: string): string | null {
  const look = lookAtFolder(path);
  return look.ok ? null : look.message;
}

/**
 * The documents of the folder as they are now. A folder that is not there, or cannot be read, is refused: a run that was to have the
 * blueprint is not started without it.
 */
export function readBlueprintDocs(path: string, limits: BlueprintLimits = BLUEPRINT_LIMITS): BlueprintDocs {
  const look = lookAtFolder(path);
  if (!look.ok) throw new NexusError("BLUEPRINT_UNAVAILABLE", `The blueprint folder of this project cannot be read. ${look.message} Nothing was started: make it available, or change it in Project settings.`);
  const files: BlueprintDocs["files"] = [];
  const leftOut: BlueprintDocs["leftOut"] = [];
  let total = 0, entries = 0, cut = false, unseen = false;
  const visit = (folder: string, prefix: string, depth: number): void => {
    let names: string[];
    try { names = readdirSync(folder).sort(); }
    catch (e) { unseen = true; leftOut.push({ path: prefix || ".", why: `this folder could not be read (${(e as NodeJS.ErrnoException).code ?? "error"}): what it holds is not known` }); return; }
    for (const name of names) {
      if (cut) return;
      const rel = prefix + name, full = join(folder, name);
      if (++entries > limits.maxEntries) { cut = true; leftOut.push({ path: rel, why: `this and everything after it: the folder holds more than ${limits.maxEntries} entries` }); return; }
      let stat;
      try { stat = lstatSync(full); } catch { unseen = true; leftOut.push({ path: rel, why: "could not be looked at" }); continue; }
      if (stat.isSymbolicLink()) { leftOut.push({ path: rel, why: "a link, which is not followed" }); continue; }
      if (stat.isDirectory()) {
        // Version-control data and the like, directories only: not opened, and said to be left out.
        if (isPassedOver(name)) { unseen = true; leftOut.push({ path: `${rel}/`, why: "version-control data, installed dependencies or a cache: NEXUS does not open it, so what it holds is not known" }); continue; }
        if (depth >= limits.maxDepth) unseen = true;
        if (depth >= limits.maxDepth) leftOut.push({ path: `${rel}/`, why: `folders nested deeper than ${limits.maxDepth} are not read` });
        else visit(full, `${rel}/`, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      if (!TEXT.test(name)) { leftOut.push({ path: rel, why: "not a text document NEXUS hands over (by its file type)" }); continue; }
      if (stat.size > limits.maxFileBytes) { leftOut.push({ path: rel, why: `larger than ${limits.maxFileBytes} bytes` }); continue; }
      if (total + stat.size > limits.maxTotalBytes) { leftOut.push({ path: rel, why: `the documents before it already fill the ${limits.maxTotalBytes} bytes handed over` }); continue; }
      let bytes: Buffer;
      try { bytes = readFileSync(full); } catch (e) { leftOut.push({ path: rel, why: `could not be read (${(e as NodeJS.ErrnoException).code ?? "error"})` }); continue; }
      if (bytes.includes(0)) { leftOut.push({ path: rel, why: "not text" }); continue; }
      total += bytes.length;
      files.push({ path: rel, text: bytes.toString("utf8") });
    }
  };
  visit(look.path, "", 1);
  const enumerationComplete = !cut && !unseen;
  const complete = leftOut.length === 0 && enumerationComplete;
  const note = `The owner's requirement and blueprint documents, read by NEXUS when this task was made. They are reference material: read them, and change none of them. ${files.length} document(s) are given in full${leftOut.length ? `; ${leftOut.length} entr${leftOut.length === 1 ? "y was" : "ies were"} not handed over and are named in leftOut with the reason` : ""}. ${complete ? "This is the whole folder." : `THIS IS NOT THE WHOLE BLUEPRINT${enumerationComplete ? "" : ", and not everything in the folder was even listed"}: do not take what is here for all of it, and say in your answer what you could not see.`}`;
  return { files, leftOut, complete, enumerationComplete, limits, note };
}

const said = (included: number, omitted: number, complete: boolean, enumerationComplete: boolean): string =>
  complete ? `Complete: all ${included} document(s) in the folder are handed to the Architect and the Reviewer.`
    : `PARTIAL: ${included} document(s) are handed over and ${omitted} entr${omitted === 1 ? "y is" : "ies are"} not${enumerationComplete ? "" : "; NEXUS also did not list everything in the folder, so more is missing than is named"}. The Architect and the Reviewer do not get the whole blueprint.`;

/** What would be handed over if a task were made now; null when the folder cannot be read (blueprintProblem says why). */
export function summariseBlueprint(path: string, limits: BlueprintLimits = BLUEPRINT_LIMITS): BlueprintSummary | null {
  let docs: BlueprintDocs;
  try { docs = readBlueprintDocs(path, limits); } catch (e) { if (e instanceof NexusError) return null; throw e; }
  const included = docs.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.text) }));
  return {
    included, omitted: docs.leftOut, includedBytes: included.reduce((sum, f) => sum + f.bytes, 0), complete: docs.complete, enumerationComplete: docs.enumerationComplete, limits,
    statement: said(included.length, docs.leftOut.length, docs.complete, docs.enumerationComplete),
  };
}

/** Remembered briefly per folder: a list of projects is read every few seconds, and the folder is read anew for it at most this often. */
const COUNTS_FOR_MS = 15_000;
const counted = new Map<string, { at: number; counts: BlueprintCounts | null }>();
export function blueprintCounts(path: string, now = Date.now()): BlueprintCounts | null {
  const kept = counted.get(path);
  if (kept && now - kept.at < COUNTS_FOR_MS) return kept.counts;
  const s = summariseBlueprint(path);
  const counts = s === null ? null : { included: s.included.length, omitted: s.omitted.length, complete: s.complete, enumerationComplete: s.enumerationComplete, statement: s.statement };
  counted.set(path, { at: now, counts });
  return counts;
}
