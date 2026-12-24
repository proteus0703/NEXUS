/**
 * What is new or grown in a run's folders since before a program, for the record when they are found past the disk limit
 * (review D, D-2). It only looks. Nothing here removes or shortens a file: what is new may be what the owner or another
 * run saved while the program ran, or the only copy of what the program moved, and no comparison can tell them apart.
 */
import { promises } from "node:fs";
import { join, toNamespacedPath } from "node:path";
import { MAX_DEPTH } from "../isolation/disk.ts";

const { lstat, readdir } = promises;

/** Beyond this many entries the folders are not looked at, and nothing is listed. */
const MOST = 50_000;
const AT_ONCE = 16;

interface Found { path: string; size: number; ino: bigint }
/** The files of the folders as they were before the program: by what they are, and by where they stood. */
export interface Snapshot { byIno: Map<bigint, number>; byPath: Map<string, number> }
/** A file that is new (`bytes` is its size) or has grown (`bytes` is by how much). */
export interface Added { path: string; bytes: number; fresh: boolean }

/** Every file under the folders, links not followed; null when that cannot be told. */
async function files(folders: readonly string[]): Promise<Found[] | null> {
  const found: Found[] = [];
  const pending = folders.map((path) => ({ path, depth: 0 }));
  let entries = 0;
  while (pending.length) {
    const { path: folder, depth } = pending.pop()!;
    if (depth > MAX_DEPTH) return null;
    let names: string[];
    try { names = await readdir(toNamespacedPath(folder)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; return null; }
    if ((entries += names.length) > MOST) return null;
    for (let i = 0; i < names.length; i += AT_ONCE) {
      const paths = names.slice(i, i + AT_ONCE).map((name) => join(folder, name));
      const stats = await Promise.all(paths.map((path) => lstat(toNamespacedPath(path), { bigint: true }).catch(() => null)));
      for (let k = 0; k < paths.length; k++) {
        const stat = stats[k];
        if (!stat) continue;
        if (stat.isDirectory()) pending.push({ path: paths[k]!, depth: depth + 1 });
        else if (stat.isFile()) found.push({ path: paths[k]!, size: Number(stat.size), ino: stat.ino });
      }
    }
  }
  return found;
}

export async function snapshot(folders: readonly string[]): Promise<Snapshot | null> {
  const found = await files(folders);
  return found && {
    byIno: new Map(found.map((f) => [f.ino, f.size])),
    byPath: new Map(found.map((f) => [f.path.toLowerCase(), f.size])),
  };
}

/** What is new or has grown since `before`, the largest first; null when the folders cannot be looked at. */
export async function addedSince(folders: readonly string[], before: Snapshot): Promise<Added[] | null> {
  const after = await files(folders);
  if (!after) return null;
  const added: Added[] = [];
  for (const file of after) {
    // A file of before, found by what it is, however it is named now; else one that took the place of a file of before.
    const was = before.byIno.get(file.ino) ?? before.byPath.get(file.path.toLowerCase());
    if (was === undefined) added.push({ path: file.path, bytes: file.size, fresh: true });
    else if (file.size > was) added.push({ path: file.path, bytes: file.size - was, fresh: false });
  }
  return added.sort((a, b) => b.bytes - a.bytes);
}
