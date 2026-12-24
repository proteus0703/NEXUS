/**
 * Which names the execution layer accepts. Anything that Windows could read as something other than what it says (a drive,
 * a share, a stream, a short name, a device, a name with a trailing dot) is refused rather than normalised.
 */
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { NexusError } from "../errors.ts";

const DEVICE = /^(CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f<>:"|?*]/;
const MAX_PATH = 1024;
const MAX_SEGMENT = 200;

export const refusedPath = (input: unknown, why: string): NexusError =>
  new NexusError("PATH_REFUSED", `path ${JSON.stringify(String(input).slice(0, 120))} is refused: ${why}`);

export const isDeviceName = (segment: string): boolean => DEVICE.test((segment.split(".")[0] ?? "").replace(/ +$/, ""));

/** A Windows 8.3 short name such as PROGRA~1 or LONGFI~1.TXT: an alias of some other, longer name. */
function isShortName(segment: string): boolean {
  const dot = segment.lastIndexOf(".");
  const base = dot > 0 ? segment.slice(0, dot) : segment;
  const ext = dot > 0 ? segment.slice(dot + 1) : "";
  return base.length <= 8 && ext.length <= 3 && /~\d+$/.test(base);
}

/** Validates a path given by an agent. Returns it with forward slashes. */
export function relPath(input: unknown): string {
  if (typeof input !== "string" || input === "") throw refusedPath(input, "it is not a non-empty string");
  if (input.length > MAX_PATH) throw refusedPath(input, "it is too long");
  if (FORBIDDEN_CHARS.test(input)) throw refusedPath(input, "it has a drive, stream, wildcard or control character");
  const segments = input.split(/[\\/]/);
  for (const s of segments) {
    if (s === "") throw refusedPath(input, "it is absolute or has an empty segment");
    if (s === "." || s === "..") throw refusedPath(input, "it has a relative segment");
    if (s.length > MAX_SEGMENT) throw refusedPath(input, "a name is too long");
    if (/[. ]$/.test(s)) throw refusedPath(input, "a name ends with a dot or a space");
    if (s.toLowerCase() === ".git") throw refusedPath(input, "git data is not reachable");
    if (isShortName(s)) throw refusedPath(input, "it uses a short (8.3) name");
    if (isDeviceName(s)) throw refusedPath(input, "it names a device");
  }
  return segments.join("/");
}

/** Project, run and assignment identifiers become folder names, so their alphabet is small. */
export function safeId(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) || isDeviceName(value)) {
    throw refusedPath(value, `it is not a valid ${what}`);
  }
  return value;
}

/** Strictly inside: neither the parent itself nor a sibling that only shares its prefix. Case rules are the platform's. */
export function isWithin(parent: string, child: string): boolean {
  const r = relative(resolve(parent), resolve(child));
  return r !== "" && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
}

export const samePath = (a: string, b: string): boolean => relative(resolve(a), resolve(b)) === "";

/**
 * Joins a validated relative path to `root` and checks what exists of it on disk: no link or junction anywhere on the way,
 * no file used as a folder, and the real path of every existing part is where it appears to be.
 */
export function resolveInside(root: string, input: string): string {
  const rel = relPath(input);
  const segments = rel.split("/");
  try {
    if (!samePath(realpathSync.native(root), root)) throw refusedPath(rel, "the root folder is not a real folder");
    let current = root;
    for (const [i, segment] of segments.entries()) {
      current = join(current, segment);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink()) throw refusedPath(rel, "it passes through a link");
      if (i < segments.length - 1 && !stat.isDirectory()) throw refusedPath(rel, "a file is used as a folder");
      if (!samePath(realpathSync.native(current), current)) throw refusedPath(rel, "it does not resolve to where it says");
    }
  } catch (e) {
    if (e instanceof NexusError) throw e;
    throw refusedPath(rel, "it cannot be resolved");
  }
  return join(root, ...segments);
}
