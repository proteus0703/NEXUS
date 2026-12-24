// Test-kit only: temp directories INSIDE the project tree (the assignment forbids work outside it).
import { removeFolder } from "../src/cleanup.ts";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const VAR = join(dirname(fileURLToPath(import.meta.url)), "..", "var", "test");

/**
 * Removes a disposable test folder. git makes its objects read-only, and a restricted account may be refused their removal
 * for that (NEXUS-09C): where a removal is refused on a read-only file with no other name, the file is made writable and
 * the removal goes on. Anything else that stops it is thrown, after the usual retries.
 */
export function removeDisposable(dir: string, remove: typeof removeFolder = removeFolder): void {
  for (;;) {
    try { return remove(dir, 1); }
    catch (e) {
      const { code, path } = e as NodeJS.ErrnoException;
      const found = code === "EPERM" && path !== undefined ? lstatSync(path, { throwIfNoEntry: false }) : undefined;
      // A second name would be a file that may lie outside the folder: its attributes are not this cleanup's to change.
      if (found === undefined || !found.isFile() || found.nlink !== 1 || (found.mode & 0o200) !== 0) break;
      chmodSync(path!, 0o600);
    }
  }
  remove(dir);
}

export function tempDir(prefix = "t-"): { dir: string; cleanup: () => void } {
  mkdirSync(VAR, { recursive: true });
  const dir = mkdtempSync(join(VAR, prefix));
  // Windows releases a file a moment after the process using it is gone: retried, for a few seconds at most.
  return { dir, cleanup: () => removeDisposable(dir) };
}
