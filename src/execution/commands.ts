/**
 * Turns what an agent asked to run into node arguments. There are two tools and no free-form command; every file named is
 * an existing ordinary file of the run's own folder, and nothing the caller gives can become a flag of node.
 */
import { lstatSync } from "node:fs";
import { NexusError } from "../errors.ts";
import { relPath, resolveInside } from "./paths.ts";

const MAX_FILES = 200;
const MAX_ARGS = 100;
const MAX_ARG = 4096;
/** The test runner reads its file arguments as patterns. */
const PATTERN_CHARS = /[*?[\]{}()!]/;

const refuse = (why: string): never => { throw new NexusError("COMMAND_REFUSED", `command refused: ${why}`); };

/** A path to an existing file inside `root`, relative, with forward slashes. */
function file(root: string, path: unknown): { rel: string; absolute: string } {
  if (typeof path === "string" && path.startsWith("-")) return refuse("a file name may not start with '-'");
  const absolute = resolveInside(root, path as string);
  const stat = lstatSync(absolute, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink > 1) throw new NexusError("PATH_REFUSED", `${String(path)} is not a file in the workspace`);
  return { rel: relPath(path), absolute };
}

function strings(value: unknown, max: number, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) return refuse(`${what} must be a list of at most ${max}`);
  for (const v of value) if (typeof v !== "string" || v.length > MAX_ARG || v.includes("\0")) refuse(`${what} must be plain strings`);
  return value as string[];
}

/** `script args...`, with the script as an absolute path; node passes everything after it to the script. */
export function scriptArgs(root: string, command: { script: string; args?: string[] }): string[] {
  const args = strings(command.args, MAX_ARGS, "args");
  return [file(root, command.script).absolute, ...args];
}

export function testArgs(root: string, files: unknown): string[] {
  const names = strings(files, MAX_FILES, "files").map((f) => {
    if (f.startsWith("-")) refuse("a test file name may not start with '-'");
    const checked = file(root, f);
    if (PATTERN_CHARS.test(checked.rel)) refuse("a test file name may not hold pattern characters");
    return `./${checked.rel}`;
  });
  return ["--test", "--test-isolation=none", ...names];
}
