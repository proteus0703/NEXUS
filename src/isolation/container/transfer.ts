/**
 * Controlled file transfer. Nothing is mounted: a copy of the workload's folder is made in a folder of NEXUS's and copied
 * into the container, and what comes back is one file that NEXUS checks name by name before writing anything itself.
 */
import { copyFileSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeFolder } from "../../cleanup.ts";
import { NexusError } from "../../errors.ts";
import { refusedPath, relPath, resolveInside } from "../../execution/paths.ts";
import { copyTree, fileHashesAsync, inspectTree, listTree, planChanges, type TreeLimits } from "../../execution/workspace.ts";
import { COLLECTOR_PATH, ENTRY_SCRIPT } from "./guest.ts";

export interface Bounds { files: number; inputBytes: number; outputBytes: number }
/** `folder` is what is copied into the container; `sent`, the hash of every file of the workload's in it. */
export interface Staged { folder: string; sent: Map<string, string> }
export interface Bundle { files: Array<{ path: string; data: Buffer }>; removed: string[]; skipped: string[] }

export async function stageInputs(source: string, into: string, bounds: Bounds): Promise<Staged> {
  const problems = inspectTree(source, { maxFiles: bounds.files, maxBytes: bounds.inputBytes, maxDepth: 32 });
  if (problems.length) throw new NexusError("WORKSPACE_REFUSED", `the folder is not copied into a container: ${problems.slice(0, 3).join("; ")}`);
  const folder = join(into, "job");
  copyTree(source, join(folder, "work"));
  const sent = await fileHashesAsync(join(folder, "work"));
  const nexus = join(folder, "nexus");
  mkdirSync(nexus);
  writeFileSync(join(nexus, "manifest.json"), JSON.stringify({ maxFiles: bounds.files, maxBytes: bounds.outputBytes, files: Object.fromEntries(sent) }));
  writeFileSync(join(nexus, "entry.sh"), ENTRY_SCRIPT);
  copyFileSync(COLLECTOR_PATH, join(nexus, "collect.mjs"));
  return { folder, sent };
}

/** A name from a container: the rules of every agent path, and no backslash, which Linux would take as part of a name. */
function fromContainer(path: unknown): string {
  if (typeof path === "string" && path.includes("\\")) throw refusedPath(path, "it has a backslash");
  return relPath(path);
}

export function parseBundle(data: Buffer, bounds: Bounds): Bundle {
  const refuse = (why: string): never => { throw new NexusError("PATH_REFUSED", `what the container handed back is refused: ${why}`); };
  const tooMuch = (why: string): never => { throw new NexusError("LIMIT_REACHED", `nothing was taken back from the container: ${why}`); };
  let value: unknown;
  try { value = JSON.parse(data.toString("utf8")); }
  catch { return refuse("it is not JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse("it is not an object");
  const { version, problem, files, removed, skipped = [] } = value as Record<string, unknown>;
  if (version !== 1) return refuse("it is of no known version");
  if (problem !== undefined) return tooMuch(String(problem).slice(0, 200));
  if (!Array.isArray(files) || !Array.isArray(removed) || !Array.isArray(skipped)) return refuse("a list is missing");
  if (files.length > bounds.files || removed.length > bounds.files || skipped.length > bounds.files) return tooMuch(`more than ${bounds.files} files`);
  let bytes = 0;
  const written = files.map((file: unknown) => {
    const { path, data: encoded } = (typeof file === "object" && file !== null ? file : {}) as Record<string, unknown>;
    if (typeof encoded !== "string" || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return refuse("a file is not base64");
    const content = Buffer.from(encoded, "base64");
    if ((bytes += content.length) > bounds.outputBytes) tooMuch(`more than ${bounds.outputBytes} bytes`);
    return { path: fromContainer(path), data: content };
  });
  return { files: written, removed: removed.map(fromContainer), skipped: skipped.map((name) => String(name).slice(0, 200)) };
}

/**
 * Writes a checked bundle into `target`. The result is first put together in a folder of NEXUS's from what was sent; then
 * only the differences are applied, and only if `target` still holds what was sent wherever it is to change.
 */
export async function applyBundle(staged: Staged, bundle: Bundle, target: string, scratch: string, limits: TreeLimits): Promise<{ written: string[]; removed: string[] }> {
  const problems = inspectTree(target, limits);
  if (problems.length) throw new NexusError("WORKSPACE_REFUSED", `nothing was applied: ${problems.slice(0, 3).join("; ")}`);
  const removed = [...new Set(bundle.removed.filter((rel) => staged.sent.has(rel)))].sort();

  // On Windows two spellings of a name are one file or folder.
  const spelled = new Map<string, string>();
  const going = new Set(removed);
  for (const path of [...listTree(target).filter((rel) => !going.has(rel)), ...bundle.files.map((f) => f.path)]) {
    const parts = path.split("/");
    for (let n = 1; n <= parts.length; n++) {
      const prefix = parts.slice(0, n).join("/");
      const known = spelled.get(prefix.toLowerCase());
      if (known !== undefined && known !== prefix) throw refusedPath(path, "it differs only in case from another name");
      spelled.set(prefix.toLowerCase(), prefix);
    }
  }

  const result = join(scratch, "result");
  copyTree(join(staged.folder, "work"), result);
  for (const rel of removed) rmSync(resolveInside(result, rel), { force: true });
  for (const file of bundle.files) {
    const at = resolveInside(result, file.path);
    if (lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) {
      if (listTree(at).length) throw refusedPath(file.path, "a folder that still holds files is in the way");
      removeFolder(at);
    }
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, file.data);
  }
  const before = await fileHashesAsync(result);
  const plan = await planChanges(staged.sent, result, target);
  if (plan.conflicts.length) throw new NexusError("WORKSPACE_REFUSED", `nothing was applied: the folder changed while the container ran (${plan.conflicts.slice(0, 5).join(", ")})`);
  plan.apply();
  return { written: [...before].filter(([rel, hash]) => staged.sent.get(rel) !== hash).map(([rel]) => rel).sort(), removed };
}
