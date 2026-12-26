/**
 * Files that a check leaves in the project folder (NEXUS-L02: a test built a helper program into the project's own `var/`). Nothing is
 * excluded from what NEXUS watches: such a file stays a change outside the plan until it is gone. This removes it, and only it: a
 * regular file under a folder the owner allowed (or the very file the owner approved), that was not there before the run, reached
 * without any link, inside the project. NEXUS itself removes them; no provider's program or agent is asked to.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { NexusError } from "../errors.ts";
import { redact } from "../redact.ts";

export const artifactsKey = (projectId: string): string => `artifact_folders:${projectId}`;
import type { Removal } from "../providers/activity.ts";

export type { Removal };

export function artifactFolder(input: unknown): string {
  const folder = typeof input === "string" ? input.trim().replaceAll("\\", "/").replace(/\/+$/, "") : "";
  const parts = folder.split("/");
  if (folder === "" || folder.length > 200 || /[:*?"<>|\0]/.test(folder) || parts.some((p) => p === "" || p === "." || p === ".." || p.toLowerCase() === ".git")) {
    throw new NexusError("INVALID_INPUT", "give a folder inside the project, such as var/jobhost or coverage: not the project itself, nothing of git, and no way out of it");
  }
  return folder;
}

const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
const under = (path: string, folders: readonly string[]): boolean => folders.some((f) => fold(path).startsWith(`${fold(f)}/`));
const there = (path: string) => { try { return lstatSync(path); } catch { return null; } };

/** Why the path may not be touched, or null: every part of it is a real folder or file of this project. */
function unsafe(root: string, path: string): string | null {
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..") || /[:\0\\]/.test(path)) return "it is not a plain path inside the project";
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    const s = there(at);
    if (!s) return "it is not there";
    if (s.isSymbolicLink()) return "it is, or is reached through, a link";
    if (i < parts.length - 1 ? !s.isDirectory() : !s.isFile()) return "it is not a plain file";
    if (i === parts.length - 1 && s.nlink > 1) return "the file has another name elsewhere";
  }
  return realpathSync(at).startsWith(realpathSync(root) + sep) ? null : "it lies outside the project";
}

/** What exists under the folders, and of the folders themselves, before a run. */
export function snapshotFolders(root: string, folders: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const walk = (path: string): void => {
    const s = there(join(root, path));
    if (!s) return;
    seen.add(fold(path));
    if (s.isDirectory()) for (const name of readdirSync(join(root, path))) walk(`${path}/${name}`);
  };
  for (const folder of folders) {
    const parts = folder.split("/");
    for (let i = 1; i < parts.length; i++) if (there(join(root, ...parts.slice(0, i)))) seen.add(fold(parts.slice(0, i).join("/")));
    walk(folder);
  }
  return seen;
}

/** Options whose value is the file a program writes. Short ones are left out: `ls -o x` writes nothing. */
const OUTPUT_OPTIONS = new Set(["--out", "--output", "--outfile", "--out-file", "--test-reporter-destination"]);

/**
 * The files, as paths inside the project, that a command line itself says it writes: the target of `>`, `>>` or `tee`, or the value of an
 * output option. Only that shows where a file came from. A file a command merely names, or one that appeared while it ran, may be
 * anybody's. After a change of folder a relative path says nothing, so none is taken.
 */
export function declaredOutputs(command: string, root: string): string[] {
  const words = [...command.matchAll(/"([^"]*)"|'([^']*)'|(>>?&?)|([;|&\n]+)|((?:[^\s"'<>|;&=]|=(?!["']))+=?)/g)]
    .map((m) => ({ text: m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]!, redirect: m[3] === ">" || m[3] === ">>", end: m[4] !== undefined, quoted: m[1] !== undefined || m[2] !== undefined }));
  const found: string[] = [];
  let moved = false;
  let tee = false;
  for (const [i, w] of words.entries()) {
    if (w.end) { tee = false; continue; }
    if (!w.quoted && (w.text === "cd" || w.text === "pushd" || w.text === "Set-Location")) moved = true;
    let target: string | undefined;
    if (w.redirect) target = words[i + 1]?.text;
    else if (!w.quoted && w.text === "tee") { tee = true; continue; }
    else if (tee && !w.text.startsWith("-")) target = w.text;
    else if (!w.quoted && w.text.startsWith("--")) {
      const at = w.text.indexOf("=");
      const name = at < 0 ? w.text : w.text.slice(0, at);
      if (OUTPUT_OPTIONS.has(name)) target = at >= 0 && at < w.text.length - 1 ? w.text.slice(at + 1) : words[i + 1]?.text;
    }
    if (target === undefined || (moved && !isAbsolute(target))) continue;
    const path = (isAbsolute(target) ? relative(root, target) : target).replaceAll("\\", "/").replace(/^\.\//, "");
    if (path !== "" && !isAbsolute(path) && !path.split("/").includes("..")) found.push(path);
  }
  return [...new Set(found)];
}

/**
 * The added files of a run that NEXUS may delete by itself: in an allowed folder, outside the plan, named as output by a command that
 * ran (declaredOutputs), and not the target of a file tool. Everything else is kept for the owner to decide.
 */
export function verificationArtifacts(added: readonly string[], o: { folders: readonly string[]; allowed: (path: string) => boolean; declared: ReadonlySet<string>; written: ReadonlySet<string> }): string[] {
  const written = new Set([...o.written].map(fold));
  const declared = new Set([...o.declared].map(fold));
  return added.filter((path) => under(path, o.folders) && !o.allowed(path) && declared.has(fold(path)) && !written.has(fold(path)));
}

export const MOST_REMOVED_AT_ONCE = 20;
const LONGEST = 200;
/** The files of a request to delete, or a refusal: each must be shown whole in the confirmation, so their number and length are bounded. */
export function removalRequest(files: unknown): Array<{ path: string; sha256: string }> {
  const bad = () => new NexusError("INVALID_INPUT", `give between 1 and ${MOST_REMOVED_AT_ONCE} files, each with its path and digest as offered; a path too long to show whole is cleaned up by hand`);
  if (!Array.isArray(files) || files.length === 0 || files.length > MOST_REMOVED_AT_ONCE) throw bad();
  return files.map((f: unknown) => {
    const { path, sha256 } = (typeof f === "object" && f !== null ? f : {}) as { path?: unknown; sha256?: unknown };
    if (typeof path !== "string" || path === "" || path.length > LONGEST || /[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069]/.test(path) || redact(path) !== path || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) throw bad();
    return { path, sha256 };
  });
}

/** Which real folders and file a path leads through now. A different answer later is a different file, whatever the path says. */
function identity(root: string, path: string): string {
  const parts = path.split("/");
  return parts.map((_, i) => { const s = lstatSync(join(root, ...parts.slice(0, i + 1)), { bigint: true }); return `${s.dev}:${s.ino}:${s.isSymbolicLink()}`; }).join("|");
}

/** `sha256`: what the file has to hold still. `before`: from snapshotFolders, and then also the folders that the run made are removed. */
export function removeArtifacts(root: string, files: ReadonlyArray<{ path: string; sha256?: string }>, o: { folders?: readonly string[]; before?: ReadonlySet<string>; beforeDelete?: (path: string) => void } = {}): Removal {
  const out: Removal = { removed: [], kept: [] };
  for (const { path, sha256 } of files) {
    // Without folders, the files themselves are what the owner approved.
    const why = o.folders && !under(path, o.folders) ? "it is not in an allowed folder" : o.before?.has(fold(path)) ? "it was there before the run" : unsafe(root, path);
    if (why !== null) { out.kept.push({ path, why }); continue; }
    let fd: number | undefined;
    try {
      const full = join(root, path);
      const seen = identity(root, path);
      // Held open until it is gone: what is read is the file that was checked, and Windows will not move a folder that holds it.
      fd = openSync(full, "r");
      const held = fstatSync(fd, { bigint: true });
      const body = readFileSync(fd);
      const digest = createHash("sha256").update(body).digest("hex");
      if (sha256 !== undefined && sha256 !== digest) { out.kept.push({ path, why: "it has changed since it was offered" }); continue; }
      o.beforeDelete?.(path);
      // The last look, with nothing awaited between it and the deletion: every folder on the way and the file are still the same ones.
      if (unsafe(root, path) !== null || identity(root, path) !== seen || !seen.endsWith(`${held.dev}:${held.ino}:false`)) { out.kept.push({ path, why: "it changed while it was being checked" }); continue; }
      unlinkSync(full);
      out.removed.push({ path, sha256: digest, bytes: body.length });
    } catch (e) { out.kept.push({ path, why: `it could not be removed (${(e as NodeJS.ErrnoException).code ?? "error"})` }); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  if (o.before) {
    // Folders the run made, deepest first. rmdir removes an empty folder only.
    const made = new Set<string>();
    for (const { path } of out.removed) for (let p = path.split("/").slice(0, -1); p.length > 0; p = p.slice(0, -1)) if (!o.before.has(fold(p.join("/")))) made.add(p.join("/"));
    for (const dir of [...made].sort((a, b) => b.length - a.length)) { try { rmdirSync(join(root, dir)); } catch { /* something else is in it */ } }
  }
  return out;
}

/** What is there now of the named files, each with what it holds: what the owner is shown and then approves. */
export function presentFiles(root: string, paths: readonly string[]): Array<{ path: string; sha256: string }> {
  return paths.filter((p) => unsafe(root, p) === null).map((path) => ({ path, sha256: createHash("sha256").update(readFileSync(join(root, path))).digest("hex") }));
}
