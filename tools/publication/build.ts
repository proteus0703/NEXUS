/**
 * Builds the proposed publication tree (NEXUS-07 §12) in a folder outside the repository: the tracked files the allow list
 * names, with private notes cut out, scanned, and listed with their hashes. Nothing is published, pushed or sent. A
 * finding means there is no candidate: whatever an earlier run left at that place is removed.
 *
 *   node tools/publication/build.ts --out <folder> [--deny <file>] [--licence-confirmed] [--allow-uncommitted]
 *
 *   --out                the candidate's folder; beside it go <folder>.inventory.sha256 and <folder>.report.json
 *   --deny               a file of further words that must not appear, one a line (# starts a comment). Keep it outside
 *   --licence-confirmed  the owner has confirmed the licence in LICENSE for publication: include it
 *   --allow-uncommitted  take the files as they are in the checkout, committed or not
 *
 * Exit: 0 a candidate was built; 1 refused or findings; 2 the command was not understood.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { removeFolder } from "../../src/cleanup.ts";
import { ALLOW } from "./allow-list.ts";
import { EXCEPTIONS } from "./exceptions.ts";
import { gatherFacts, git, repositoryFolders } from "./facts.ts";
import { applyExceptions, hashOf, needlesFrom, scanFile, type Finding, type MachineFacts, type Reviewed } from "./scan.ts";

export interface AllowList {
  directories: ReadonlyArray<{ path: string; extensions: readonly string[] }>;
  /** Single files. Each has to be there. */
  files: readonly string[];
  /** Copied, and then required, only with the owner's confirmation of the licence. */
  licence: readonly string[];
  /** Folders kept back although files of their kind are listed. */
  withheld?: readonly string[];
}

export interface AssembleOptions {
  repo: string;
  allow: AllowList;
  facts: MachineFacts;
  exceptions: readonly Reviewed[];
  licenceConfirmed: boolean;
  allowUncommitted: boolean;
}
export interface BuildOptions extends AssembleOptions { destination: string }

export interface Rewritten { file: string; what: string; count: number }
/** A gap or an owner's decision that the text itself says is still open. */
export interface Open { file: string; line: number; kind: string }

export interface Assembled {
  files: Map<string, Buffer>;
  findings: Finding[];
  unusedExceptions: Reviewed[];
  /** Tracked files that are not published. */
  leftOut: string[];
  rewritten: Rewritten[];
  open: Open[];
  commit: string;
  uncommitted: boolean;
  licence: "included" | "omitted";
}

export interface BuildReport extends Omit<Assembled, "files"> {
  schema: "nexus.publication-report/1";
  ok: boolean;
  files: Array<{ path: string; bytes: number; sha256: string }>;
}

const SCHEMA = "nexus.publication-report/1";
/** Far above any source file: past it something is in the tree that does not belong there. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const PRIVATE_START = "<!-- private:start -->";
const PRIVATE_END = "<!-- private:end -->";
/** Only here is the private folder's path an invented example that may be swapped for another. */
const REWRITE_PATHS_IN = ["test/"];

const extension = (path: string): string => /\.[^./]+$/.exec(path)?.[0] ?? "";

/** Whether a tracked file of this path is one that goes out; `licence`: the owner has confirmed the licence. */
export function published(path: string, allow: AllowList, licence = false): boolean {
  if (allow.files.includes(path) || (licence && allow.licence.includes(path))) return true;
  if (allow.licence.includes(path) || allow.withheld?.some((folder) => path.startsWith(`${folder}/`))) return false;
  return allow.directories.some((d) => path.startsWith(`${d.path}/`) && d.extensions.includes(extension(path)));
}

/** Cuts the private blocks of a document out. Null when a block is opened or closed without the other. */
export function withoutPrivate(text: string): { text: string; blocks: number } | null {
  const kept: string[] = [];
  let inside = false, blocks = 0;
  for (const line of text.split("\n")) {
    const mark = line.trim();
    if (mark === PRIVATE_START) { if (inside) return null; inside = true; blocks++; }
    else if (mark === PRIVATE_END) { if (!inside) return null; inside = false; }
    else if (!inside) kept.push(line);
  }
  return inside ? null : { text: kept.join("\n"), blocks };
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Swaps the private folder, however its separators are written, for an invented one written the same way. `root` is one of
 * the private roots; only those that lie in no other are given.
 */
function withoutFolder(text: string, root: string): { text: string; count: number } {
  const names = root.split(/[\\/]+/).filter((n) => n !== "");
  if (names.length < 2) return { text, count: 0 };
  const posix = root.startsWith("/");
  const invented = posix ? ["synthetic", names[names.length - 1]!] : ["C:", "synthetic", names[names.length - 1]!];
  const pattern = new RegExp(`${posix ? "([\\\\/]{1,8})" : ""}${names.map(escaped).join(posix ? "[\\\\/]{1,8}" : "([\\\\/]{1,8})")}(?![A-Za-z0-9_-])`, "gi");
  let count = 0;
  const changed = text.replace(pattern, (match: string, ...groups: unknown[]) => {
    count++;
    const separator = typeof groups[0] === "string" ? groups[0] : "/";
    const written = `${posix ? separator : ""}${invented.join(separator)}`;
    return match === match.toLowerCase() ? written.toLowerCase() : written;
  });
  return { text: changed, count };
}

/** package.json and package-lock.json without the field that states a licence for this package. */
function withoutLicenceField(path: string, text: string): string | null {
  const parsed = JSON.parse(text) as { license?: unknown; packages?: Record<string, { license?: unknown }> };
  const holder = path === "package-lock.json" ? parsed.packages?.[""] : undefined;
  if (parsed.license === undefined && holder?.license === undefined) return null;
  delete parsed.license;
  if (holder) delete holder.license;
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

const within = (outer: string, inner: string): boolean => {
  const way = relative(outer, inner);
  return way === "" || (way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way));
};

/** The path with every existing part resolved through links and junctions. */
function real(path: string): string {
  if (existsSync(path)) return realpathSync.native(path);
  const parent = dirname(path);
  return parent === path ? path : join(real(parent), basename(path));
}

/** Looks at the checkout and says what the candidate would hold. Writes nothing. */
export async function assemble(options: AssembleOptions): Promise<Assembled> {
  const { allow, facts, licenceConfirmed } = options;
  const { checkout } = await repositoryFolders(options.repo);
  const commit = (await git(checkout, ["rev-parse", "HEAD"])).trim();
  const uncommitted = (await git(checkout, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=no"])) !== "";
  if (uncommitted && !options.allowUncommitted) throw new Error("there are uncommitted changes: commit them, or ask for them with --allow-uncommitted");
  const tracked = (await git(checkout, ["ls-files", "-z", "--cached"])).split("\0").filter((p) => p !== "").sort();

  const needles = needlesFrom(facts);
  const roots = facts.privateRoots.map((r) => resolve(r));
  const outermost = roots.filter((r) => !roots.some((other) => other !== r && within(other, r)));
  const top = real(checkout);
  const files = new Map<string, Buffer>();
  const found: Finding[] = [];
  const rewritten: Rewritten[] = [];
  const open: Open[] = [];
  const problem = (file: string, rule: string): void => { found.push({ file, line: 0, rule, sha256: hashOf(`${rule} ${file}`) }); };

  for (const path of [...allow.files, ...(licenceConfirmed ? allow.licence : [])]) if (!tracked.includes(path)) problem(path, "missing");

  for (const path of tracked.filter((p) => published(p, allow, licenceConfirmed))) {
    const source = join(checkout, path);
    const state = lstatSync(source, { throwIfNoEntry: false });
    if (!state) { problem(path, "missing"); continue; }
    // Only an ordinary file of this checkout: a link or junction could bring in anything.
    if (!state.isFile() || state.size > MAX_FILE_BYTES || !within(top, real(source))) { problem(path, "not-a-file"); continue; }
    let bytes: Buffer = readFileSync(source);
    if (path.endsWith(".md")) {
      const cut = withoutPrivate(bytes.toString("utf8"));
      if (cut === null) { problem(path, "private-block"); continue; }
      if (cut.blocks > 0) { bytes = Buffer.from(cut.text); rewritten.push({ file: path, what: "private note", count: cut.blocks }); }
      cut.text.split("\n").forEach((line, i) => {
        for (const [, kind] of line.matchAll(/<!--\s{0,4}(PENDING\([a-z]{1,16}\)|OWNER)(?=[\s:]|--)/g)) open.push({ file: path, line: i + 1, kind: kind! });
      });
    }
    if (!licenceConfirmed && (path === "package.json" || path === "package-lock.json")) {
      const changed = withoutLicenceField(path, bytes.toString("utf8"));
      if (changed !== null) { bytes = Buffer.from(changed); rewritten.push({ file: path, what: "licence field", count: 1 }); }
    }
    if (REWRITE_PATHS_IN.some((folder) => path.startsWith(folder)) && !bytes.includes(0)) {
      let text = bytes.toString("utf8"), count = 0;
      for (const root of outermost) { const next = withoutFolder(text, root); text = next.text; count += next.count; }
      if (count > 0) { bytes = Buffer.from(text); rewritten.push({ file: path, what: "private folder", count }); }
    }
    found.push(...scanFile(path, bytes, needles));
    files.set(path, bytes);
  }

  const reviewed = applyExceptions(found, options.exceptions);
  return {
    files, findings: reviewed.findings, unusedExceptions: reviewed.unused, leftOut: tracked.filter((p) => !files.has(p)), rewritten, open,
    commit, uncommitted, licence: licenceConfirmed ? "included" : "omitted",
  };
}

const reportOf = (destination: string): string => `${destination}.report.json`;
const inventoryOf = (destination: string): string => `${destination}.inventory.sha256`;

/** True when this builder made what is at `destination`, or nothing is there. */
function removable(destination: string): boolean {
  if (!existsSync(destination)) return true;
  if (!lstatSync(destination).isDirectory()) return false;
  if (readdirSync(destination).length === 0) return true;
  try { return (JSON.parse(readFileSync(reportOf(destination), "utf8")) as { schema?: unknown }).schema === SCHEMA; }
  catch { return false; }
}

export async function buildCandidate(options: BuildOptions): Promise<BuildReport> {
  const destination = resolve(options.destination);
  const folders = await repositoryFolders(options.repo);
  const out = real(destination);
  for (const inside of [folders.checkout, folders.main, folders.gitDir, ...folders.worktrees].map((p) => real(resolve(p)))) {
    if (within(inside, out) || within(out, inside)) throw new Error("the candidate has to be in a folder outside the repository, one that does not hold it either");
  }
  if (!removable(destination)) throw new Error(`${destination} holds something that was not made by this builder: choose another folder`);

  const { files, ...assembled } = await assemble(options);
  removeFolder(destination);
  const ok = assembled.findings.length === 0;
  const listed = ok ? [...files].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: hashOf(bytes) })) : [];
  const report: BuildReport = { schema: SCHEMA, ok, ...assembled, files: listed };
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(reportOf(destination), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(inventoryOf(destination), listed.map((f) => `${f.sha256}  ${f.path}\n`).join(""));
  if (!ok) return report;

  // Built beside the destination and moved into place whole, so that half a candidate is never taken for one.
  const staging = `${destination}.staging-${randomBytes(4).toString("hex")}`;
  try {
    for (const [path, bytes] of files) {
      mkdirSync(dirname(join(staging, path)), { recursive: true });
      writeFileSync(join(staging, path), bytes, { flag: "wx" });
    }
    renameSync(staging, destination);
  } finally {
    removeFolder(staging);
  }
  return report;
}

const USAGE = "usage: node tools/publication/build.ts --out <folder> [--deny <file>] [--licence-confirmed] [--allow-uncommitted]";
const SHOWN = 200;

export interface CliContext { repo: string; say(line: string): void; allow?: AllowList; exceptions?: readonly Reviewed[] }

export async function runCli(args: string[], { repo, say, allow = ALLOW, exceptions = EXCEPTIONS }: CliContext): Promise<number> {
  let values: { out?: string; deny?: string; "licence-confirmed"?: boolean; "allow-uncommitted"?: boolean };
  try {
    ({ values } = parseArgs({
      args, strict: true, allowPositionals: false,
      options: { out: { type: "string" }, deny: { type: "string" }, "licence-confirmed": { type: "boolean" }, "allow-uncommitted": { type: "boolean" } },
    }));
    if (!values.out) throw new Error("--out names the candidate's folder");
  } catch (e) {
    say(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  try {
    const denied = values.deny === undefined ? [] : readFileSync(values.deny, "utf8").split("\n").filter((line) => !line.trimStart().startsWith("#"));
    const report = await buildCandidate({
      repo, destination: values.out!, allow, exceptions, facts: await gatherFacts(repo, { denied }),
      licenceConfirmed: values["licence-confirmed"] === true, allowUncommitted: values["allow-uncommitted"] === true,
    });
    for (const f of report.findings.slice(0, SHOWN)) say(`  ${f.file}:${f.line}  ${f.rule}  ${f.sha256.slice(0, 12)}`);
    for (const e of report.unusedExceptions) say(`  unused exception: ${e.file}  ${e.rule}`);
    for (const o of report.open) say(`  still open: ${o.file}:${o.line}  ${o.kind}`);
    if (!report.ok) {
      say(`No candidate: ${report.findings.length} finding(s). Places are listed above and in ${reportOf(resolve(values.out!))}.`);
      return 1;
    }
    say(`Candidate built from commit ${report.commit.slice(0, 12)}${report.uncommitted ? " with uncommitted changes" : ""}: ${report.files.length} files, ${report.leftOut.length} tracked files left out.`);
    say(report.licence === "included" ? "The licence in LICENSE is included, on the owner's confirmation."
      : "No licence is included: LICENSE and the package's licence fields are left out until the owner confirms one.");
    say("Nothing has been published. Read the files and the inventory before passing them on.");
    return 0;
  } catch (e) {
    say(`Not done: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2), { repo: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."), say: (line) => console.log(line) });
}
