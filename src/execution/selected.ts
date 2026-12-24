/**
 * A folder the owner names on this computer (requirement A): a project folder of their own, or a folder of requirement and blueprint
 * documents. What is said of one that cannot be used is said in the owner's words: which drive is not there, what is missing, what cannot
 * be read. Nothing here writes, and nothing here chooses another folder in place of the one named.
 *
 * "This computer" is the one NEXUS runs on, not the one the browser is on: the path is looked at by the server, and a list of folders
 * to choose from is made by the server (`listFolders`). That is what lets the same choice be made from another device later.
 */
import { lstatSync, readdirSync, realpathSync, existsSync } from "node:fs";
import { dirname, isAbsolute, parse, resolve } from "node:path";
import { samePath } from "./paths.ts";

export type FolderCode = "PATH_INVALID" | "DRIVE_UNAVAILABLE" | "FOLDER_MISSING" | "NOT_A_FOLDER" | "FOLDER_NO_ACCESS" | "FOLDER_IS_LINK";
export interface FolderProblem { code: FolderCode; message: string }
export type FolderLook = { ok: true; path: string } | ({ ok: false } & FolderProblem);

const MAX_PATH_CHARS = 1024;
const refused = (code: FolderCode, message: string): FolderLook => ({ ok: false, code, message });
const denied = (e: unknown): boolean => ["EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "");

export type PathLook = { ok: true; path: string } | ({ ok: false } & FolderProblem);
/**
 * Whether `given`, exactly as it was typed, is a full path on a drive of this computer that NEXUS takes: judged from the text alone,
 * before anything is resolved against a folder NEXUS happens to be running in, and before anything is looked at or made. Refused: a
 * relative path ("app", ".\\app"), a drive-relative one ("C:app"), a path from the root of an unnamed drive ("\\app"), a network or
 * device path, and one that says where it is in a roundabout way (a "." or ".." part, a part ending in a dot or a space, or a character
 * a name cannot have). `path` is the same path with its separators made regular: it names the same place the text did, nothing else.
 */
export function fullPath(given: unknown): PathLook {
  const no = (message: string): PathLook => ({ ok: false, code: "PATH_INVALID", message });
  if (typeof given !== "string" || given.trim() === "") return no("Give the full path of a folder on the computer NEXUS runs on, for example C:\\Projects\\my-app.");
  const typed = given.trim();
  if (typed.length > MAX_PATH_CHARS || typed.includes("\0")) return no("That path is too long or holds a character a path cannot have.");
  if (process.platform === "win32" && /^[\\/]{2}/.test(typed)) return no("A network location (\\\\server\\share) or a device path cannot be a project folder in this version. Use a folder on a drive of this computer.");
  if (!isAbsolute(typed) || (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(typed))) return no(`"${typed}" is not a full path. Give the whole path from the drive, for example C:\\Projects\\my-app.`);
  const parts = typed.slice(process.platform === "win32" ? 3 : 1).split(/[\\/]+/).filter((part, i, all) => !(part === "" && i === all.length - 1));
  for (const part of parts) {
    if (part === "." || part === "..") return no(`"${typed}" goes through "${part}". Give the path of the folder itself, without "." or "..".`);
    if (part === "" || /[. ]$/.test(part) || (process.platform === "win32" && /[<>:"|?*\u0000-\u001f]/.test(part))) return no(`"${part}" in "${typed}" cannot be the name of a folder.`);
  }
  return { ok: true, path: resolve(typed) };
}

/**
 * Looks at the folder `given` names, as it is now. `path` is where it really is, in the spelling the disk has. A folder reached through a
 * link is refused, and its real place is named, so that what is recorded is where the files are.
 */
export function lookAtFolder(given: unknown): FolderLook {
  const full = fullPath(given);
  if (!full.ok) return full;
  const path = full.path;
  const { root } = parse(path);
  if (!existsSync(root)) return refused("DRIVE_UNAVAILABLE", `Drive ${root.replace(/[\\/]+$/, "")} is not available on this computer right now. If it is a removable or network drive, connect it and try again.`);
  let stat;
  try { stat = lstatSync(path, { throwIfNoEntry: false }); }
  catch (e) { return refused(denied(e) ? "FOLDER_NO_ACCESS" : "FOLDER_MISSING", denied(e) ? `NEXUS is not allowed to look at ${path}. Check the folder's permissions for the account NEXUS runs under.` : `${path} could not be looked at (${(e as NodeJS.ErrnoException).code ?? "error"}).`); }
  if (stat === undefined) return refused("FOLDER_MISSING", `There is no folder at ${path}. It may have been moved, renamed or deleted.`);
  if (stat.isSymbolicLink()) return refused("FOLDER_IS_LINK", `${path} is a link to another place, not a folder itself. Give the folder it points to.`);
  if (!stat.isDirectory()) return refused("NOT_A_FOLDER", `${path} is a file, not a folder.`);
  let real: string;
  try {
    real = realpathSync.native(path);
    readdirSync(path);
  } catch (e) { return refused(denied(e) ? "FOLDER_NO_ACCESS" : "FOLDER_MISSING", denied(e) ? `NEXUS is not allowed to read ${path}. Check the folder's permissions for the account NEXUS runs under.` : `${path} could not be read (${(e as NodeJS.ErrnoException).code ?? "error"}).`); }
  if (!samePath(real, path)) return refused("FOLDER_IS_LINK", `${path} is reached through a link; the folder really is at ${real}. Give that path.`);
  return { ok: true, path: real };
}

export interface FolderListing { path: string | null; parent: string | null; folders: string[]; drives: string[]; problem: string | null; more: boolean }
const MAX_LISTED = 500;

/** The drives of this computer that are there now. */
function drives(): string[] {
  if (process.platform !== "win32") return ["/"];
  const found: string[] = [];
  for (let c = 65; c <= 90; c++) { const root = `${String.fromCharCode(c)}:\\`; if (existsSync(root)) found.push(root); }
  return found;
}

/**
 * The folders inside `given`, by name, for choosing one: what a Browse dialog shows. Only names of folders are returned, never files or
 * anything in them. With no path, the drives. A path that cannot be read is answered with why, and with nothing listed.
 */
export function listFolders(given: unknown): FolderListing {
  const all = drives();
  if (given === undefined || given === null || given === "") return { path: null, parent: null, folders: [], drives: all, problem: null, more: false };
  const look = lookAtFolder(given);
  if (!look.ok) return { path: null, parent: null, folders: [], drives: all, problem: look.message, more: false };
  const names: string[] = [];
  try {
    for (const entry of readdirSync(look.path, { withFileTypes: true })) if (entry.isDirectory()) names.push(entry.name);
  } catch (e) { return { path: look.path, parent: null, folders: [], drives: all, problem: `${look.path} could not be read (${(e as NodeJS.ErrnoException).code ?? "error"}).`, more: false }; }
  names.sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
  const up = dirname(look.path);
  return { path: look.path, parent: samePath(up, look.path) ? null : up, folders: names.slice(0, MAX_LISTED), drives: all, problem: null, more: names.length > MAX_LISTED };
}
