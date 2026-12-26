/**
 * A workspace as a tree on disk: what makes it acceptable, its digest, its file list and its copy. No function here ever
 * follows a link. The inspection matters because the Node permission model does follow existing junctions.
 *
 * The functions that end in "Async" do the same off the event loop, for use while NEXUS is serving: the folders may hold
 * thousands of files. Nothing they read is of a single moment.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, promises, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join, resolve, sep, toNamespacedPath } from "node:path";
import { NexusError } from "../errors.ts";
import { AT_ONCE, gone, lookLater, lookNow, MAX_DEPTH, namesIn, statsOf, type Looking } from "../isolation/disk.ts";
import { samePath } from "./paths.ts";

export interface TreeLimits { maxFiles: number; maxBytes: number; maxDepth: number }

interface Entry { rel: string; path: string; name: string; depth: number; stat: Stats; kind: "file" | "dir" | "link" | "other" }

/** `git`, its short names, and the forms with trailing dots or spaces that Windows treats as the same. */
const GIT_ENTRY = /^(\.git|git~\d+)[. ]*$/i;
const MAX_PROBLEMS = 20;
/**
 * Names Windows does not treat like others: a trailing dot or space, and the device names. Ordinary calls mean another
 * file or a device by them, and the listing of named streams passes over some of them, so a stream behind one is unseen.
 */
const HIDING = /[. ]$|^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;
const hides = (name: string): boolean => process.platform === "win32" && HIDING.test(name);

const entryOf = (path: string, name: string, rel: string, depth: number, stat: Stats): Entry =>
  ({ rel, path, name, depth, stat, kind: stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other" });

/**
 * Folders the owner selected (requirement A): a project folder of their own, anywhere on this computer, used where it is. In such a
 * folder NEXUS does not look into version-control data, installed dependencies or disposable caches: they are the owner's, they are not the
 * work, and they can hold more than any inspection could read. A DIRECTORY of one of these names is passed over by every walk that starts
 * at a selected folder: it is not inspected, counted, hashed, listed or copied, and nothing of NEXUS's own writes there. A file or a link of
 * such a name is not passed over. What a provider's own program changes inside such a directory is therefore outside the comparison NEXUS
 * makes of a candidate; the provider's own permissions are what holds there (owner decision D1, 22 December 2026). A folder under NEXUS's own
 * execution folder is never selected, and there these names are treated as they always were (git data is refused).
 */
export const NOT_LOOKED_INTO: readonly string[] = [".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__"];
const passedOver = new Set(NOT_LOOKED_INTO);
/**
 * Each selected root, with the names passed over at its top: the folders NEXUS made there (execution/owned.ts), which hold its and the runs'
 * working files and the delivery, not the application's source. No name is passed over for being that name, and deeper down never. Passing
 * over gives nobody a permission: what may write there is what could before.
 */
const selectedRoots = new Map<string, ReadonlySet<string>>();
const fold = (name: string): string => (process.platform === "win32" ? name.toLowerCase() : name);
const rootKey = (root: string): string => { const full = resolve(root); return process.platform === "win32" ? full.toLowerCase() : full; };
/** From now on walks that start at `root` pass over the names above. The execution host says which folders these are. */
export function markSelected(root: string, owned: readonly string[] = []): void { selectedRoots.set(rootKey(root), new Set(owned.map(fold))); }
const reservedAt = (root: string): ReadonlySet<string> | null => selectedRoots.get(rootKey(root)) ?? null;
export function unmarkSelected(root: string): void { selectedRoots.delete(rootKey(root)); }
export const isSelectedRoot = (root: string): boolean => selectedRoots.has(rootKey(root));
/** Whether an entry called `name` is passed over in a walk from a selected folder. */
export const isPassedOver = (name: string): boolean => passedOver.has(process.platform === "win32" ? name.toLowerCase() : name);
/** Whether the path `rel` (with / or \\) lies in, or is, an entry that is passed over; with `root`, its reserved top-level names too. */
export const inPassedOver = (rel: string, root?: string): boolean => {
  const parts = rel.split(/[\\/]/);
  return parts.some((part) => isPassedOver(part)) || (root !== undefined && reservedAt(root)?.has(fold(parts[0]!)) === true);
};
/**
 * Whether writing or deleting `rel` under `root` would be in a directory that is passed over. Only directories are: a part of the path
 * that has more after it is, or will be made, a directory; the last part counts only when a directory of that name is there. An ordinary
 * file that happens to be called "venv" is a file of the work like any other.
 */
export function inPassedOverDirectory(root: string, rel: string): boolean {
  const parts = rel.split(/[\\/]/).filter((part) => part !== "");
  return parts.some((part, i) => (isPassedOver(part) || (i === 0 && reservedAt(root)?.has(fold(part)) === true)) && (i + 1 < parts.length || (lstatSync(join(root, ...parts.slice(0, i + 1)), { throwIfNoEntry: false })?.isDirectory() ?? false)));
}

/** Depth-first in name order. Directories deeper than `maxDepth` are reported but not entered. */
function* walk(root: string, maxDepth = 64, prefix = "", depth = 1, selected = reservedAt(root)): Generator<Entry> {
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    const entry = entryOf(path, name, prefix + name, depth, lstatSync(path));
    // Only a real directory of one of the names is passed over. A file or a link called the same is looked at like everything else.
    if (selected && entry.kind === "dir" && (isPassedOver(name) || (depth === 1 && selected.has(fold(name))))) continue;
    yield entry;
    if (entry.kind === "dir" && depth <= maxDepth) yield* walk(path, maxDepth, `${entry.rel}/`, depth + 1, selected);
  }
}

/** How many entries are asked about, or files read or copied, at once off the event loop. */
const FILES_AT_ONCE = 8;

/** All of them; or the first failure, once all have ended: nothing is left running behind a failure. */
async function all<T>(work: Array<Promise<T>>): Promise<T[]> {
  const done = await Promise.allSettled(work);
  const failed = done.find((one) => one.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((one) => (one as PromiseFulfilledResult<T>).value);
}

/** As `walk`, in the same order. */
async function* walkAsync(root: string, signal?: AbortSignal, maxDepth = 64, prefix = "", depth = 1, selected = reservedAt(root)): AsyncGenerator<Entry> {
  const names = (await promises.readdir(root)).sort();
  for (let i = 0; i < names.length; i += FILES_AT_ONCE) {
    signal?.throwIfAborted();
    const paths = names.slice(i, i + FILES_AT_ONCE).map((name) => join(root, name));
    const stats = await all(paths.map((path) => promises.lstat(path)));
    for (const [k, path] of paths.entries()) {
      const name = names[i + k]!;
      const entry = entryOf(path, name, prefix + name, depth, stats[k]!);
      if (selected && entry.kind === "dir" && (isPassedOver(name) || (depth === 1 && selected.has(fold(name))))) continue;
      yield entry;
      if (entry.kind === "dir" && depth <= maxDepth) yield* walkAsync(path, signal, maxDepth, `${entry.rel}/`, depth + 1, selected);
    }
  }
}

/** The entries of a walk off the event loop, handed on a few at a time, in order. */
async function inBatches(root: string, signal: AbortSignal | undefined, handle: (entries: Entry[]) => Promise<void>): Promise<void> {
  let batch: Entry[] = [];
  for await (const e of walkAsync(root, signal)) {
    if (batch.push(e) < FILES_AT_ONCE) continue;
    await handle(batch);
    batch = [];
  }
  await handle(batch);
}

/** The content hashes of the files among `entries`, each read through a buffer of its own. */
const hashesOf = (entries: Entry[], chunks: Buffer[]): Promise<string[]> =>
  all(entries.map(async (e, i) => (e.kind === "file" ? hashFileAsync(e.path, chunks[i]!) : e.kind === "link" ? promises.readlink(e.path) : "")));

function* hiding(root: string): Looking<string[]> {
  const found: string[] = [];
  let entries = 0;
  // Looked at as bytes, so that a name which is no valid text is found, reported and looked into.
  const pending: Array<{ path: Buffer; rel: string; depth: number }> = [{ path: Buffer.from(toNamespacedPath(root)), rel: "", depth: 0 }];
  const unseen = (e: Error, rel: string): void => {
    if (!gone(e)) found.push(`a folder that cannot be examined: ${rel.slice(0, 80)}`);
  };
  while (pending.length && found.length < MAX_PROBLEMS) {
    const { path: at, rel: folder, depth } = pending.pop()!;
    if (depth > MAX_DEPTH) { found.push(`a folder nested too deep to be examined: ${folder.slice(0, 80)}`); continue; }
    const names = yield* namesIn(at);
    if (names instanceof Error) { unseen(names, folder); continue; } // or gone meanwhile: a running program may remove what it made
    // Enough problems end the look within a folder too: each refused entry is waited for, and there can be very many.
    for (let i = 0; i < names.length && found.length < MAX_PROBLEMS; i += AT_ONCE) {
      const batch: Array<{ path: Buffer; rel: string }> = [];
      for (const bytes of names.slice(i, i + AT_ONCE)) {
        if (++entries > 50_000) return [...found, "more entries than can be examined"];
        const name = bytes.toString("utf8");
        const rel = folder ? `${folder}/${name}` : name;
        if (hides(name) || !Buffer.from(name, "utf8").equals(bytes)) found.push(rel);
        batch.push({ path: Buffer.concat([at, Buffer.from(sep), bytes]), rel });
      }
      const stats = yield* statsOf(batch.map((entry) => entry.path));
      batch.forEach(({ path, rel }, k) => {
        const stat = stats[k];
        if (stat instanceof Error) unseen(stat, rel);
        // The project's own storage can hold any number of temporary files: it is not the work, and is not looked through.
        else if (stat?.isDirectory() && !(depth === 0 && reservedAt(root)?.has(fold(rel)) === true)) pending.push({ path, rel, depth: depth + 1 });
      });
    }
  }
  return found;
}

/** The entries under `root` whose names could hide data from a listing of streams. */
export function hidingNames(root: string): string[] {
  return lookNow(hiding(root));
}

/** The same off the event loop, for a folder a program has filled as it liked. */
export function hidingNamesAsync(root: string, signal?: AbortSignal): Promise<string[]> {
  return lookLater(hiding(root), signal);
}

export function isRealFolder(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && samePath(realpathSync.native(path), path);
  } catch { return false; }
}

/** What an inspection has counted and found so far. */
interface Inspection { entries: number; bytes: number; problems: string[] }

/**
 * How the owner takes such a name away. Ordinary calls, Remove-Item among them, can report success and leave it. The name
 * itself is not written into the command: a program chose it, and it may read as more than a name.
 */
const removalOf = (kind: Entry["kind"]): string => (kind === "dir" ? "[System.IO.Directory]::Delete($path, $true)" : "[System.IO.File]::Delete($path)");

const tooMany = (limits: TreeLimits): string => `more than ${limits.maxFiles} entries`;
const tooLarge = (limits: TreeLimits): string => `more than ${limits.maxBytes} bytes of files`;

/** What an entry's name and depth alone disqualify it for. */
function misnamed(e: Pick<Entry, "name" | "rel" | "depth" | "kind">, limits: TreeLimits): string[] {
  const found: string[] = [];
  if (e.depth > limits.maxDepth) found.push(`folders are nested deeper than ${limits.maxDepth}: ${e.rel}`);
  if (GIT_ENTRY.test(e.name)) found.push(`git data is not allowed inside a workspace: ${e.rel}`);
  else if (hides(e.name)) found.push(`a name Windows treats unlike others, behind which data would not be seen: ${e.rel} (the owner deletes it in PowerShell: ${removalOf(e.kind)}, $path being \\\\?\\ and then its full path)`);
  return found;
}

/** What one entry adds to an inspection; false when there is no use looking further. */
function examine(e: Entry, limits: TreeLimits, seen: Inspection): boolean {
  const { problems } = seen;
  if (++seen.entries > limits.maxFiles) { problems.push(tooMany(limits)); return false; }
  problems.push(...misnamed(e, limits));
  if (e.kind === "link") problems.push(`a symbolic link or junction: ${e.rel}`);
  else if (e.kind === "other") problems.push(`neither a file nor a folder: ${e.rel}`);
  else if (e.kind === "file") {
    if (e.stat.nlink > 1) problems.push(`a file with more than one hard link: ${e.rel}`);
    seen.bytes += e.stat.size;
    if (seen.bytes > limits.maxBytes) { problems.push(tooLarge(limits)); return false; }
  }
  return problems.length < MAX_PROBLEMS;
}

const notAFolder = (root: string): string => `${root} is not a real folder (missing, a file, or reached through a link)`;
const unreadable = (e: unknown): string => `the folder could not be read completely (${(e as NodeJS.ErrnoException).code ?? "error"})`;

/** Everything that disqualifies `root` as a workspace; empty when it is acceptable. */
export function inspectTree(root: string, limits: TreeLimits): string[] {
  if (!isRealFolder(root)) return [notAFolder(root)];
  const seen: Inspection = { entries: 0, bytes: 0, problems: [] };
  try {
    for (const e of walk(root, limits.maxDepth)) if (!examine(e, limits, seen)) break;
  } catch (e) { seen.problems.push(unreadable(e)); }
  return seen.problems;
}

export async function inspectTreeAsync(root: string, limits: TreeLimits, signal?: AbortSignal): Promise<string[]> {
  if (!isRealFolder(root)) return [notAFolder(root)];
  const seen: Inspection = { entries: 0, bytes: 0, problems: [] };
  try {
    for await (const e of walkAsync(root, signal, limits.maxDepth)) if (!examine(e, limits, seen)) break;
  } catch (e) {
    signal?.throwIfAborted();
    seen.problems.push(unreadable(e));
  }
  return seen.problems;
}

export interface WriteProblem { code: "PATH_REFUSED" | "LIMIT_REACHED"; why: string }

/** What an inspection counts in a tree: its entries, and the bytes of its files. */
export interface Tally { entries: number; bytes: number }

/** Counted here and now. Past twice the entries it may hold there is nothing more to learn, however many there are. */
export function tallyTree(root: string, limits: TreeLimits): Tally {
  let entries = 0;
  let bytes = 0;
  for (const e of walk(root, limits.maxDepth)) {
    if (++entries > 2 * limits.maxFiles) return { entries: Infinity, bytes: Infinity };
    if (e.kind === "file") bytes += e.stat.size;
  }
  return { entries, bytes };
}

export interface WriteCheck { problem: WriteProblem | null; added: number; delta: number }

/**
 * Why writing `bytes` bytes to the file `rel` would leave `root` unacceptable to an inspection (`problem`), and how many
 * entries and bytes it adds. Asked before anything is written: a workspace that fails an inspection is refused to every
 * session after. The rules and figures are the inspection's own. A write that adds no entry and no byte is not held against
 * what is there already. `tally` is asked only when the write adds something: what the tree holds without it.
 */
export function checkWrite(root: string, rel: string, bytes: number, limits: TreeLimits, tally: () => Tally = () => tallyTree(root, limits)): WriteCheck {
  const names = rel.split("/");
  for (const [i, name] of names.entries()) {
    const [why] = misnamed({ name, rel: names.slice(0, i + 1).join("/"), depth: i + 1, kind: i + 1 < names.length ? "dir" : "file" }, limits);
    if (why !== undefined) return { problem: { code: "PATH_REFUSED", why }, added: 0, delta: 0 };
  }
  const present = names.map((_, i) => lstatSync(join(root, ...names.slice(0, i + 1)), { throwIfNoEntry: false }));
  const added = present.filter((stat) => stat === undefined).length;
  const delta = bytes - (present.at(-1)?.size ?? 0);
  const answer = (why: string | null): WriteCheck => ({ problem: why === null ? null : { code: "LIMIT_REACHED", why }, added, delta });
  if (added === 0 && delta <= 0) return answer(null);
  const held = tally();
  if (added > 0 && held.entries + added > limits.maxFiles) return answer(tooMany(limits));
  return answer(delta > 0 && held.bytes + delta > limits.maxBytes ? tooLarge(limits) : null);
}

/** What files are read through: one for a whole walk, as making one a file costs more than reading a small file. */
const chunkBuffer = (): Buffer => Buffer.allocUnsafe(1 << 20);

function hashFile(path: string, chunk: Buffer): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      hash.update(chunk.subarray(0, n));
    }
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

async function hashFileAsync(path: string, chunk: Buffer): Promise<string> {
  const hash = createHash("sha256");
  const file = await promises.open(path, "r");
  try {
    for (let n = (await file.read(chunk, 0, chunk.length, null)).bytesRead; n > 0; n = (await file.read(chunk, 0, chunk.length, null)).bytesRead) {
      hash.update(chunk.subarray(0, n));
    }
  } finally { await file.close(); }
  return hash.digest("hex");
}

const digestLine = (e: Entry, content: string): string => `${e.kind}\0${e.rel}\0${content}\n`;

/** sha256 over names, kinds and contents. Times and permissions are not content. */
export function digestTree(root: string): string {
  const hash = createHash("sha256");
  const chunk = chunkBuffer();
  for (const e of walk(root)) hash.update(digestLine(e, e.kind === "file" ? hashFile(e.path, chunk) : e.kind === "link" ? readlinkSync(e.path) : ""));
  return hash.digest("hex");
}

export async function digestTreeAsync(root: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const chunks = Array.from({ length: FILES_AT_ONCE }, chunkBuffer);
  await inBatches(root, signal, async (entries) => {
    const contents = await hashesOf(entries, chunks);
    entries.forEach((e, i) => hash.update(digestLine(e, contents[i]!)));
  });
  return hash.digest("hex");
}

export function listTree(root: string): string[] {
  const files: string[] = [];
  for (const e of walk(root)) if (e.kind === "file") files.push(e.rel);
  return files.sort();
}

const linkInside = (rel: string): NexusError => new NexusError("WORKSPACE_REFUSED", `the workspace holds a link: ${rel}`);

/** Copies files and folders into the new folder `to`. A tree holding anything else is refused. */
export function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const e of walk(from)) {
    const target = join(to, ...e.rel.split("/"));
    if (e.kind === "dir") mkdirSync(target);
    else if (e.kind === "file") copyFileSync(e.path, target);
    else throw linkInside(e.rel);
  }
}

export async function copyTreeAsync(from: string, to: string, signal?: AbortSignal): Promise<void> {
  await promises.mkdir(to, { recursive: true });
  const target = (e: Entry): string => join(to, ...e.rel.split("/"));
  await inBatches(from, signal, async (entries) => {
    // Folders first, in order: a folder comes in a walk before what it holds, so every file has its folder by then.
    for (const e of entries) {
      if (e.kind === "dir") await promises.mkdir(target(e));
      else if (e.kind !== "file") throw linkInside(e.rel);
    }
    await all(entries.filter((e) => e.kind === "file").map((e) => promises.copyFile(e.path, target(e))));
  });
}

/** The content hash of every file, by relative path. */
export async function fileHashesAsync(root: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const chunks = Array.from({ length: FILES_AT_ONCE }, chunkBuffer);
  await inBatches(root, signal, async (entries) => {
    const files = entries.filter((e) => e.kind === "file");
    const contents = await hashesOf(files, chunks);
    files.forEach((e, i) => out.set(e.rel, contents[i]!));
  });
  return out;
}

/**
 * Writing a change out stopped partway, on `code`: an error of the file system, or ECHANGED when somebody else had changed
 * what was about to be written. `changed` are the paths found changed; `left` are the files that could not be put back as
 * they were, what somebody else saved over NEXUS's writing among them.
 */
export class PartlyWritten extends Error {
  readonly code: string;
  readonly left: string[];
  readonly changed: string[];
  constructor(code: string, left: string[], changed: string[] = []) {
    super(`the changes could not be written (${code})`);
    this.code = code;
    this.left = left;
    this.changed = changed;
  }
}

export interface Changes {
  /** Paths where `to` no longer matches what the change was made from. Nothing may be applied while there are any. */
  conflicts: string[];
  /**
   * What will be done, for a record that outlives this process: the files removed with the content they are expected to
   * hold, and the files written with what they are expected to hold (null: nothing) and with what they will hold.
   */
  plan: { removed: Array<[string, string]>; written: Array<[string, string | null, string]> };
  /** What the files moved aside are marked with (see `asideName`). */
  token: string;
  /** Writes in one piece. `onFile` is told each path just before it is done. */
  apply(onFile?: (rel: string) => void): void;
  /**
   * As `apply`, giving the event loop its turn every few files. The caller keeps NEXUS's own writes out of `to` until it
   * has ended (Isolation.rewriting).
   */
  applyAsync(onFile?: (rel: string) => void): Promise<void>;
}

/** How long changes are written before the event loop is given a turn. */
const SLICE_MS = 20;

/** What a file is called while it is moved aside to be looked at, before anything is done to its name. */
export const asideName = (target: string, token: string): string => `${target}.nexus-switch-${token}`;

/** Somebody else changed what is at `path`, or (EBUSY) has it open. */
class ChangedBySomeone extends Error {
  readonly code: string;
  constructor(code = "ECHANGED") { super(code); this.code = code; }
}

/**
 * libuv's flag for opening a file that nothing else has open, and that nothing else may open meanwhile (Windows). Elsewhere
 * an open file cannot be seen: what is replaced is still kept, not deleted.
 */
const ALONE = process.platform === "win32" ? 0x10000000 : 0;
/** A scanner or indexer lets go of a file in a moment; a program that keeps it open does not. */
const ALONE_TRIES = 20;
const ALONE_WAIT_MS = 25;
const pause = new Int32Array(new SharedArrayBuffer(4));

/** The content hash of a file that no program has open. */
function hashAlone(path: string): string {
  for (let tried = 1; ; tried++) {
    let handle: number;
    try { handle = openSync(path, constants.O_RDONLY | ALONE); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EBUSY") throw e;
      if (tried >= ALONE_TRIES) throw new ChangedBySomeone("EBUSY");
      Atomics.wait(pause, 0, 0, ALONE_WAIT_MS);
      continue;
    }
    try { return createHash("sha256").update(readFileSync(handle)).digest("hex"); } finally { closeSync(handle); }
  }
}

const contentHash = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Puts what was moved aside back under its name, never over something that has taken the name since. */
export function giveBack(aside: string, target: string): boolean {
  try { linkSync(aside, target); rmSync(aside); return true; }
  catch {
    // A folder cannot be linked, and not every file system links.
    if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) return false;
    try { renameSync(aside, target); return true; } catch { return false; }
  }
}

/** What a kept copy of the file at `rel` is called, before any number. */
export const keptName = (rel: string): string => rel.replaceAll("/", "~").slice(-150);

/**
 * Moves a file of the workspace into the folder of kept copies and says where it is. It is the same file under another
 * name, so what a program still writes into it is in the copy. NEXUS deletes none of these. The name is the file's path
 * with `~` for each folder, and no folders are made of it: a file and a folder of the same name can both have been kept.
 */
export function keepCopy(file: string, keep: string, rel: string): string {
  const name = keptName(rel);
  let to = join(keep, name);
  mkdirSync(keep, { recursive: true });
  for (let n = 2; lstatSync(to, { throwIfNoEntry: false }) !== undefined; n++) to = join(keep, `${name}.${n}`);
  renameSync(file, to);
  return to;
}

/** How much may be kept before a switch is refused. Nothing is removed to make room: the owner does that. */
export const KEPT_LIMIT_BYTES = 1024 ** 3;

function bytesUnder(folder: string): number {
  if (!existsSync(folder)) return 0;
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .reduce((sum, e) => sum + (e.isFile() ? lstatSync(join(e.parentPath, e.name)).size : 0), 0);
}

/** The file at this path could not be given back its name: it is aside or kept, and has to be reported. */
class Displaced extends Error {
  readonly code: string;
  constructor(why: unknown) { super("displaced"); this.code = (why as NodeJS.ErrnoException).code ?? "error"; }
}

/**
 * Replaces the file at `target`, which is expected to hold `expected` (null: nothing to be there), with what `put` makes
 * (null: nothing), or changes nothing and says so. What is there is moved aside, looked at under its new name while no
 * program has it open, and stored before anything new is written: storage that fails then finds the file still beside its
 * name, and it is renamed back. `put` must refuse to write over an existing file. Answers where the old file was stored.
 */
function replace(
  target: string, expected: string | null, put: (() => void) | null, token: string, store: (file: string) => string, moving: () => void = () => undefined,
): string | null {
  let held: string | null = null;
  if (expected !== null) {
    const aside = asideName(target, token);
    try { renameSync(target, aside); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ChangedBySomeone(); throw e; }
    moving();
    try {
      if (!lstatSync(aside).isFile() || hashAlone(aside) !== expected) throw new ChangedBySomeone();
      held = store(aside);
    } catch (e) {
      if (!giveBack(aside, target)) throw new Displaced(e);
      throw e;
    }
  } else if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) throw new ChangedBySomeone();
  if (put !== null) {
    if (expected === null) moving();
    try { put(); }
    catch (e) {
      const taken = (e as NodeJS.ErrnoException).code === "EEXIST";
      // What a failed write left may since have been written to by somebody else: it is kept too.
      try { if (!taken && lstatSync(target, { throwIfNoEntry: false }) !== undefined) store(target); }
      catch { if (held !== null) throw new Displaced(e); }
      if (held !== null && !giveBack(held, target)) throw new Displaced(e);
      throw taken ? new ChangedBySomeone() : e;
    }
  }
  return held;
}

/**
 * What changed in `from` since its hashes were `before` (removed, added and changed files), ready to be carried to `to`.
 * Everything is checked against `to` as it was read before anything is written. Files that did not change in `from` are left
 * alone, a folder that gives way to a file may only hold what is being removed, and emptied folders are removed.
 *
 * Reading is done off the event loop. `apply` writes in one piece and `applyAsync` a little at a time, what changed and no
 * more; what is replaced or removed is moved into `keep`, a folder outside `to` on the same drive, and left there.
 * The caller sees first that nothing of its own was written since, and that nothing of its own comes in between. A
 * file that cannot be written (held by another program, say) makes either put back what had been written, the folders made
 * for it included, and throw `PartlyWritten`.
 */
export async function planChanges(
  before: Map<string, string>, from: string, to: string, keep = join(dirname(to), ".switch-kept"), keptLimit = KEPT_LIMIT_BYTES,
): Promise<Changes> {
  const after = await fileHashesAsync(from);
  const current = await fileHashesAsync(to);
  const at = (root: string, rel: string): string => join(root, ...rel.split("/"));
  const removed = [...before.keys()].filter((rel) => !after.has(rel));
  const written = [...after].filter(([rel, hash]) => before.get(rel) !== hash).map(([rel]) => rel);
  const going = new Set(removed);
  const conflicts: string[] = [];

  /** The folders that still hold something once the removals are made. */
  const occupied = new Set<string>();
  for (const other of current.keys()) {
    if (going.has(other)) continue;
    for (let at = other.lastIndexOf("/"); at > 0; at = other.lastIndexOf("/", at - 1)) occupied.add(other.slice(0, at));
  }
  for (const rel of removed) if (current.has(rel) && current.get(rel) !== before.get(rel)) conflicts.push(rel);
  for (const rel of written) {
    const now = current.get(rel);
    if (now !== undefined && now !== before.get(rel) && now !== after.get(rel)) conflicts.push(rel);
    // A folder where the file is to go, or a file where one of its folders is to go.
    if (occupied.has(rel)) conflicts.push(rel);
    const parts = rel.split("/");
    for (let n = 1; n < parts.length; n++) {
      const parent = parts.slice(0, n).join("/");
      if (current.has(parent) && !going.has(parent)) conflicts.push(parent);
    }
  }

  /** Removes a tree of empty folders and says which, the deepest first. */
  const removeEmpty = (folder: string, removedFolders: string[]): void => {
    for (const name of readdirSync(folder)) removeEmpty(join(folder, name), removedFolders); // fails on a file, which the check above excluded
    rmdirSync(folder);
    removedFolders.push(folder);
  };
  const token = randomBytes(4).toString("hex");
  const plan: Changes["plan"] = {
    removed: removed.filter((rel) => current.has(rel)).map((rel) => [rel, current.get(rel)!]),
    written: written.filter((rel) => current.get(rel) !== after.get(rel)).map((rel) => [rel, current.get(rel) ?? null, after.get(rel)!]),
  };
  /** The changes, one file at a time: it yields between them. */
  function* writing(onFile?: (rel: string) => void): Generator<void, void, void> {
    const undo: Array<{ rel: string; back(): void }> = [];
    const changed: string[] = [];
    let at_ = "";
    // Looked at before anything is moved: where replaced files cannot be stored, none is replaced.
    let bytes = 0;
    try {
      if (lstatSync(keep, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error("not a folder");
      bytes = bytesUnder(keep);
    } catch { throw new PartlyWritten("EKEPTAWAY", []); }
    if (bytes > keptLimit) throw new PartlyWritten("EKEPTFULL", []);
    /** The files NEXUS has moved or made, and what each held before: how they stand is read from disk if this fails. */
    const touched = new Map<string, string | null>();
    const storeAs = (rel: string) => (file: string): string => keepCopy(file, join(keep, token), rel);
    /** What was replaced, where it is now, to be looked at once more when everything is written. */
    const stored: Array<{ rel: string; file: string; expected: string }> = [];
    try {
      for (const [rel, expected] of plan.removed) {
        at_ = rel;
        onFile?.(rel);
        const target = at(to, rel);
        // Already gone is what the switch wants, and then there is nothing of NEXUS's to take back.
        const found = lstatSync(target, { throwIfNoEntry: false });
        if (found === undefined) continue;
        if (!found.isFile()) throw new ChangedBySomeone();
        const copy = replace(target, expected, null, token, storeAs(rel), () => touched.set(rel, expected))!;
        stored.push({ rel, file: copy, expected });
        undo.push({ rel, back: () => {
          mkdirSync(dirname(target), { recursive: true });
          if (!giveBack(copy, target)) throw new ChangedBySomeone();
        } });
        for (let parts = rel.split("/").slice(0, -1); parts.length; parts = parts.slice(0, -1)) {
          try { rmdirSync(at(to, parts.join("/"))); } catch { break; } // not empty
        }
        yield;
      }
      for (const [rel, expected, wanted] of plan.written) {
        at_ = rel;
        onFile?.(rel);
        const target = at(to, rel);
        const there = lstatSync(target, { throwIfNoEntry: false });
        if (expected === null && there !== undefined && !there.isDirectory()) throw new ChangedBySomeone();
        if (expected !== null && (there === undefined || !there.isFile())) throw new ChangedBySomeone();
        const gaveWay: string[] = []; // the empty folders that stood where the file is to go
        const made: string[] = []; // the folders to be made for it, the deepest first
        // Noted before anything is done, so that a step which fails halfway is taken back too.
        let done = false;
        let copy: string | null = null;
        undo.push({ rel, back: () => {
          // A file that was not written took care of itself, unless what was moved aside could not be given its name back.
          if (!done && lstatSync(asideName(target, token), { throwIfNoEntry: false }) !== undefined) throw new ChangedBySomeone();
          if (expected !== null) {
            const kept = copy;
            if (done) replace(target, wanted, () => { if (!giveBack(kept!, target)) throw new Error("the kept copy could not be given back"); }, token, storeAs(rel));
            return;
          }
          if (done) replace(target, wanted, null, token, storeAs(rel));
          for (const folder of made) { try { rmdirSync(folder); } catch { break; } } // never there, or not ours alone
          for (const folder of [...gaveWay].reverse()) mkdirSync(folder, { recursive: true });
        } });
        if (there?.isDirectory() === true) removeEmpty(target, gaveWay);
        for (let folder = dirname(target); !existsSync(folder); folder = dirname(folder)) made.push(folder);
        mkdirSync(dirname(target), { recursive: true });
        copy = replace(target, expected, () => copyFileSync(at(from, rel), target, constants.COPYFILE_EXCL), token, storeAs(rel), () => touched.set(rel, expected));
        if (copy !== null) stored.push({ rel, file: copy, expected: expected! });
        done = true;
        yield;
      }
      // A write that could not be seen coming may have reached a copy: the switch is then not done, and it goes back.
      for (const { rel, file, expected } of stored) {
        at_ = rel;
        if (contentHash(file) !== expected) throw new ChangedBySomeone();
        yield;
      }
    } catch (e) {
      if (e instanceof ChangedBySomeone) changed.push(at_);
      const left = new Set<string>(e instanceof Displaced ? [at_] : []);
      for (const step of undo.reverse()) {
        try { step.back(); } catch { left.add(step.rel); }
        yield;
      }
      // Whatever the steps said, a file that is not as it was, or still has a copy aside, is named. What somebody else
      // changed is theirs to have changed, unless NEXUS moved something and did not put it back.
      for (const [rel, was] of touched) {
        const target = at(to, rel);
        try {
          const aside = lstatSync(asideName(target, token), { throwIfNoEntry: false }) !== undefined;
          // ENOTDIR: a file stands again where one of its folders was to be, so there is nothing at this path.
          let found: Stats | undefined;
          try { found = lstatSync(target, { throwIfNoEntry: false }); }
          catch (none) { if ((none as NodeJS.ErrnoException).code !== "ENOTDIR") throw none; }
          const now = found?.isFile() === true ? contentHash(target) : null;
          if (aside || (now !== was && !changed.includes(rel))) left.add(rel);
        } catch { left.add(rel); }
        yield;
      }
      throw new PartlyWritten((e as NodeJS.ErrnoException).code ?? "error", [...left], changed);
    }
  }
  return {
    conflicts: [...new Set(conflicts)],
    plan,
    token,
    apply(onFile): void {
      const steps = writing(onFile);
      while (!steps.next().done);
    },
    async applyAsync(onFile): Promise<void> {
      const steps = writing(onFile);
      for (let since = performance.now(); !steps.next().done;) {
        if (performance.now() - since < SLICE_MS) continue;
        await new Promise((resolve) => { setImmediate(resolve); });
        since = performance.now();
      }
    },
  };
}
