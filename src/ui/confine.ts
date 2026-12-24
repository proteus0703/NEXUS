/**
 * Confinement of the operational UI's disposable demonstration environment.
 * Everything the UI creates lives under var/ui-demo (git-ignored). Any other location is refused.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { NexusError } from "../errors.ts";

export const DEMO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "var", "ui-demo");
/** meta key whose presence marks a database as a disposable demonstration database. */
export const DEMO_MARKER_KEY = "ui_disposable_demo";
/** The label shown wherever a synthetic owner control or decision appears. */
export const SYNTHETIC_OWNER_LABEL = "SYNTHETIC OWNER - demonstration only, not authentication";

/** Operational mode (a signed-in owner) keeps its records apart from the demonstration. */
export const OPERATIONAL_ROOT = resolve(DEMO_ROOT, "..", "operational");
export const OPERATIONAL_MARKER_KEY = "ui_operational";

const refused = (why: string): NexusError => new NexusError("DEMO_PATH_REFUSED", `the operational UI only works inside its own data folder: ${why}`);

/** The path with symbolic links and junctions resolved as far as it exists; the rest is appended unchanged. */
function realish(p: string): string {
  let existing = p;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return p;
    rest.unshift(existing.slice(parent.length).replace(/^[\\/]+/, ""));
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

const inside = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
};

/** Returns the absolute path if it is `root` or lies inside it (links resolved); throws DEMO_PATH_REFUSED otherwise. */
function confine(root: string, candidate: string): string {
  const name = `var/${relative(resolve(DEMO_ROOT, ".."), root)}`;
  if (typeof candidate !== "string" || candidate.trim() === "" || candidate.includes("\0")) throw refused("empty or malformed path");
  const abs = resolve(candidate);
  if (!inside(root, abs)) throw refused(`path is outside ${name}`);
  const rel = relative(root, abs);
  if (rel.includes(":")) throw refused("alternate data streams and drive prefixes are not allowed");
  if (!inside(realish(root), realish(abs))) throw refused(`path resolves outside ${name}`);
  return abs;
}

export const confineToDemoRoot = (candidate: string): string => confine(DEMO_ROOT, candidate);
export const confineToOperationalRoot = (candidate: string): string => confine(OPERATIONAL_ROOT, candidate);

export function isInsideOperationalRoot(file: string): boolean {
  if (typeof file !== "string" || file === "") return false;
  try { confineToOperationalRoot(file); return true; } catch { return false; }
}
/** True when the database file behind an open connection lies inside var/ui-demo. In-memory databases never qualify. */
export function isInsideDemoRoot(file: string): boolean {
  if (typeof file !== "string" || file === "") return false;
  try { confineToDemoRoot(file); return true; } catch { return false; }
}
