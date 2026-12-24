/**
 * The owner's tool for NEXUS's browser folder (src/browser/store.ts): install a version of Chrome for Testing, choose the
 * one in use, go back to the previous one, remove one. It is run by hand; the product never imports it.
 *
 * Nothing is fetched or written for an installation without the owner's approval of that exact version and a checksum
 * agreed beforehand. The archive is downloaded only from Google's storage over https (or taken from a file the owner
 * names), checked, unpacked into a staging folder and moved into place whole.
 *
 * Integrity is what it can be: the files are not signed by their publisher and Google's download list carries no checksum
 * or signature. The storage server's MD5 shows damage, not who made the file. The SHA-256 of what was installed the first
 * time is kept, and a later installation of that version must match it.
 *
 * On Windows, Chrome runs its network service in an app container, which can read the browser's files only when the folder
 * says so; without that, Chrome runs that service with no sandbox at all. Chrome's own installer adds such an entry, and
 * an unpacked archive has none. So installing adds one, on the version's folder and nowhere else: read and execute, for the
 * capability "lpacChromeInstallFiles", which only an app container that declares it holds. The files are a public download,
 * and nothing is made writable. The entry goes when the version is removed; "revoke" takes it away without that.
 *
 *   node tools/browser.ts status
 *   node tools/browser.ts install --version 1.2.3.4 --md5 <32 hex> [--size <bytes>] [--archive <file>] [--use] --approve 1.2.3.4
 *   node tools/browser.ts use --version 1.2.3.4 | rollback | verify [--version 1.2.3.4]
 *   node tools/browser.ts remove --version 1.2.3.4 --approve 1.2.3.4
 *   node tools/browser.ts grant | revoke --version 1.2.3.4 --approve 1.2.3.4
 *   node tools/browser.ts qualify | unqualify --version 1.2.3.4 --approve 1.2.3.4
 *
 * The entry is not all Chrome's sandbox needs. Windows must also hold an app container profile for the exact path of
 * chrome.exe, which Chrome makes when it is started with the user's own folders and not with the ones NEXUS gives it.
 * "qualify" starts the installed browser once that way, on a blank page, and then checks it as NEXUS starts it; NEXUS goes
 * on checking the running browser at every start. "unqualify" removes that profile with Windows' own call.
 */
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { icacls, SANDBOX_CAPABILITY, SANDBOX_SID, sandboxCanRead } from "../src/browser/sandbox-entry.ts";
import { browserReadiness } from "../src/browser/readiness.ts";
import { createChromeLauncher } from "../src/browser/chrome.ts";
import { sandboxProblem } from "../src/browser/sandbox-entry.ts";
import {
  CURRENT_FILE, DEFAULT_STORE, MAX_FILES, PLATFORMS, PRODUCT, productDir, readCurrent, readInstalled, RECORD_FILE, sha256File, verifyInstalled, versionDir,
  VERSION_PATTERN, type BrowserPlatform, type CurrentPointer, type InstallRecord,
} from "../src/browser/store.ts";
import { removeFolder } from "../src/cleanup.ts";
import { holdLock, isHeld } from "../src/execution/liveness.ts";
import { baseEnv, ProcessSupervisor, systemTool, type ProcessSpec } from "../src/execution/process.ts";
import { hostRights, type HostRights } from "../src/host/elevation.ts";
import { unzip } from "./unzip.ts";

/** Bounds on what is accepted, far above what a browser takes; they are no statement of its size. */
const MAX_ARCHIVE_BYTES = 1024 ** 3;
const UNZIP_LIMITS = { maxEntries: MAX_FILES, maxEntryBytes: 1024 ** 3, maxTotalBytes: 2 * 1024 ** 3 };
const IDLE_MS = 60_000;
const DOWNLOAD_MS = 60 * 60_000;
const TERMS = "https://www.google.com/chrome/terms/";
export { sandboxCanRead, SANDBOX_SID };
const SANDBOX_ENTRY = `read and execute for Chrome's capability "${SANDBOX_CAPABILITY}" (${SANDBOX_SID})`;

export type Download = (url: string, to: string, maxBytes: number) => Promise<void>;
export interface Signature { status: string; signer: string | null }
export type Inspect = (file: string, home: string) => Promise<Signature | null>;

export interface InstallRequest {
  store: string;
  version: string;
  platform: BrowserPlatform;
  /** The owner's approval: the version itself, typed again. */
  approve?: string;
  /** The checksums agreed beforehand; at least one. */
  pin: { sha256?: string; md5?: string };
  size?: number;
  /** Instead of Google's address; a server of this computer for tests. */
  url?: string;
  /** A file the owner supplies, instead of a download. */
  archive?: string;
  activate?: boolean;
  download?: Download;
  inspect?: Inspect;
}

export function officialUrl(version: string, platform: BrowserPlatform): string {
  return `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-${platform}.zip`;
}

function allowedUrl(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.protocol === "https:") return parsed.origin === "https://storage.googleapis.com" && parsed.pathname.startsWith("/chrome-for-testing-public/");
  return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]");
}

/** One GET: the certificate is checked whatever the environment says, a redirect is not followed, and the size is bounded. */
export const httpDownload: Download = async (url, to, maxBytes) => {
  const parsed = new URL(url);
  const response = await new Promise<IncomingMessage>((answered, failed) => {
    const options = { agent: false as const, signal: AbortSignal.timeout(DOWNLOAD_MS) };
    const sent = parsed.protocol === "https:"
      ? httpsRequest(parsed, { ...options, rejectUnauthorized: true }, answered)
      : httpRequest(parsed, options, answered);
    sent.setTimeout(IDLE_MS, () => sent.destroy(new Error(`nothing arrived for ${IDLE_MS} ms`)));
    sent.on("error", failed);
    sent.end();
  });
  const tooLarge = (): Error => new Error(`the archive is larger than ${maxBytes} bytes`);
  const refuse = (why: Error): never => { response.destroy(); throw why; };
  if (response.statusCode !== 200) refuse(new Error(`the server answered ${response.statusCode} for ${url}; nothing else is tried and a redirect is not followed`));
  if (Number(response.headers["content-length"]) > maxBytes) refuse(tooLarge());
  let received = 0;
  const bounded = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      done(received > maxBytes ? tooLarge() : null, chunk);
    },
  });
  await pipeline(response, bounded, createWriteStream(to, { flags: "wx" }));
  if (!response.complete) throw new Error("the download was cut off");
};

const SIGNATURE_QUESTION = "$ErrorActionPreference = 'Stop'; $s = Get-AuthenticodeSignature -LiteralPath $env:NEXUS_SIGNED_FILE; "
  + "$who = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }; ConvertTo-Json -Compress @{ status = [string]$s.Status; signer = $who }";

/**
 * What Windows says about a file's Authenticode signature. The file is read, never run; its name reaches PowerShell as an
 * environment variable, not as part of a command. "NotChecked" when there is no answer.
 */
export async function authenticode(file: string, home: string = dirname(file)): Promise<Signature> {
  const unknown = { status: "NotChecked", signer: null };
  if (process.platform !== "win32") return unknown;
  const handle = new ProcessSupervisor().start({
    executable: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command", SIGNATURE_QUESTION],
    cwd: home, env: { ...baseEnv(home), NEXUS_SIGNED_FILE: file },
    owner: { projectId: "nexus-tools", assignmentId: "browser", runId: "signature", role: "implementer" }, kind: "tool", timeoutMs: 60_000,
  });
  const done = await handle.done;
  if (done.outcome !== "exited" || done.exitCode !== 0) return unknown;
  try {
    const said = JSON.parse(done.stdout.trim()) as Partial<Signature>;
    return typeof said.status === "string" ? { status: said.status, signer: typeof said.signer === "string" ? said.signer : null } : unknown;
  } catch { return unknown; }
}

async function sandboxRead(folder: string, give: boolean): Promise<void> {
  await icacls(folder, ...(give ? ["/grant", `*${SANDBOX_SID}:(OI)(CI)(RX)`] : ["/remove", `*${SANDBOX_SID}`]));
  if ((await sandboxCanRead(folder)) !== give) throw new Error(`the permissions of ${folder} are not as they were set`);
}

function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  renameSync(temporary, path);
}

interface Pins { schema: "nexus.browser-pins/1"; pins: Record<string, string> }
const pinsFile = (store: string): string => join(productDir(store), "pins.json");

/** The SHA-256 of each version's archive as first installed. A file that cannot be read stops everything that relies on it. */
function readPins(store: string): Pins {
  if (!existsSync(pinsFile(store))) return { schema: "nexus.browser-pins/1", pins: {} };
  const read = JSON.parse(readFileSync(pinsFile(store), "utf8")) as Partial<Pins>;
  if (read.schema !== "nexus.browser-pins/1" || typeof read.pins !== "object" || read.pins === null) throw new Error(`${pinsFile(store)} is not the list of checksums NEXUS wrote`);
  return read as Pins;
}

/** One change to the folder at a time. */
async function locked<T>(store: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(productDir(store), { recursive: true });
  const path = join(store, "install.lock");
  const busy = (): Error => new Error(`another installation, update or removal is working in ${store}`);
  if (isHeld(path)) throw busy();
  let lock: { release(): void };
  try { lock = holdLock(path); }
  catch { throw busy(); }
  try { return await run(); }
  finally { lock.release(); }
}

const md5File = async (path: string): Promise<string> => {
  const hash = createHash("md5");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
};

function checkVersion(version: string): void {
  if (!VERSION_PATTERN.test(version)) throw new Error(`${JSON.stringify(version)} is not a version (four numbers, as in 1.2.3.4)`);
}

/** Every refusal that needs no look at the folder or the network, before either is touched. */
function checkRequest(request: InstallRequest, url: string): void {
  checkVersion(request.version);
  if (!PLATFORMS.includes(request.platform)) throw new Error(`the platform is one of ${PLATFORMS.join(", ")}, not ${JSON.stringify(request.platform)}`);
  if (request.approve !== request.version) throw new Error(`installing version ${request.version} needs the owner's approval of exactly that version`);
  const { sha256, md5 } = request.pin;
  if (sha256 === undefined && md5 === undefined) throw new Error("installing needs a checksum agreed beforehand: SHA-256, or the MD5 the storage server reports");
  if (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) throw new Error("the SHA-256 checksum is 64 hexadecimal digits");
  if (md5 !== undefined && !/^[0-9a-f]{32}$/.test(md5)) throw new Error("the MD5 checksum is 32 hexadecimal digits");
  if (request.archive === undefined && !allowedUrl(url)) throw new Error(`a browser archive is downloaded only from https://storage.googleapis.com/chrome-for-testing-public/ (or, in tests, from a server of this computer), not from ${url}`);
  if (request.archive !== undefined) {
    const stat = statSync(request.archive);
    if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) throw new Error(`${request.archive} is not a file of a sensible size`);
  }
}

export async function installBrowser(request: InstallRequest): Promise<InstallRecord> {
  const { store, version, platform, pin } = request;
  const url = request.url ?? officialUrl(version, platform);
  checkRequest(request, url);
  const download = request.download ?? httpDownload;
  const inspect: Inspect = request.inspect ?? (process.platform === "win32" ? authenticode : async () => null);

  return locked(store, async () => {
    const product = productDir(store);
    for (const name of readdirSync(product)) if (name.startsWith(".staging-")) removeFolder(join(product, name)); // left by an interruption
    const target = versionDir(store, version);
    if (existsSync(target)) throw new Error(`version ${version} is already installed (${target}); remove it first`);
    const pins = readPins(store);
    const key = `${platform}/${version}`;
    const first = pins.pins[key];
    const changed = (now: string): Error => new Error(`this is not the content that was installed as version ${version} the first time (SHA-256 ${first} then, ${now} now)`);
    if (first !== undefined && pin.sha256 !== undefined && pin.sha256 !== first) throw changed(pin.sha256);

    const staging = mkdtempSync(join(product, ".staging-"));
    try {
      const archive = join(staging, "archive.zip");
      // What is checked is the copy that is unpacked, so nothing can change it in between.
      if (request.archive !== undefined) copyFileSync(request.archive, archive);
      else await download(url, archive, MAX_ARCHIVE_BYTES);
      const size = statSync(archive).size;
      if (request.size !== undefined && size !== request.size) throw new Error(`the archive's size is ${size} bytes, not the ${request.size} agreed`);
      const sha256 = await sha256File(archive);
      const md5 = await md5File(archive);
      if (pin.sha256 !== undefined && sha256 !== pin.sha256) throw new Error(`the archive's SHA-256 is ${sha256}, not the one agreed`);
      if (pin.md5 !== undefined && md5 !== pin.md5) throw new Error(`the archive's MD5 is ${md5}, not the one agreed`);
      if (first !== undefined && sha256 !== first) throw changed(sha256);

      const unpacked = join(staging, "version");
      mkdirSync(unpacked);
      const files = await unzip(archive, unpacked, UNZIP_LIMITS);
      const executable = `chrome-${platform}/chrome${platform === "win64" ? ".exe" : ""}`;
      if (!files.includes(executable)) throw new Error(`the archive has no ${executable}`);
      const home = join(staging, "home");
      mkdirSync(home);
      const publisher = await inspect(join(unpacked, ...executable.split("/")), home);
      if (publisher?.status === "HashMismatch") throw new Error("the program's signature does not fit it: the file has been altered");

      const record: InstallRecord = {
        schema: "nexus.browser-install/1", product: PRODUCT, version, platform, executable,
        source: request.archive !== undefined ? resolve(request.archive) : url,
        archive: { size, sha256, md5, pinned: pin.sha256 !== undefined ? "sha256" : "md5" },
        publisher, installedAt: new Date().toISOString(), files: [],
      };
      for (const path of files) {
        const file = join(unpacked, ...path.split("/"));
        record.files.push({ path, size: statSync(file).size, sha256: await sha256File(file) });
      }
      // Before it is moved into place, so that a version is never there without it.
      if (process.platform === "win32" && platform === "win64") { await sandboxRead(unpacked, true); record.sandboxRead = SANDBOX_SID; }
      writeFileSync(join(unpacked, RECORD_FILE), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
      writeJson(pinsFile(store), { ...pins, pins: { ...pins.pins, [key]: sha256 } });
      renameSync(unpacked, target);
      if (request.activate) choose(store, version);
      return record;
    } finally { removeFolder(staging); }
  });
}

/** Makes `version` the one in use and remembers the one before it. */
function choose(store: string, version: string): void {
  let pointer: CurrentPointer | null = null;
  try { pointer = readCurrent(store); } catch { /* a broken pointer is replaced */ }
  if (pointer?.current === version) return;
  writeJson(join(productDir(store), CURRENT_FILE), { schema: "nexus.browser-current/1", current: version, previous: pointer?.current ?? null, changedAt: new Date().toISOString() } satisfies CurrentPointer);
}

/** Uses an installed version, after reading every file of it. */
export async function useBrowser(store: string, version: string): Promise<void> {
  readInstalled(store, version);
  await locked(store, async () => {
    const problem = await verifyInstalled(readInstalled(store, version), { full: true });
    if (problem !== null) throw new Error(`version ${version} is not as it was installed: ${problem}`);
    choose(store, version);
  });
}

/** Goes back to the version used before this one, if it is still whole. */
export async function rollbackBrowser(store: string): Promise<string> {
  const previous = existsSync(productDir(store)) ? readCurrent(store)?.previous : null;
  if (!previous) throw new Error("there is no previous version to go back to");
  await useBrowser(store, previous);
  return previous;
}

export async function removeBrowser(store: string, version: string, approve: string | undefined): Promise<void> {
  checkVersion(version);
  if (approve !== version) throw new Error(`removing version ${version} needs the owner's approval of exactly that version`);
  if (!existsSync(versionDir(store, version))) throw new Error(`version ${version} is not installed`);
  await locked(store, async () => {
    const pointer = readCurrent(store);
    if (pointer?.current === version) throw new Error(`version ${version} is in use; choose another with "use" first`);
    // Moved aside first: it is then either all there or gone, and what cannot be deleted yet is cleared by the next installation.
    const doomed = join(productDir(store), `.staging-removed-${randomBytes(6).toString("hex")}`);
    renameSync(versionDir(store, version), doomed);
    if (pointer?.previous === version) writeJson(join(productDir(store), CURRENT_FILE), { ...pointer, previous: null });
    removeFolder(doomed);
  });
}

/** Gives or takes back the entry of an installed version. */
export async function setSandboxRead(store: string, version: string, give: boolean, approve: string | undefined): Promise<void> {
  checkVersion(version);
  if (approve !== version) throw new Error(`changing the permissions of version ${version} needs the owner's approval of exactly that version`);
  if (process.platform !== "win32") throw new Error("only Windows has these permissions");
  const { dir } = readInstalled(store, version);
  await locked(store, () => sandboxRead(dir, give));
}

export interface Listed { version: string; platform: BrowserPlatform | null; current: boolean; previous: boolean; problem: string | null }

export async function listBrowsers(store: string): Promise<Listed[]> {
  const product = productDir(store);
  if (!existsSync(product)) return [];
  let pointer: CurrentPointer | null = null;
  try { pointer = readCurrent(store); } catch { /* nothing is marked as in use; readiness says why */ }
  const byNumbers = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });
  return readdirSync(product, { withFileTypes: true }).filter((e) => e.isDirectory() && VERSION_PATTERN.test(e.name)).map((e) => e.name).sort(byNumbers).map((version) => {
    const marks = { version, current: pointer?.current === version, previous: pointer?.previous === version };
    try { return { ...marks, platform: readInstalled(store, version).record.platform, problem: null }; }
    catch (e) { return { ...marks, platform: null, problem: (e as Error).message }; }
  });
}

/** Chrome's name for the app container of its network sandbox: after the path it is started from. */
export const profileName = (executable: string): string => `cr.sb.net${createHash("sha1").update(executable, "utf8").digest("hex").toUpperCase()}`;

/** The variables Windows gives every user's programs, and no other: nothing a shell or a tool has added is passed on. */
const ORDINARY = [
  "SystemRoot", "windir", "SystemDrive", "ALLUSERSPROFILE", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "CommonProgramFiles", "PUBLIC",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "USERNAME", "USERDOMAIN", "COMPUTERNAME",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
] as const;

function ordinaryEnv(env: Record<string, string | undefined>): Record<string, string> {
  const missing = ["SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`this window does not have the user's own ${missing.join(", ")}, so the browser is not started`);
  const kept = Object.fromEntries(ORDINARY.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]!]])));
  return { ...kept, PATH: join(env.SystemRoot!, "System32") };
}

export interface SandboxHost {
  /** Starts the browser once, on a blank page, and ends it. Fails unless it reports itself sandboxed. env null: NEXUS's. */
  start(executable: string, version: string, env: Record<string, string> | null): Promise<void>;
  profileExists(name: string, env: Record<string, string>): boolean;
  /** Windows' DeleteAppContainerProfile; 0 when it succeeded. */
  removeProfile(name: string, env: Record<string, string>): Promise<number>;
}

const DELETE_PROFILE = "$ErrorActionPreference = 'Stop'; "
  + "$api = Add-Type -PassThru -Name Profile -Namespace Nexus -MemberDefinition '[DllImport(\"userenv.dll\", CharSet = CharSet.Unicode)] public static extern int DeleteAppContainerProfile(string name);'; "
  + "exit $api::DeleteAppContainerProfile($env:NEXUS_PROFILE_NAME)";

/** `host` is for tests: what stands in for the browser. */
export function sandboxHost(host?: (spec: ProcessSpec) => ProcessSpec): SandboxHost {
  return {
    async start(executable, version, env) {
      const folder = mkdtempSync(join(tmpdir(), "nexus-qualify-"));
      const supervisor = new ProcessSupervisor();
      try {
        // NEXUS's own launch, with its switches, its closed gate and its check; only the environment can differ.
        const launch = createChromeLauncher({
          supervisor, executable,
          host: (spec) => { const planned = env === null ? spec : { ...spec, env }; return host ? host(planned) : planned; },
        });
        const session = await launch({
          owner: { projectId: "nexus-tools", assignmentId: "browser", runId: "qualify", role: "implementer" },
          executionRoot: folder, profileDir: join(folder, "profile"), evidenceDir: join(folder, "evidence"), headless: true, allowedOrigins: () => [],
        });
        try {
          if (!session.version.endsWith(`/${version}`)) throw new Error(`the browser reports ${session.version}, but it was installed as ${version}`);
        } finally { await session.close(); }
      } finally {
        await supervisor.terminateAll("the start is over");
        removeFolder(folder);
      }
    },
    profileExists: (name, env) => existsSync(join(env.LOCALAPPDATA!, "Packages", name)),
    async removeProfile(name, env) {
      const handle = new ProcessSupervisor().start({
        executable: join(env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        args: ["-NoProfile", "-NonInteractive", "-Command", DELETE_PROFILE], cwd: env.TEMP ?? env.SystemRoot!, env: { ...env, NEXUS_PROFILE_NAME: name },
        owner: { projectId: "nexus-tools", assignmentId: "browser", runId: "unqualify", role: "implementer" }, kind: "tool", timeoutMs: 60_000,
      });
      const done = await handle.done;
      return done.outcome === "exited" ? done.exitCode ?? -1 : -1;
    },
  };
}

interface Owner { say(line: string): void; sandbox: SandboxHost; env: Record<string, string | undefined>; rights: () => Promise<HostRights> }

async function qualify(store: string, version: string, approve: string | undefined, { say, sandbox, env, rights }: Owner): Promise<number> {
  if (process.platform !== "win32") throw new Error("only Windows needs this");
  const { executable } = readInstalled(store, version);
  const name = profileName(executable);
  if (approve !== version) {
    say(`This starts ${executable} once, headless, on a blank page, with your own user folders, so that Chrome can make the Windows profile its network sandbox needs.`);
    say(`What changes for your Windows user, and nothing for other users or the machine: an app container profile ${name} (the folder %LOCALAPPDATA%\\Packages\\${name} and Windows' entry for it under HKCU). The browser may also write HKCU\\Software\\Google\\Chrome for Testing, and temporary files.`);
    say("It is not given any project, website, account or personal Chrome profile, and it cannot reach the network through NEXUS's closed gate. It is not started with its sandbox weakened.");
    say(`To take the profile away again: node tools/browser.ts unqualify --version ${version} --approve ${version}. Do that before removing the version.`);
    say(`Nothing has been started or changed. To go ahead, run this again, without administrator rights, with: --approve ${version}`);
    return 2;
  }
  const own = await rights();
  if (own.state !== "not-elevated") {
    throw new Error(`this is done without administrator rights, and this window ${own.state === "elevated" ? "has them" : "could not be shown to be without them"}. Run it as: node tools/launch.ts --rights standard -- tools/browser.ts qualify --version ${version} --approve ${version}`);
  }
  const ordinary = ordinaryEnv(env);
  return locked(store, async () => {
    const installed = readInstalled(store, version);
    const problem = await verifyInstalled(installed, { full: true }) ?? await sandboxProblem(installed.dir, version);
    if (problem !== null) throw new Error(`version ${version} is not started: ${problem}`);
    const check = async (): Promise<string | null> => {
      try { await sandbox.start(installed.executable, version, null); return null; } catch (e) { return (e as Error).message; }
    };
    const before = await check();
    if (before === null) {
      say(`Version ${version} reports itself sandboxed when NEXUS starts it. Nothing was changed.`);
      return 0;
    }
    if (!before.includes("the browser is not used")) throw new Error(`the browser could not be checked, so it is not started any other way: ${before}`);
    say(`Before: ${before}`);
    try { await sandbox.start(installed.executable, version, ordinary); }
    catch (e) { say(`The start with your own user folders ended with: ${(e as Error).message}`); }
    const after = await check();
    const held = sandbox.profileExists(name, ordinary) ? "Windows now holds" : "Windows does not hold";
    if (after === null) {
      say(`Qualified: version ${version} reports itself sandboxed when NEXUS starts it. ${held} the profile ${name}. NEXUS checks this again at every start.`);
      return 0;
    }
    say(`Not qualified: browser checks stay refused. ${after}`);
    say(`${held} the profile ${name}; to remove it: node tools/browser.ts unqualify --version ${version} --approve ${version}`);
    return 1;
  });
}

async function unqualify(store: string, version: string, approve: string | undefined, { say, sandbox, env }: Owner): Promise<number> {
  if (process.platform !== "win32") throw new Error("only Windows has these profiles");
  const name = profileName(readInstalled(store, version).executable);
  if (approve !== version) {
    say(`This removes the Windows app container profile ${name} of your user, which belongs to version ${version} at this path. Browser checks with it are then refused until it is qualified again. Close NEXUS first. Nothing has been removed. To go ahead, run this again with: --approve ${version}`);
    return 2;
  }
  const code = await locked(store, () => sandbox.removeProfile(name, ordinaryEnv(env)));
  if (code !== 0) throw new Error(`Windows did not remove the profile ${name} (result ${code})`);
  say(`The profile ${name} has been removed.`);
  return 0;
}

const USAGE = `node tools/browser.ts status
node tools/browser.ts install --version V (--sha256 H | --md5 H) [--size N] [--platform win64|linux64] [--archive FILE] [--use] --approve V
node tools/browser.ts use --version V
node tools/browser.ts rollback
node tools/browser.ts verify [--version V]
node tools/browser.ts remove --version V --approve V
node tools/browser.ts grant | revoke --version V --approve V
node tools/browser.ts qualify | unqualify --version V --approve V`;

const COMMANDS: Record<string, readonly string[]> = {
  status: [], rollback: [], verify: ["version"], use: ["version"], remove: ["version", "approve"], grant: ["version", "approve"], revoke: ["version", "approve"],
  qualify: ["version", "approve"], unqualify: ["version", "approve"],
  install: ["version", "platform", "sha256", "md5", "size", "approve", "archive", "use"],
};

export interface CliContext {
  store: string; say(line: string): void; download?: Download; inspect?: Inspect;
  /** What stands for Windows and the owner's window; tests give their own. */
  sandbox?: SandboxHost; env?: Record<string, string | undefined>; rights?: () => Promise<HostRights>;
}

/** 0: done. 1: refused or failed. 2: nothing was done because the owner's approval is missing. */
export async function runCli(args: string[], { store, say, download, inspect, sandbox = sandboxHost(), env = process.env, rights = hostRights }: CliContext): Promise<number> {
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true, strict: true,
      options: { version: { type: "string" }, platform: { type: "string" }, sha256: { type: "string" }, md5: { type: "string" }, size: { type: "string" }, approve: { type: "string" }, archive: { type: "string" }, use: { type: "boolean" } },
    });
    const [command = "", ...rest] = positionals;
    const allowed = Object.hasOwn(COMMANDS, command) ? COMMANDS[command]! : null;
    const odd = allowed === null ? [command] : [...rest, ...Object.keys(values).filter((name) => !allowed.includes(name))];
    if (odd.length > 0) throw new Error(`not understood: ${odd.join(" ") || "(no command)"}\n${USAGE}`);
    const version = (): string => {
      if (values.version === undefined) throw new Error(`${command} needs --version\n${USAGE}`);
      checkVersion(values.version);
      return values.version;
    };

    if (command === "status") {
      const found = await listBrowsers(store);
      say(found.length === 0 ? `Nothing is installed in ${store}.` : `In ${store}:`);
      const access = async (b: Listed): Promise<string> => (process.platform !== "win32" || b.problem !== null ? ""
        : (await sandboxCanRead(versionDir(store, b.version))) ? ", Chrome's sandbox can read it (a precondition; whether it stands is checked when the browser is started)" : ", Chrome's sandbox cannot read it (its network service then runs without a sandbox)");
      for (const b of found) say(`  ${b.version}${b.platform === null ? "" : ` (${b.platform})`}${b.current ? ", in use" : ""}${b.previous ? ", used before" : ""}${b.problem === null ? "" : `, unusable: ${b.problem}`}${await access(b)}`);
      const ready = await browserReadiness({ store });
      say(ready.available ? `NEXUS would start: ${ready.detail} (integrity: ${ready.integrity}; publisher: ${ready.publisher})` : `NEXUS has no browser to start: ${ready.detail}`);
      return 0;
    }
    if (command === "verify") {
      const chosen = values.version === undefined ? readCurrent(store)?.current : version();
      if (chosen === undefined) throw new Error("no version is in use; name one with --version");
      const problem = await verifyInstalled(readInstalled(store, chosen), { full: true });
      say(problem === null ? `Version ${chosen}: every file is as it was installed.` : `Version ${chosen} is not as it was installed: ${problem}`);
      return problem === null ? 0 : 1;
    }
    if (command === "use") {
      await useBrowser(store, version());
      say(`NEXUS now uses version ${values.version}.`);
      return 0;
    }
    if (command === "rollback") {
      say(`NEXUS uses version ${await rollbackBrowser(store)} again.`);
      return 0;
    }
    if (command === "qualify" || command === "unqualify") {
      return await (command === "qualify" ? qualify : unqualify)(store, version(), values.approve, { say, sandbox, env, rights });
    }
    if (command === "grant" || command === "revoke") {
      const chosen = version();
      const change = command === "grant" ? `adds ${SANDBOX_ENTRY} to` : `removes the entry ${SANDBOX_ENTRY} from`;
      if (values.approve !== chosen) {
        say(`This ${change} ${versionDir(store, chosen)} and what is in it. Nothing has been changed. To go ahead, run this again with: --approve ${chosen}`);
        return 2;
      }
      await setSandboxRead(store, chosen, command === "grant", values.approve);
      say(command === "grant" ? `Chrome's sandbox can now read version ${chosen}.` : `Chrome's sandbox can no longer read version ${chosen}: its network service would run without a sandbox.`);
      return 0;
    }
    if (command === "remove") {
      const chosen = version();
      if (values.approve !== chosen) {
        say(`Removing version ${chosen} deletes ${versionDir(store, chosen)}. A sandbox profile made for it stays: remove that first with "unqualify". Nothing has been removed. To go ahead, run this again with: --approve ${chosen}`);
        return 2;
      }
      await removeBrowser(store, chosen, values.approve);
      say(`Version ${chosen} has been removed.`);
      return 0;
    }

    const chosen = version();
    const platform = (values.platform ?? (process.platform === "win32" ? "win64" : process.platform === "linux" ? "linux64" : "")) as BrowserPlatform;
    if (!PLATFORMS.includes(platform)) throw new Error(`name the platform with --platform (${PLATFORMS.join(" or ")})`);
    if (values.approve !== chosen) {
      say(`This would install Chrome for Testing ${chosen} (${platform}) into ${versionDir(store, chosen)}.`);
      say(values.archive === undefined ? `It would be downloaded from ${officialUrl(chosen, platform)}` : `It would be unpacked from ${resolve(values.archive)}`);
      say("Nothing has been downloaded or written.");
      if (platform === "win64") say(`On Windows one permission entry is added to that version's folder and nowhere else: ${SANDBOX_ENTRY}. Without it Chrome cannot start its network service in its sandbox and runs it without one. It goes when the version is removed.`);
      say("The files are not signed by their publisher, and Google's download list carries no checksum or signature. A checksum is agreed beforehand with --sha256, or with --md5 as the storage server reports it, which shows damage and not who made the file. The SHA-256 of what is installed is kept, and a later installation of this version must match it.");
      say(`No terms of its own were found for Chrome for Testing. Google's Chrome terms, ${TERMS}, are for the executable code of Chrome: read them before installing.`);
      say(`To go ahead, the owner runs this again with: --approve ${chosen}`);
      return 2;
    }
    const size = values.size === undefined ? undefined : Number(values.size);
    if (size !== undefined && !Number.isSafeInteger(size)) throw new Error("--size is a number of bytes");
    const record = await installBrowser({
      store, version: chosen, platform, approve: values.approve, size, archive: values.archive, activate: values.use === true, download, inspect,
      pin: { sha256: values.sha256?.toLowerCase(), md5: values.md5?.toLowerCase() },
    });
    say(`Installed Chrome for Testing ${record.version}: ${record.files.length} files, archive SHA-256 ${record.archive.sha256}.`);
    say(`Signature: ${record.publisher === null ? "not checked" : `${record.publisher.status}${record.publisher.signer === null ? "" : ` (${record.publisher.signer})`}`}. This is no verification of the publisher unless it says Valid and names Google.`);
    say(values.use === true ? "NEXUS now uses it." : `It is not yet in use: node tools/browser.ts use --version ${record.version}`);
    if (record.platform === "win64") say(`Browser checks on Windows also need its sandbox profile: node tools/browser.ts qualify --version ${record.version} (it says first what that changes).`);
    return 0;
  } catch (e) {
    say(`Not done: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2), { store: DEFAULT_STORE, say: (line) => console.log(line) });
