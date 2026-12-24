/**
 * The lock files a git process leaves when it is ended before it can take them away (review D, D-1). Every later commit
 * and switch fails on one. Only a lock that NEXUS's own ended git can have made is removed: one that was not there before
 * it started, and that no process holds open.
 */
import { closeSync, constants, existsSync, openSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { moveFolder, removeFolder } from "../cleanup.ts";

/** UV_FS_O_EXLOCK: with it, an open succeeds only while no other handle is open on the file (Windows). */
const ALONE = process.platform === "win32" ? 0x10000000 : 0;

/** Every lock file of a repository, but those among the objects, which stop nothing. Relative paths with "/". */
export function lockFiles(gitDir: string): string[] {
  const found: string[] = [];
  const walk = (folder: string, rel: string): void => {
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const at = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (at !== "objects") walk(join(folder, entry.name), at); }
      else if (entry.isFile() && entry.name.endsWith(".lock")) found.push(at);
    }
  };
  walk(gitDir, "");
  return found;
}

/** Removes the named locks. `held`: what some process has open, or what could not be removed, and so stays. */
export function removeLocks(gitDir: string, locks: string[]): { removed: string[]; held: string[] } {
  const removed: string[] = [], held: string[] = [];
  for (const lock of locks) {
    const path = join(gitDir, lock);
    try {
      closeSync(openSync(path, constants.O_RDONLY | ALONE));
      unlinkSync(path);
      removed.push(lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") held.push(lock);
    }
  }
  return { removed, held };
}

/** What is put on record of it. */
export function lockNotes({ removed, held }: { removed: string[]; held: string[] }): Array<{ summary: string; outcome: string }> {
  return [
    ...(removed.length ? [{ summary: `git was ended while it was at work; the lock it left was removed: ${removed.join(", ")}`, outcome: "done" }] : []),
    ...(held.length ? [{ summary: `a lock of the repository is open in another process or cannot be removed, and was left: ${held.join(", ")}. Git will refuse until it is gone`, outcome: "failed" }] : []),
  ];
}

/**
 * Frees the name and the branch of a worktree git was still making when it was ended: git marks one "initializing" until it
 * is complete. Git's own record of it is removed. Its folder is renamed and nothing in it is removed: it may hold what
 * someone else put there since. Returns the folder's new name, "" when git had made no folder, null when there was no
 * such worktree. A name with a "." in it is not one a worktree can be asked for under.
 */
export function setAsideHalfMade(gitDir: string, worktrees: string, name: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) return null;
  const kept = join(gitDir, "worktrees", name);
  try { if (readFileSync(join(kept, "locked"), "utf8").trim() !== "initializing") return null; }
  catch { return null; }
  const folder = join(worktrees, name);
  const aside = existsSync(folder) ? `${name}.unfinished-${Date.now().toString(36)}` : "";
  if (aside) moveFolder(folder, join(worktrees, aside));
  removeFolder(kept);
  return aside;
}

/** What is put on record of a half-made worktree, after `what` ended it. */
export function halfMadeNote(what: string, aside: string): string {
  return `${what}: ${aside ? `its folder was set aside as ${aside}, with everything in it, and ` : ""}its name and branch are free again`;
}
