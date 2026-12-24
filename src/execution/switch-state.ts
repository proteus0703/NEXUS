/**
 * What a branch switch was going to do, kept on disk while its files are written, so that a switch which never finished can
 * be compared with the workspace it left. Comparing writes nothing over and removes nothing: whatever is ambiguous stays as it is, for the owner to decide.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { asideName, fileHashesAsync, giveBack, keepCopy, keptName, type Changes } from "./workspace.ts";

export type StoredSwitch = { from: string; to: string; token: string } & Changes["plan"];

export interface Compared {
  /** Where the workspace stands: all as before the switch, all as after it, or neither. */
  side: "from" | "to" | "mixed";
  /** Files that hold neither what they held before the switch nor what it was going to write. */
  differing: string[];
  /** Copies left aside that hold something of their own, by their path in the workspace. */
  kept: string[];
}

const fileOf = (root: string, record: string): string => join(root, "switches", `${record}.json`);

export function saveSwitch(root: string, record: string, plan: StoredSwitch): void {
  mkdirSync(join(root, "switches"), { recursive: true });
  const file = fileOf(root, record);
  writeFileSync(`${file}.tmp`, JSON.stringify(plan), { flush: true });
  renameSync(`${file}.tmp`, file);
}

export function loadSwitch(root: string, record: string): StoredSwitch | null {
  try { return JSON.parse(readFileSync(fileOf(root, record), "utf8")) as StoredSwitch; }
  catch { return null; }
}

export function forgetSwitch(root: string, record: string): void {
  try { rmSync(fileOf(root, record), { force: true }); } catch { /* it describes a switch nothing asks about any more */ }
}

/** The folder a project's replaced files are kept in, outside its workspace. */
export const keptFolder = (root: string, project: string): string => join(root, "switch-kept", project);

const hashOf = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Gives a missing file back from where the switch stored it, when one stored under its name holds what it held. */
function takeStored(folder: string, rel: string, was: string, target: string): void {
  const name = keptName(rel);
  try {
    for (const entry of readdirSync(folder)) {
      if (entry !== name && !(entry.startsWith(`${name}.`) && /^\d+$/.test(entry.slice(name.length + 1)))) continue;
      if (hashOf(join(folder, entry)) !== was) continue;
      mkdirSync(dirname(target), { recursive: true });
      giveBack(join(folder, entry), target);
      return;
    }
  } catch { /* the file stays missing, and the comparison says so */ }
}

export async function compareWithSwitch(workspace: string, plan: StoredSwitch, keep = join(dirname(workspace), ".switch-kept")): Promise<Compared> {
  const at = (rel: string): string => join(workspace, ...rel.split("/"));
  const expected = new Map<string, string | null>([...plan.removed, ...plan.written.map(([rel, old]) => [rel, old] as [string, string | null])]);
  const written = new Set(plan.written.map(([rel]) => rel));
  const kept: string[] = [];
  // What was cut off while a file was aside: it gets its name back, or is kept outside when it is only the old content.
  for (const [rel, old] of expected) {
    const aside = asideName(at(rel), plan.token);
    if (lstatSync(aside, { throwIfNoEntry: false }) === undefined) {
      // Cut off after the original was stored and before the new file was written: the original comes back.
      if (old !== null && written.has(rel) && !existsSync(at(rel))) takeStored(join(keep, plan.token), rel, old, at(rel));
      continue;
    }
    if (!existsSync(at(rel)) && giveBack(aside, at(rel))) continue;
    // Where it cannot be stored it stays where it is, and is listed.
    try {
      if (old !== null && lstatSync(aside).isFile() && hashOf(aside) === old) { keepCopy(aside, join(keep, plan.token), rel); continue; }
    } catch { /* listed below */ }
    kept.push(asideName(rel, plan.token));
  }
  const now = await fileHashesAsync(workspace);
  let old = 0, done = 0;
  const differing: string[] = [];
  const entries: Array<[string, string | null, string | null]> = [
    ...plan.removed.map(([rel, was]): [string, string | null, string | null] => [rel, was, null]),
    ...plan.written.map(([rel, was, will]): [string, string | null, string | null] => [rel, was, will]),
  ];
  for (const [rel, was, will] of entries) {
    const holds = now.get(rel) ?? null;
    if (holds === was) old += 1;
    else if (holds === will) done += 1;
    else differing.push(rel);
  }
  const side = differing.length === 0 && done === 0 && kept.length === 0 ? "from"
    : differing.length === 0 && old === 0 && kept.length === 0 ? "to" : "mixed";
  return { side, differing, kept };
}
