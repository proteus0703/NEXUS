/**
 * NEXUS's own browser folder, var/browsers: versions of Chrome for Testing put there by tools/browser.ts, each with a record
 * of what was installed, and a pointer to the one in use. This module only reads. Nothing in the product downloads, updates
 * or removes a browser.
 *
 * The record says what the files were when they were installed, so a later change is noticed. It is not a signature: whoever
 * can rewrite the files can rewrite the record too. Nothing NEXUS runs for an agent is given this folder to write; the
 * owner's account has it.
 */
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_STORE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "var", "browsers");
export const PRODUCT = "chrome-for-testing";
export const RECORD_FILE = "nexus-browser.json";
export const CURRENT_FILE = "current.json";
export const PLATFORMS = ["win64", "linux64"] as const;
export type BrowserPlatform = (typeof PLATFORMS)[number];
export const VERSION_PATTERN = /^\d{1,6}\.\d{1,6}\.\d{1,6}\.\d{1,6}$/;

/** More than a browser's folder holds, so that a made-up record or tree cannot keep NEXUS busy. */
export const MAX_FILES = 10_000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;

export interface InstalledFile { path: string; size: number; sha256: string }

export interface InstallRecord {
  schema: "nexus.browser-install/1";
  product: typeof PRODUCT;
  version: string;
  platform: BrowserPlatform;
  /** Relative to the version's folder, with forward slashes. */
  executable: string;
  /** The address or the file it came from. */
  source: string;
  /** The archive it was unpacked from. `pinned` is the checksum that was agreed before it was unpacked. */
  archive: { size: number; sha256: string; md5: string; pinned: "sha256" | "md5" };
  /** What Windows said about the program's signature when it was installed; null where nothing was asked. */
  publisher: { status: string; signer: string | null } | null;
  /** On Windows: the account Chrome's own sandbox was let read this version's folder with (tools/browser.ts). */
  sandboxRead?: string;
  installedAt: string;
  files: InstalledFile[];
}

export interface CurrentPointer { schema: "nexus.browser-current/1"; current: string; previous: string | null; changedAt: string }

/** A version in the folder. */
export interface Installed { version: string; dir: string; executable: string; record: InstallRecord }

export const productDir = (store: string): string => join(store, PRODUCT);
export const versionDir = (store: string, version: string): string => join(productDir(store), version);

/** A path inside a folder as a record writes it: forward slashes, nothing that could lead out of it. */
export function safeRelative(path: unknown): path is string {
  return typeof path === "string" && path !== "" && !path.includes("\\") && !path.includes(":") && !path.includes("\0")
    && path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** The file's JSON, or null when there is no such file. */
function readJson(path: string): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > MAX_JSON_BYTES) throw new Error(`${path} is not a file of a sensible size`);
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (e) { throw new Error(`${path} cannot be read: ${(e as Error).message}`); }
}

const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
const isVersion = (value: unknown): value is string => typeof value === "string" && VERSION_PATTERN.test(value);

/** The pointer to the version in use; null when none has been chosen. */
export function readCurrent(store: string): CurrentPointer | null {
  const path = join(productDir(store), CURRENT_FILE);
  const read = readJson(path) as Partial<CurrentPointer> | null;
  if (read === null) return null;
  if (read.schema !== "nexus.browser-current/1" || !isVersion(read.current) || !(read.previous === null || isVersion(read.previous))) {
    throw new Error(`${path} does not name a version`);
  }
  return read as CurrentPointer;
}

/** The record of one version, checked for what NEXUS relies on. */
export function readInstalled(store: string, version: string): Installed {
  if (!isVersion(version)) throw new Error(`${JSON.stringify(version)} is no version`);
  const dir = versionDir(store, version);
  const record = readJson(join(dir, RECORD_FILE)) as InstallRecord | null;
  if (record === null) throw new Error(`version ${version} has no record of being installed (${dir})`);
  const sound = record.schema === "nexus.browser-install/1" && record.product === PRODUCT && record.version === version
    && PLATFORMS.includes(record.platform) && Array.isArray(record.files) && record.files.length <= MAX_FILES
    && record.files.every((f) => safeRelative(f?.path) && Number.isSafeInteger(f.size) && f.size >= 0 && typeof f.sha256 === "string")
    && safeRelative(record.executable) && record.files.some((f) => f.path === record.executable);
  if (!sound) throw new Error(`the record of version ${version} is not one NEXUS wrote (${join(dir, RECORD_FILE)})`);
  const executable = join(dir, ...record.executable.split("/"));
  if (!isFile(executable)) throw new Error(`the program of version ${version} is not there (${executable})`);
  return { version, dir, executable, record };
}

/** The version in use, or null when none has been chosen. Throws, saying why, when the choice cannot be honoured. */
export function currentBrowser(store: string = DEFAULT_STORE): Installed | null {
  const pointer = readCurrent(store);
  return pointer === null ? null : readInstalled(store, pointer.current);
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Every file below `dir`, relative and with forward slashes. A link is reported as such and not followed. */
export function filesBelow(dir: string): { files: string[]; links: string[] } {
  const files: string[] = [];
  const links: string[] = [];
  const folders = [""];
  for (let i = 0; i < folders.length; i++) {
    for (const entry of readdirSync(join(dir, folders[i]!), { withFileTypes: true })) {
      const path = folders[i] === "" ? entry.name : `${folders[i]}/${entry.name}`;
      if (entry.isDirectory()) folders.push(path);
      else if (entry.isFile()) files.push(path);
      else links.push(path);
      if (files.length + folders.length > MAX_FILES) throw new Error(`there are more than ${MAX_FILES} files and folders in ${dir}`);
    }
  }
  return { files, links };
}

/** What the browser could load: one of these that was not installed has been put there. */
const LOADABLE = /\.(exe|dll|so|com|scr|ocx|cpl|drv|sys)$/i;

/**
 * How the files differ from what was installed, or null when they do not. Always: every file there and of its size, the
 * program's content, no link and no added program or library. With `full`, the content of every file.
 */
export async function verifyInstalled(installed: Installed, { full }: { full: boolean }): Promise<string | null> {
  const { dir, record } = installed;
  const found = filesBelow(dir);
  if (found.links.length > 0) return `${found.links[0]} is a link`;
  const listed = new Set(record.files.map((f) => f.path));
  const added = found.files.find((path) => path !== RECORD_FILE && !listed.has(path) && LOADABLE.test(path));
  if (added !== undefined) return `${added} was not installed`;
  for (const file of record.files) {
    const path = join(dir, ...file.path.split("/"));
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return `${file.path} is missing`;
    if (stat.size !== file.size) return `${file.path} has changed size`;
    if ((full || file.path === record.executable) && (await sha256File(path)) !== file.sha256) return `${file.path} has changed`;
  }
  return null;
}
