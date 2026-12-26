/**
 * Where a project's files are kept, for a project in a folder the owner selected. Everything NEXUS makes for it is inside that folder:
 *
 *   <storage>/temp/<run>       what a provider's program writes as temporary files, for one run
 *   <storage>/cache            package caches of the commands a provider runs
 *   <storage>/runs/<run>       NEXUS's run folders, the Reviewer's copy of the project among them
 *   <storage>/removing         leftovers of runs that were cut off, on their way out
 *   <root>/<Project>_Complete  the accepted deliverable
 *
 * <storage> is <root>/.nexus, or another name where that one is the owner's. Both are NEXUS's only as execution/owned.ts says. Nothing is made anywhere else in
 * its place: a folder that is not there, or cannot be written, stops the work with the reason.
 */
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, promises, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { MARKER_FILE } from "../execution/owned.ts";
import { basename, dirname, join } from "node:path";
import { NexusError } from "../errors.ts";
import { fullPath, lookAtFolder } from "../execution/selected.ts";
import { isPassedOver } from "../execution/workspace.ts";
import type { Delivered, PurgeItem, Purged, Size, StorageReport } from "./storage-model.ts";
export type { Delivered, PurgeItem, Purged, Size, StorageReport };

export const completeKey = (projectId: string): string => `complete_folder:${projectId}`;
export const deliveredKey = (projectId: string): string => `complete_delivery:${projectId}`;

/** The delivery folder's name for a project of this name: a name Windows takes, ending in _Complete. */
export const completeName = (projectName: string): string =>
  `${projectName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").slice(0, 60).replace(/[. ]+$/, "").trim() || "Project"}_Complete`;

const there = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const unavailable = (why: string): NexusError => new NexusError("STORAGE_UNAVAILABLE", `${why} Nothing was written anywhere else.`);
const code = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "error";

/** A real folder at `path`, made if nothing is there. Never a link, and never the folders above it. */
function folder(path: string): string {
  const found = there(path);
  if (found && (found.isSymbolicLink() || !found.isDirectory())) throw unavailable(`${path} is not a real folder.`);
  if (!found) {
    try { mkdirSync(path); } catch (e) { if (code(e) !== "EEXIST") throw unavailable(`${path} could not be made (${code(e)}).`); }
  }
  return path;
}

/** The variables that say where temporary files and package caches go. Sign-in and settings folders are not among them. */
export function providerStorage(storage: string, runId: string): { env: Record<string, string>; drop(): void } {
  const temp = folder(join(folder(join(storage, "temp")), runId));
  const cache = folder(join(storage, "cache"));
  return {
    env: {
      TEMP: temp, TMP: temp, TMPDIR: temp, CLAUDE_CODE_TMPDIR: temp,
      npm_config_cache: join(cache, "npm"), PIP_CACHE_DIR: join(cache, "pip"), YARN_CACHE_FOLDER: join(cache, "yarn"),
    },
    drop: () => { try { rmSync(temp, { recursive: true, force: true }); } catch { /* left for Purge development files */ } },
  };
}

// ---- the completed deliverable ---------------------------------------------------------------------------------------------------------

const hashOf = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Why `rel` under `base` cannot be written: something on the way is a link or not a folder. */
function blocked(base: string, rel: string): string | null {
  const parts = rel.split("/");
  let at = base;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const found = there(at);
    if (!found) return null;
    if (found.isSymbolicLink()) return `${rel} is, or is reached through, a link`;
    if (i < parts.length - 1 ? !found.isDirectory() : !found.isFile()) return `${rel} is in the way of a file or folder of another kind`;
  }
  return null;
}

async function filesIn(base: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await promises.readdir(join(base, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await filesIn(base, rel));
    else out.push(rel);
  }
  return out;
}

/**
 * Copies the verified files of the project into its delivery folder and reads each one back. `previous` is what NEXUS wrote there before:
 * a file it did not write, or that has changed since, is never overwritten or removed, and then nothing at all is written.
 */
export async function publish(root: string, name: string, files: ReadonlyMap<string, string>, previous: Readonly<Record<string, readonly string[]>>, claim: () => void): Promise<{ extras: string[] }> {
  if (!lookAtFolder(root).ok) throw unavailable(`${root} is not available.`);
  const dest = join(root, name);
  const conflicts: string[] = [];
  let bytes = 0;
  for (const [rel, hash] of files) {
    bytes += there(join(root, rel))?.size ?? 0;
    const why = blocked(dest, rel);
    if (why !== null) conflicts.push(why);
    else if (there(join(dest, rel))) {
      const held = hashOf(join(dest, rel));
      if (held !== hash && !previous[rel]?.includes(held)) conflicts.push(`${rel} holds something NEXUS did not put there`);
    }
  }
  if (conflicts.length) throw new NexusError("DELIVERY_CONFLICT", `${dest} was left as it is: ${conflicts.slice(0, 5).join("; ")}. Move those files away and build the folder again.`);
  const disk = statfsSync(root);
  if (disk.bavail * disk.bsize < bytes) throw new NexusError("STORAGE_FULL", `there is not room for the delivery folder on this drive: it needs ${bytes} bytes. Nothing was written.`);
  claim();
  for (const [rel, hash] of files) {
    const target = join(dest, rel);
    if (there(target) && hashOf(target) === hash) continue;
    mkdirSync(dirname(target), { recursive: true });
    const part = `${target}.nexus-part`;
    try {
      copyFileSync(join(root, rel), part);
      if (hashOf(part) !== hash) throw new NexusError("DELIVERY_CHANGED", `${rel} changed while it was being copied: the delivery folder is not complete.`);
      renameSync(part, target);
    } finally { rmSync(part, { force: true }); }
  }
  for (const [rel, hashes] of Object.entries(previous)) {
    if (!files.has(rel) && blocked(dest, rel) === null && there(join(dest, rel)) && hashes.includes(hashOf(join(dest, rel)))) rmSync(join(dest, rel));
  }
  return { extras: (await filesIn(dest)).filter((rel) => !files.has(rel) && rel !== MARKER_FILE).slice(0, 50) };
}

/**
 * Keeps the delivery folder out of the status of a repository whose .git is in the project folder, by its own exclude file: nothing tracked
 * and no setting is touched. A repository kept elsewhere (a worktree, or a parent folder) is left alone.
 */
export function excludeFromGit(root: string, name: string): void {
  const git = join(root, ".git");
  if (!there(git)?.isDirectory()) return;
  try {
    const info = folder(join(git, "info"));
    const file = join(info, "exclude");
    if (there(file) && !there(file)!.isFile()) return;
    const line = `/${name.replace(/[*?[\]!#\\]/g, "\\$&")}/`;
    const held = there(file) ? readFileSync(file, "utf8") : "";
    if (!held.split(/\r?\n/).includes(line)) writeFileSync(file, `${held}${held && !held.endsWith("\n") ? "\n" : ""}${line}\n`);
  } catch { /* the delivery stands; the folder then shows in git status */ }
}

const SCANNED_BYTES = 2 * 1024 * 1024;
/** What the delivery leaves behind, and any reference in it to storage that Purge removes. Said, never passed over in silence. */
export async function deliveryNotes(root: string, files: ReadonlyMap<string, string>, storage: string | null): Promise<string[]> {
  const notes: string[] = [];
  const left = (await promises.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && isPassedOver(e.name)).map((e) => e.name);
  if (left.length) notes.push(`Not included: ${left.join(", ")}. Version control and installed dependencies are not part of the delivery.`);
  if (storage !== null) {
    const refers = new RegExp(`${basename(storage).replace(/\./g, "\\.")}[\\\\/]+(temp|cache|runs|removing)(?![\\w-])`);
    const named: string[] = [];
    for (const rel of files.keys()) {
      const path = join(root, rel);
      if ((there(path)?.size ?? SCANNED_BYTES + 1) <= SCANNED_BYTES && refers.test(readFileSync(path, "utf8"))) named.push(rel);
    }
    if (named.length) notes.push(`These delivered files refer to NEXUS's disposable folders, which Purge removes: ${named.slice(0, 10).join(", ")}.`);
  }
  notes.push("The files were copied and compared. They were not installed or run from the delivery folder.");
  return notes;
}

// ---- what is taken up, and what may be removed -------------------------------------------------------------------------------------------


/** The bytes of the files under `path`, no link followed. Null when any part could not be read: a partial figure is not a measurement. */
export async function measure(path: string): Promise<number | null> {
  try {
    const found = await promises.lstat(path);
    if (found.isFile()) return found.size;
    if (!found.isDirectory()) return 0;
    let total = 0;
    for (const name of await promises.readdir(path)) {
      const size = await measure(join(path, name));
      if (size === null) return null;
      total += size;
    }
    return total;
  } catch (e) { return code(e) === "ENOENT" ? 0 : null; }
}

const measured = async (path: string): Promise<Size> => {
  const bytes = await measure(path);
  return bytes === null ? { bytes, basis: "unavailable", note: "part of it could not be read" } : { bytes, basis: "measured" };
};
export const sum = (sizes: readonly Size[]): Size =>
  sizes.some((s) => s.bytes === null) ? { bytes: null, basis: "unavailable", note: "one part could not be measured" }
    : { bytes: sizes.reduce((n, s) => n + s.bytes!, 0), basis: sizes.every((s) => s.basis === "measured") ? "measured" : "estimate" };

export function freeBytes(path: string): number | null {
  try { const disk = statfsSync(path); return disk.bavail * disk.bsize; } catch { return null; }
}

/** The space free where `path` is, or would be made: asked of the nearest folder above it that exists. Null where there is none. */
export function freeAt(path: unknown): number | null {
  const full = fullPath(path);
  if (!full.ok) return null;
  for (let at = full.path; ; at = dirname(at)) {
    if (there(at)) return freeBytes(at);
    if (dirname(at) === at) return null;
  }
}

/** `history`: the folder of the evidence NEXUS keeps for the project outside it. `home`: the owner's profile, where providers keep theirs. */
export async function storageReport(root: string, name: string, storage: string | null, history: string | null, home = process.env.USERPROFILE ?? process.env.HOME ?? ""): Promise<StorageReport> {
  const gone = !lookAtFolder(root).ok;
  const missing: Size = { bytes: null, basis: "unavailable", note: "the project folder is not available" };
  const kept = async (part: string): Promise<Size> => (gone ? missing : storage === null ? { bytes: 0, basis: "measured" } : measured(join(storage, part)));
  const [total, completed] = gone ? [missing, missing] : [await measured(root), await measured(join(root, name))];
  const [temp, cache, runs, removing] = [await kept("temp"), await kept("cache"), await kept("runs"), await kept("removing")];
  // Claude Code names a project's transcripts after its folder. That naming is its own and not promised, so this is an estimate.
  const transcripts = join(home, ".claude", "projects", root.replace(/[^A-Za-z0-9]/g, "-"));
  const claude: Size = there(transcripts) ? { ...await measured(transcripts), basis: "estimate", note: transcripts }
    : { bytes: null, basis: "unavailable", note: "no folder of transcripts was found under the expected name" };
  return {
    folder: root, freeBytes: gone ? null : freeBytes(root), total, completed, temporary: sum([temp, cache]), runFolders: sum([runs, removing]),
    history: history === null ? { bytes: null, basis: "unavailable" } : { ...await measured(history), note: "evidence files, in NEXUS's data folder; the records themselves are in its shared database and have no size per project" },
    reclaimable: sum([temp, cache, runs, removing]),
    providers: [
      { provider: "Claude Code transcripts", ...claude },
      { provider: "Codex sessions", bytes: null, basis: "unavailable", note: "kept by date under .codex in your profile, not by project" },
      { provider: "Ollama", bytes: null, basis: "unavailable", note: "models and logs are Ollama's own and belong to no project" },
    ],
  };
}

export const DISPOSABLE = ["temp", "cache", "runs", "removing"] as const;
export const PURGE_KEEPS = ["the source and every other file of the project", "the delivery folder", "version-control data", "NEXUS's records and evidence", "the providers' own conversations"];

export const sizeText = (bytes: number): string => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KiB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB` : `${(bytes / 1024 ** 3).toFixed(2)} GiB`);

/** The list the owner confirmed, as sent back. */
export function purgeRequest(files: unknown): PurgeItem[] {
  if (!Array.isArray(files) || files.length === 0 || files.length > DISPOSABLE.length
    || !files.every((f: unknown) => typeof f === "object" && f !== null && typeof (f as PurgeItem).path === "string" && (f as PurgeItem).path.length <= 100 && Number.isSafeInteger((f as PurgeItem).bytes) && (f as PurgeItem).bytes >= 0)) {
    throw new NexusError("INVALID_INPUT", "give the list of folders to purge, as it was shown");
  }
  return (files as PurgeItem[]).map((f) => ({ path: f.path, bytes: f.bytes }));
}

/** What Purge development files would delete: the disposable folders of NEXUS's own storage folder, and nothing else. */
export async function purgePlan(storage: string | null): Promise<PurgeItem[]> {
  if (storage === null) return [];
  const out: PurgeItem[] = [];
  for (const name of DISPOSABLE) {
    const path = join(storage, name);
    if (!there(path)?.isDirectory()) continue;
    const bytes = await measure(path);
    if (bytes === null) throw unavailable(`${path} could not be read completely.`);
    out.push({ path: `${basename(storage)}/${name}`, bytes });
  }
  return out;
}

/** Deletes what `purgePlan` lists and says what became of each. A link inside is removed as a link, never followed. Cut short, it is run again. */
export async function purge(storage: string | null): Promise<Purged> {
  const done: Purged = { removed: [], kept: [], reclaimed: 0 };
  for (const item of await purgePlan(storage)) {
    const path = join(storage!, basename(item.path));
    let why = "";
    try { await promises.rm(path, { recursive: true, force: true, maxRetries: 3 }); }
    catch (e) { why = `it could not be removed (${code(e)})`; }
    const left = there(path) ? await measure(path) : 0;
    done.reclaimed += Math.max(0, item.bytes - (left ?? item.bytes));
    if (there(path)) done.kept.push({ path: item.path, bytes: left ?? item.bytes, why: why || "it is still there" });
    else done.removed.push(item);
  }
  return done;
}
