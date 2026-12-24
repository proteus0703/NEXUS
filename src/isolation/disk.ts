/** How much a set of folders holds, as NEXUS counts it. Links are never followed. */
import { lstatSync, promises, readdirSync, type Stats } from "node:fs";
import { sep, toNamespacedPath } from "node:path";

/** What a look fails with when the entry has gone since its name was read. */
const GONE = new Set(["ENOENT", "ENOTDIR"]);
/** And when something holds it to itself, or is still removing it. It is looked at again, and never taken for gone. */
const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);
const code = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "";
export const gone = (e: unknown): boolean => GONE.has(code(e));
const held = (e: unknown): boolean => e instanceof Error && HELD.has(code(e));
/** How often a held entry is looked at, and how long is waited in between: enough for what is only being removed. */
const LOOKS = 10;
const PAUSE_MS = 5;

/** Beyond this many entries the count stops and reports more than any limit: walking must not become the way to stall NEXUS. */
const MAX_ENTRIES = 50_000;
/** And so it does below this many folders: looking into a folder costs as much as it is deep. */
export const MAX_DEPTH = 256;
const SEP = Buffer.from(sep);
/** How many entries are asked about at once off the event loop. */
export const AT_ONCE = 16;

/**
 * A walk through folders that makes no call itself: it asks for the names in a folder, or about a batch of paths, or for a
 * pause, and is resumed with the answers, an error among them where a call failed. So it can be taken in one piece or off
 * the event loop.
 */
export type Looking<R> = Generator<{ list: Buffer } | { stat: Buffer[] } | { pause: number }, R, unknown>;
export type Names = Buffer[] | Error;
export type Found = Array<Stats | Error | undefined>;

const tried = <T>(call: () => T): T | Error => { try { return call(); } catch (e) { return e as Error; } };

/** Takes the walk here and now. Nothing else happens until it is over. */
export function lookNow<R>(walk: Looking<R>): R {
  let next = walk.next();
  while (!next.done) {
    const ask = next.value;
    next = walk.next("pause" in ask
      ? Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ask.pause)
      : "list" in ask
        ? tried(() => readdirSync(ask.list, { encoding: "buffer" }))
        : ask.stat.map((path) => tried(() => lstatSync(path, { throwIfNoEntry: false }))));
  }
  return next.value;
}

/** Takes the walk off the event loop: NEXUS goes on answering while the disk is read. */
export async function lookLater<R>(walk: Looking<R>, signal?: AbortSignal): Promise<R> {
  const failed = (e: Error): Error => e;
  let next = walk.next();
  while (!next.done) {
    signal?.throwIfAborted();
    const ask = next.value;
    next = walk.next("pause" in ask
      ? await new Promise((resolve) => { setTimeout(resolve, ask.pause); })
      : "list" in ask
        ? await promises.readdir(ask.list, { encoding: "buffer" }).catch(failed)
        : await Promise.all(ask.stat.map((path) => promises.lstat(path).catch(failed))));
  }
  return next.value;
}

/** The names in a folder, asked for again while something holds it. */
export function* namesIn(folder: Buffer): Looking<Names> {
  let names = (yield { list: folder }) as Names;
  for (let look = 1; look < LOOKS && held(names); look++) {
    yield { pause: PAUSE_MS };
    names = (yield { list: folder }) as Names;
  }
  return names;
}

/** What stands at each path; those that something holds are asked about again, together. */
export function* statsOf(paths: Buffer[]): Looking<Found> {
  const found = (yield { stat: paths }) as Found;
  for (let look = 1; look < LOOKS; look++) {
    const again = found.flatMap((one, k) => (held(one) ? [k] : []));
    if (!again.length) break;
    yield { pause: PAUSE_MS };
    const now = (yield { stat: again.map((k) => paths[k]!) }) as Found;
    again.forEach((k, i) => { found[k] = now[i]; });
  }
  return found;
}

function* counting(folders: readonly string[], most = MAX_ENTRIES): Looking<number> {
  let bytes = 0;
  let entries = 0;
  // Names are handled as bytes: Windows allows names that are no valid text, which a string would not find again.
  const pending = folders.map((folder) => ({ path: Buffer.from(toNamespacedPath(folder)), depth: 0 }));
  while (pending.length) {
    const { path: folder, depth } = pending.pop()!;
    if (depth > MAX_DEPTH) return Number.MAX_SAFE_INTEGER;
    // Anything else, such as a path too long to name or a folder something holds to itself, is a folder that cannot be
    // counted: more than any limit. This runs on a timer while programs do as they like with their folders, so it must
    // never throw.
    const names = yield* namesIn(folder);
    if (names instanceof Error) { if (gone(names)) continue; return Number.MAX_SAFE_INTEGER; }
    if ((entries += names.length) > most) return Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < names.length; i += AT_ONCE) {
      const paths = names.slice(i, i + AT_ONCE).map((name) => Buffer.concat([folder, SEP, name]));
      const found = yield* statsOf(paths);
      for (let k = 0; k < paths.length; k++) {
        const stat = found[k];
        if (stat instanceof Error) { if (gone(stat)) continue; return Number.MAX_SAFE_INTEGER; }
        if (stat?.isDirectory() && !stat.isSymbolicLink()) pending.push({ path: paths[k]!, depth: depth + 1 });
        else if (stat?.isFile()) bytes += stat.size;
      }
    }
  }
  return bytes;
}

/** The count made in one piece. While NEXUS is serving, use `folderBytesAsync`. */
export function folderBytes(folders: readonly string[]): number {
  return lookNow(counting(folders));
}

/**
 * The same count off the event loop. It is of no single moment: what is written while it runs may or may not be in it.
 * `most` is for what is rightly larger than any folder a program writes, such as a project's git history.
 */
export function folderBytesAsync(folders: readonly string[], signal?: AbortSignal, most?: number): Promise<number> {
  return lookLater(counting(folders, most), signal);
}
