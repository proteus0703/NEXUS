import { randomBytes } from "node:crypto";
import { lstatSync, promises, readdirSync, renameSync, rmdirSync, unlinkSync, type Dirent, type Stats } from "node:fs";
import { sep, toNamespacedPath } from "node:path";

/**
 * Runs every clean-up step, in order, whatever the earlier ones did. A step that fails must not leave a server, browser or
 * folder behind: the failures are thrown once everything has had its turn.
 */
export async function runAll(...steps: Array<() => unknown>): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try { await step(); }
    catch (e) { failures.push(e); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} clean-up steps failed: ${failures.map((e) => (e as Error)?.message ?? String(e)).join("; ")}`);
}

const SEP = Buffer.from(sep);
const inside = (folder: Buffer, name: Buffer): Buffer => Buffer.concat([folder, SEP, name]);
/** A folder further than this below the top, in bytes of path, is first moved up to it. */
const LONGEST = 2000;

/** How many files are unlinked at once off the event loop. */
const AT_ONCE = 8;

/** What the removal asks for. It is resumed with what the call gave back. */
type Call =
  | [op: "look" | "list" | "rmdir", path: Buffer]
  | [op: "unlink", paths: Buffer[]]
  | [op: "rename", path: Buffer, to: Buffer];

/**
 * One pass at removing `path`, whatever a program made of it. Nothing recurses and no path grows without bound: a folder
 * far down is first moved up to the top, so a tree of any depth is taken apart from paths that can be named. Not every
 * folder is moved, because moving one costs as much as it is deep. Names are handled as bytes, since Windows allows names
 * that are no valid text. A link or junction is removed and never followed.
 *
 * It is written once and makes no call itself, so that the same steps can be taken in one piece or off the event loop.
 */
function* removal(path: string): Generator<Call, void, unknown> {
  const top = Buffer.from(toNamespacedPath(path));
  const found = (yield ["look", top]) as Stats | undefined;
  if (!found) return;
  if (!found.isDirectory()) { yield ["unlink", [top]]; return; }
  const moved = `.nexus-removing-${randomBytes(8).toString("hex")}-`;
  let count = 0;
  const raised: Buffer[] = [top];
  for (let r = 0; r < raised.length; r++) {
    const folders = [raised[r]!];
    for (let i = 0; i < folders.length; i++) {
      const files: Buffer[] = [];
      // The listing says what each entry is, which spares a call for each. A link is listed as a link.
      for (const listed of (yield ["list", folders[i]!]) as Dirent<NonSharedBuffer>[]) {
        const entry = inside(folders[i]!, listed.name);
        let folder = listed.isDirectory();
        // Anything but a file or a folder is looked at for itself: it may yet be a folder, to be emptied first.
        if (!folder && !listed.isFile()) folder = ((yield ["look", entry]) as Stats | undefined)?.isDirectory() === true;
        if (!folder) files.push(entry);
        else if (entry.length - top.length <= LONGEST) folders.push(entry);
        else {
          const up = inside(top, Buffer.from(`${moved}${count++}`));
          yield ["rename", entry, up];
          raised.push(up);
        }
      }
      for (let n = 0; n < files.length; n += AT_ONCE) yield ["unlink", files.slice(n, n + AT_ONCE)];
    }
    // The deepest first; the top itself last of all, once what was moved up to it is gone too.
    for (let i = folders.length - 1; i >= 0; i--) if (folders[i] !== top) yield ["rmdir", folders[i]!];
  }
  yield ["rmdir", top];
}

/** The call made here and now. */
function now(call: Call): unknown {
  switch (call[0]) {
    case "look": return lstatSync(call[1], { throwIfNoEntry: false });
    case "list": return readdirSync(call[1], { encoding: "buffer", withFileTypes: true });
    case "unlink": return call[1].forEach((file) => unlinkSync(file));
    case "rmdir": return rmdirSync(call[1]);
    case "rename": return renameSync(call[1], call[2]);
  }
}

/** The call made off the event loop: it waits there, and NEXUS goes on answering. */
async function later(call: Call): Promise<unknown> {
  switch (call[0]) {
    case "look": return promises.lstat(call[1]).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return undefined;
      throw e;
    });
    case "list": return promises.readdir(call[1], { encoding: "buffer", withFileTypes: true });
    case "unlink": {
      // All are waited for, so that nothing of a pass that failed is still going on when the next begins.
      const failed = (await Promise.allSettled(call[1].map((file) => promises.unlink(file)))).find((done) => done.status === "rejected");
      if (failed) throw failed.reason;
      return undefined;
    }
    case "rmdir": return promises.rmdir(call[1]);
    case "rename": return promises.rename(call[1], call[2]);
  }
}

const HELD = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "EMFILE", "ENFILE"]);

/** After a pass that failed: true to wait before the next, false to go again at once; throws when there is to be no next. */
function waitBeforeAgain(e: unknown, attempt: number, attempts: number): boolean {
  const code = (e as NodeJS.ErrnoException).code ?? "";
  if (code === "ENOENT" && attempt < attempts) return false; // something else is removing it too
  if (attempt >= attempts || !HELD.has(code)) throw e;
  return true;
}

/** Runs a pass until it goes through, waiting here between tries while something still holds what it works on. */
function retried(pass: () => void, attempts: number, delayMs: number): void {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 1; ; attempt++) {
    try { return pass(); }
    catch (e) { if (waitBeforeAgain(e, attempt, attempts)) Atomics.wait(pause, 0, 0, delayMs); }
  }
}

/**
 * Moves a folder out of the way, trying again as a removal does. It costs little however much the folder holds, so it is
 * how a folder is taken out of use before it is removed off the event loop.
 */
export function moveFolder(from: string, to: string, attempts = 30, delayMs = 100): void {
  retried(() => renameSync(toNamespacedPath(from), toNamespacedPath(to)), attempts, delayMs);
}

/**
 * Removes a folder and everything in it, trying again for a while when something still holds it: Windows releases a file a
 * moment after the process using it is gone. `rmSync` is not used: it ended the process on a very deep tree.
 * The waiting is bounded (by default under three seconds) and the last failure is thrown.
 *
 * Nothing else happens until it returns. While NEXUS is serving, use `removeFolderAsync`.
 */
export function removeFolder(path: string, attempts = 30, delayMs = 100): void {
  retried(() => {
    const calls = removal(path);
    for (let next = calls.next(); !next.done; next = calls.next(now(next.value)));
  }, attempts, delayMs);
}

/** As `removeFolder`, with every call and every wait off the event loop. It takes longer and holds nothing up. */
export async function removeFolderAsync(path: string, attempts = 30, delayMs = 100): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const calls = removal(path);
      for (let next = calls.next(); !next.done; next = calls.next(await later(next.value)));
      return;
    } catch (e) {
      if (waitBeforeAgain(e, attempt, attempts)) await new Promise((resolve) => { setTimeout(resolve, delayMs); });
    }
  }
}
