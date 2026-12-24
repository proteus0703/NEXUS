/**
 * The native job host (native/jobhost.cs): built on demand with the C# compiler that ships with Windows' .NET Framework,
 * into an ignored folder under var/ that no agent program can write, and rebuilt when its source changes. A program is
 * confined by starting the host with the program's own command line behind it; the host reports in a file of NEXUS's.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { baseEnv, type ProcessResult, type ProcessSpec, type ProcessSupervisor } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";
import { NexusError } from "../errors.ts";
import type { Measured } from "./backend.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const HELPER_SOURCE = join(REPO, "native", "jobhost.cs");
export const HELPER_DIR = join(REPO, "var", "jobhost");

/** NEXUS's own use of the helper and the compiler, charged to no project. */
const OWN: Owner = { projectId: "nexus-isolation", assignmentId: "none", runId: "none", role: "implementer" };

export interface JobSettings {
  memoryMb: number;
  /** Share of all processors, 1–100. */
  cpuPercent: number;
  processes: number;
  /** A backstop inside the helper; null: none. */
  durationMs: number | null;
  /**
   * `restricted-low`, for an agent program: no administrator rights, no privileges, low integrity, and Windows'
   * user-interface limits on its job. `inherited`: NEXUS's own token and no such limits, as for the browser.
   */
  token: "restricted-low" | "inherited";
  /** Folders labelled low so that the program can write them. Only with the restricted token. */
  writable: string[];
  /** Where the helper reports. The program must not be able to write it. */
  reportPath: string;
  appContainer?: string;
  /** The process whose death ends the tree; NEXUS itself unless a test says otherwise. */
  parentPid?: number;
  /** Passes the pipes this process holds on descriptors 3 and 4 on to the program. Otherwise it gets 0 to 2 only. */
  passPipes?: boolean;
  /** For a readiness trial only: the helper listens on a loopback port and says whether the program reached it. */
  trial?: boolean;
  /**
   * The helper's disk watch, in bytes: what the writable folders hold at the start, what they may hold, and what the job may
   * write in all. Detection while the program runs, not a quota.
   */
  disk?: DiskBounds;
  /** Options of a helper built with more than the job host, such as the sandbox helper. */
  helperArgs?: string[];
}

export interface DiskBounds {
  holds: number;
  ceiling: number;
  writes: number;
  /** A file in which the caller says how many bytes it has read from the program, to be taken off what was written. */
  received?: string;
}

export interface JobReport {
  pid: number | null;
  state: "starting" | "running" | "exited";
  integrity: "low" | "medium" | "high" | "system" | null;
  endedBy: "memory" | "processes" | "duration" | "disk" | "parent" | "helper" | null;
  /** When the disk watch ended it: the folders were found over the ceiling, or too much had been written in all. */
  diskStop?: "growth" | "volume";
  /** When the folders were over the ceiling at the end: the named data streams in them, and the largest of them by name. */
  streamsOver?: number;
  streams?: string[];
  /** Set when nothing was started. */
  error?: string;
  peakMemoryBytes: number;
  cpuMs: number;
  totalProcesses: number;
  /** Limits the job reported reaching, whether or not the program ended by it. */
  hits: Array<"memory" | "processes">;
  /** What the helper read back from the program and its job before the program ran. */
  checked?: string[];
  /** For `restricted-low`: the user-interface limits read back from the job; 0 where Windows would give it none. */
  uiLimits?: number;
  /** The sandbox identity the program ran under, when it ran in an AppContainer. */
  appContainer?: string;
  /** In a trial: whether anything connected to the helper's loopback port while the program ran. */
  loopbackReached?: boolean;
}

export type JobhostBuild = { ok: true; exe: string; hash: string } | { ok: false; reason: string };

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
export const defaultCompiler = (): string => join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

/** The built helper for the sources as they are now, building it if they were never built. `also`: compiled in with it. */
export async function buildJobhost(supervisor: ProcessSupervisor, opts: { dir?: string; source?: string; also?: string[]; compiler?: string } = {}): Promise<JobhostBuild> {
  const no = (reason: string): JobhostBuild => ({ ok: false, reason });
  if (process.platform !== "win32") return no("Job Objects exist only on Windows.");
  const compiler = opts.compiler ?? defaultCompiler();
  if (!existsSync(compiler)) return no("The .NET Framework C# compiler was not found on this computer.");
  let texts: string[];
  try { texts = [opts.source ?? HELPER_SOURCE, ...(opts.also ?? [])].map((path) => readFileSync(path, "utf8")); }
  catch { return no("The source of the job host is missing."); }
  const hash = sha256(texts.join("\0")).slice(0, 16);
  const folder = join(opts.dir ?? HELPER_DIR, hash);
  const exe = join(folder, "jobhost.exe");
  const sum = `${exe}.sha256`;
  const intact = (): boolean => {
    try { return readFileSync(sum, "utf8") === sha256(readFileSync(exe)); } catch { return false; }
  };
  if (intact()) return { ok: true, exe, hash };

  mkdirSync(folder, { recursive: true });
  const tag = randomBytes(4).toString("hex");
  const sources = texts.map((_, i) => join(folder, `jobhost-${tag}-${i}.cs`));
  const built = join(folder, `jobhost-${tag}.exe`);
  try {
    texts.forEach((text, i) => writeFileSync(sources[i]!, text)); // what is compiled is exactly what was hashed
    const r = await supervisor.start({
      executable: compiler, args: ["/nologo", "/optimize+", "/platform:x64", "/target:exe", `/out:${built}`, ...sources],
      cwd: folder, env: baseEnv(folder), owner: OWN, kind: "tool", timeoutMs: 120_000,
    }).done;
    if (r.outcome !== "exited" || r.exitCode !== 0) return no(`The job host could not be built: ${(r.stdout || r.stderr || r.reason || "").trim().slice(0, 400)}`);
    const digest = sha256(readFileSync(built));
    try { renameSync(built, exe); }
    catch { if (intact()) return { ok: true, exe, hash }; return no("The built job host could not be put in place."); }
    writeFileSync(sum, digest);
    return { ok: true, exe, hash };
  } finally {
    for (const file of [...sources, built]) rmSync(file, { force: true });
  }
}

/** The process that runs `inner` confined: the helper, with `inner`'s command line behind it. */
export function jobSpec(exe: string, inner: ProcessSpec, settings: JobSettings): ProcessSpec {
  const options = [
    "--report", settings.reportPath, "--parent", String(settings.parentPid ?? process.pid), "--cwd", inner.cwd,
    "--memory-mb", String(Math.floor(settings.memoryMb)), "--cpu-percent", String(Math.floor(settings.cpuPercent)),
    "--processes", String(Math.floor(settings.processes)), "--duration-ms", String(Math.floor(settings.durationMs ?? 0)),
    "--token", settings.token === "restricted-low" ? "low" : "inherited",
    ...settings.writable.flatMap((folder) => ["--writable", folder]),
    ...(settings.appContainer === undefined ? [] : ["--appcontainer", settings.appContainer]),
    ...(settings.passPipes ? ["--pass-handles"] : []),
    ...(settings.trial ? ["--trial"] : []),
    ...(settings.disk ? ["--disk-holds", String(Math.floor(settings.disk.holds)), "--disk-ceiling", String(Math.floor(settings.disk.ceiling)), "--disk-writes", String(Math.floor(settings.disk.writes))] : []),
    ...(settings.disk?.received === undefined ? [] : ["--disk-received", settings.disk.received]),
    ...(settings.helperArgs ?? []),
  ];
  let pid: number | undefined;
  return {
    ...inner,
    executable: exe,
    // The helper starts in its own folder: nothing the program can write is on its search path.
    cwd: dirname(exe),
    args: [...options, "--", inner.executable, ...inner.args],
    workerPid: () => (pid ??= readJobReport(settings.reportPath)?.pid ?? undefined),
  };
}

export interface Caps { memoryMb: number; cpuPercent: number; processes: number }

/** How long after NEXUS's own time limit the helper's backstop acts. */
export const BACKSTOP_MS = 10_000;

/**
 * The same program, run inside a job with these caps and with NEXUS's own token: nothing about its rights or folders
 * changes, so a program with a sandbox of its own (the browser NEXUS drives) keeps it. When the specification has pipes,
 * those on descriptors 3 and 4 are passed through to it. The whole tree ends when the program is ended, or NEXUS dies.
 * The report is not protected from the program, which has NEXUS's rights.
 */
export function cappedSpec(exe: string, inner: ProcessSpec, caps: Caps, reportPath: string): ProcessSpec {
  return jobSpec(exe, inner, {
    ...caps, durationMs: inner.timeoutMs === null ? null : inner.timeoutMs + BACKSTOP_MS,
    token: "inherited", writable: [], reportPath, passPipes: inner.pipes === true,
  });
}

export function readJobReport(path: string): JobReport | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Omit<JobReport, "error"> & { error: string | null };
    const { error, ...report } = raw;
    return error === null ? report : { ...report, error };
  } catch { return undefined; }
}

/** What NEXUS records of a confined program, from the helper's report of it. */
export function jobMeasure(reportPath: string, result: ProcessResult): Measured {
  const seen = readJobReport(reportPath);
  if (seen?.error !== undefined) return { notStarted: seen.error };
  if (!seen) return result.outcome === "exited" ? { notStarted: (result.stderr || "the job host did not report").slice(0, 500) } : {};
  const endedBy = seen.endedBy === "memory" || seen.endedBy === "processes" || seen.endedBy === "duration" || seen.endedBy === "disk" ? seen.endedBy : undefined;
  return {
    peakMemoryMb: Math.round(seen.peakMemoryBytes / 1048576), cpuMs: seen.cpuMs,
    ...(endedBy ? { endedBy } : {}), ...(seen.hits.length ? { limitHits: seen.hits } : {}),
    ...(seen.diskStop ? { diskStop: seen.diskStop } : {}),
    ...(seen.streamsOver ? { streamsOver: seen.streamsOver, streams: seen.streams ?? [] } : {}),
  };
}

/** Files with more than one name (hard links): how many such names there are, and the first of them. */
export interface SecondNames { count: number; names: string[] }

/** Takes the low labels off folders again. Files with more than one name are unlabelled too, and said; null when none. */
export async function removeLabels(supervisor: ProcessSupervisor, exe: string, folders: string[], owner: Owner): Promise<SecondNames | null> {
  const r = await supervisor.start({
    executable: exe, args: folders.flatMap((folder) => ["--unlabel", folder]), cwd: dirname(exe), env: baseEnv(dirname(exe)),
    owner, kind: "tool", timeoutMs: 60_000,
  }).done;
  if (r.outcome !== "exited" || r.exitCode !== 0) throw new NexusError("ISOLATION_UNAVAILABLE", `the labels could not be removed: ${(r.stderr || r.reason || "").trim().slice(0, 300)}`);
  const said = r.stdout.trim();
  return said ? JSON.parse(said) as SecondNames : null;
}

/** How NEXUS itself is running: with what the programs it starts would inherit if it gave them its own token. */
export async function probeHost(supervisor: ProcessSupervisor, exe: string, owner: Owner = OWN): Promise<{ elevated: boolean; integrity: string }> {
  const report = join(dirname(exe), `probe-${randomBytes(4).toString("hex")}.json`);
  try {
    await supervisor.start({ executable: exe, args: ["--probe", "--report", report], cwd: dirname(exe), env: baseEnv(dirname(exe)), owner, kind: "tool", timeoutMs: 30_000 }).done;
    return JSON.parse(readFileSync(report, "utf8")) as { elevated: boolean; integrity: string };
  } finally { rmSync(report, { force: true }); }
}
