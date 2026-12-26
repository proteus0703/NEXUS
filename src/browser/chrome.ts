/**
 * Launches a NEXUS-managed Chrome: through the process supervisor, on the debugging PIPE (never a port), with a new
 * profile inside the run, and with its own gate as its only way to the network (gate.ts, policy.ts). There is a limit to
 * how many run at once, and on request each runs in a job with memory, processor and process caps (isolation/jobhost.ts).
 */
import { rmSync } from "node:fs";
import { NexusError } from "../errors.ts";
import { baseEnv, type ProcessHandle, type ProcessSpec, type ProcessSupervisor } from "../execution/process.ts";
import type { BrowserLaunchOptions, BrowserSession, Owner } from "../execution/types.ts";
import { buildJobhost, cappedSpec, readJobReport, type Caps, type JobhostBuild, type JobReport } from "../isolation/jobhost.ts";
import type { Limits } from "../isolation/types.ts";
import { openGate, type Gate } from "./gate.ts";
import { Logs } from "./logs.ts";
import { networkFlags, weakensSandbox } from "./policy.ts";
import { runAll } from "../cleanup.ts";
import { checkPlaces, createProfile, removeProfile, type Places } from "./profile.ts";
import { sandboxProblem } from "./sandbox-entry.ts";
import { findChrome, selectBrowser, type BrowserSelection } from "./select.ts";
import { ChromeSession, type BrowserUsage } from "./session.ts";
import { verifyInstalled, type Installed } from "./store.ts";

export { findChrome, selectBrowser };

/** A backstop: the highest the owner can set. The setting itself (isolation/limits.ts) is applied by the execution session. */
export const DEFAULT_MAX_BROWSERS = 64;
/** A backstop on what one browser writes as evidence, screenshots above all. */
export const DEFAULT_MAX_EVIDENCE_BYTES = 256 * 1024 * 1024;
/** How much of what a browser wrote before it failed to start is repeated. */
const WROTE_QUOTED = 500;
/**
 * The least limit on processes a browser is given: it is many processes, one for each tab and several of its own, and a
 * lower limit of the owner's is meant for agents' programs.
 */
export const BROWSER_PROCESSES = 64;

/** The caps a run's browser runs under, from the limits of its assignment. */
export const browserCaps = (limits: Limits): Caps =>
  ({ memoryMb: limits.memoryMb, cpuPercent: limits.cpuPercent, processes: Math.max(limits.processes, BROWSER_PROCESSES) });

export interface ChromeLauncherOptions {
  supervisor: ProcessSupervisor;
  /** Used exactly as given, with nothing to fall back on. */
  executable?: string;
  /** The configured managed browser; used when it is there (select.ts). Defaults to the NEXUS_BROWSER_PATH setting. */
  managed?: string;
  /** NEXUS's own browser folder (store.ts), used when no browser is configured. Defaults to var/browsers. */
  store?: string;
  /** Whether Chrome's sandbox can read a version's folder (sandbox-entry.ts); a browser it cannot is not started. */
  sandboxEntry?: (folder: string) => Promise<boolean>;
  /** Default time limit of navigation and waiting. */
  timeoutMs?: number;
  /** Browsers at once, over all projects and runs of this launcher. */
  maxBrowsers?: number;
  /**
   * The memory, processor and process caps of a run's browser. With it the browser is started in a job by the job host, with
   * NEXUS's own token so that the browser's own sandbox is as it was, and is not started when that cannot be done. Without
   * it there is no such cap.
   */
  caps?: (owner: Owner) => Caps;
  /** Where the job host comes from. By default buildJobhost(), which builds it once. */
  jobhost?: () => Promise<JobhostBuild>;
  /**
   * What starts the browser in NEXUS's place, such as a sandbox helper or a test's stand-in: given the process about to
   * be started, returns the one to start. It may put arguments of its own in front; the browser's own switches stay at the end, and
   * the pipe, owner, kind and abort signal stay. When it fails, nothing is started.
   */
  host?: (spec: ProcessSpec) => ProcessSpec;
  /** All the evidence one browser may write. */
  maxEvidenceBytes?: number;
  /** Told what a browser used, once it is over and cleared away. Not told of a launch that failed: that is its error. */
  ended?: (usage: BrowserUsage) => void;
}

export interface ChromeLaunchOptions extends BrowserLaunchOptions {
  /** The fingerprint of the candidate being looked at, asked for when a screenshot is taken; recorded with it. */
  candidate?: () => string | Promise<string>;
}

export function launchArgs(profile: string, headless: boolean, gatePort: number): string[] {
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    ...(headless ? ["--headless=new"] : []),
    "--no-first-run", "--no-default-browser-check", "--no-service-autorun", "--disable-search-engine-choice-screen",
    "--disable-sync", "--disable-extensions", "--disable-component-extensions-with-background-pages", "--disable-component-update",
    "--disable-background-networking", "--disable-default-apps", "--disable-domain-reliability", "--disable-client-side-phishing-detection",
    "--disable-breakpad", "--metrics-recording-only", "--password-store=basic", "--use-mock-keychain",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    "--window-size=1280,800",
    ...networkFlags(gatePort),
    "about:blank",
  ];
}

/** The host's answer, refused when it is no longer the browser NEXUS meant to start. */
function hosted(planned: ProcessSpec, host: (spec: ProcessSpec) => ProcessSpec): ProcessSpec {
  const spec = host({ ...planned, args: [...planned.args] });
  const tail = spec.args.slice(-planned.args.length);
  const changed = spec.pipes !== true ? "pipe"
    : spec.kind !== planned.kind ? "kind"
    : spec.signal !== planned.signal ? "abort signal"
    : (["projectId", "assignmentId", "runId", "role"] as const).some((k) => spec.owner[k] !== planned.owner[k]) ? "owner"
    : tail.length !== planned.args.length || tail.some((a, i) => a !== planned.args[i]) ? "browser switches"
    : null;
  if (changed !== null) throw new NexusError("BROWSER_FAILED", `the browser's host changed its ${changed}`);
  return spec;
}

/** The caps a browser's job says were reached, in words; null when it says none. */
function reached(job: JobReport | undefined, caps: Caps | undefined): string | null {
  if (!job?.hits.length || !caps) return null;
  return job.hits.map((hit) => (hit === "memory" ? `its memory cap (${caps.memoryMb} MB)` : `its process cap (${caps.processes})`)).join(" and ");
}

const removeReport = (path: string): void => {
  for (const file of [path, `${path}.tmp`]) rmSync(file, { force: true });
};

export function createChromeLauncher(launcher: ChromeLauncherOptions): (opts: ChromeLaunchOptions) => Promise<BrowserSession> {
  const limit = launcher.maxBrowsers ?? DEFAULT_MAX_BROWSERS;
  if (!Number.isInteger(limit) || limit < 1) throw new NexusError("INVALID_INPUT", `the browser limit must be a whole number of at least 1, not ${JSON.stringify(limit)}`);
  let running = 0;
  /** Versions whose every file this launcher has read once. */
  const readThrough = new Set<string>();

  /** A version from NEXUS's folder is started only as it was installed: read whole the first time, its program every time. */
  async function checkFiles(installed: Installed): Promise<void> {
    const key = `${installed.dir}|${installed.record.installedAt}|${installed.record.archive.sha256}`;
    let problem: string | null;
    try { problem = await verifyInstalled(installed, { full: !readThrough.has(key) }); }
    catch (e) { problem = (e as Error).message; }
    if (problem !== null) throw new NexusError("BROWSER_FAILED", `Chrome for Testing ${installed.version} in NEXUS's browser folder is not as it was installed: ${problem}`);
    readThrough.add(key);
  }

  return async (opts) => {
    const cancelled = (): NexusError => new NexusError("EXECUTION_CANCELLED", "the run was cancelled");
    if (opts.signal?.aborted) throw cancelled();
    const selected: BrowserSelection | { kind: "explicit"; path: string } = launcher.executable === undefined
      ? selectBrowser(launcher.managed, undefined, undefined, undefined, launcher.store) : { kind: "explicit", path: launcher.executable };
    const executable = selected.path;
    const installed = "installed" in selected ? selected.installed : undefined;
    if (executable === null) throw new NexusError("BROWSER_FAILED", "detail" in selected ? selected.detail : "no browser is set up for NEXUS");
    // Taken before anything is waited for, so that launches asked for together are counted too.
    if (running >= limit) throw new NexusError("LIMIT_REACHED", `the limit of ${limit} browsers at once is reached`);
    running++;
    let counted = true;
    const uncount = (): void => {
      if (counted) { counted = false; running--; }
    };

    let places: Places;
    let lock: { release(): void };
    try {
      if (installed) {
        await checkFiles(installed);
        const missing = await sandboxProblem(installed.dir, installed.version, launcher.sandboxEntry);
        if (missing !== null) throw new NexusError("BROWSER_FAILED", missing);
      }
      if (opts.signal?.aborted) throw cancelled();
      places = checkPlaces(opts.executionRoot, opts.profileDir, opts.evidenceDir, opts.profileRoot);
      lock = createProfile(places);
    } catch (e) {
      uncount();
      throw e instanceof NexusError ? e : new NexusError("BROWSER_FAILED", `the browser profile could not be prepared: ${(e as Error).message}`);
    }

    const logs = new Logs();
    let gate: Gate | undefined;
    let handle: ProcessHandle | undefined;
    /** Of a browser in a job: what caps it, and where the job host reports, beside the profile and not in it. */
    let caps: Caps | undefined;
    let report: string | undefined;
    /** What goes away once the browser process is gone. */
    const release = (): Promise<void> => runAll(() => gate?.close(), () => lock.release(), () => { if (report !== undefined) removeReport(report); });
    try {
      const { confirmOrigin } = opts;
      gate = await openGate(opts.allowedOrigins, (method, url) => {
        // Chrome looks up its accounts at start, whatever it is told. It is refused; it is not the application's doing.
        const own = method === "CONNECT" && url === "accounts.google.com:443";
        logs.request(method, url, true, own ? "refused by the browser's gate (Chrome's own account lookup)" : "refused by the browser's gate");
      }, confirmOrigin && ((port) => confirmOrigin(`http://127.0.0.1:${port}`)));
      if (opts.signal?.aborted) throw cancelled();
      const planned: ProcessSpec = {
        executable, args: launchArgs(places.profile, opts.headless, gate.port), cwd: places.profile, env: baseEnv(places.home),
        owner: opts.owner, kind: "browser", timeoutMs: null, signal: opts.signal, pipes: true,
      };
      const start = launcher.host ? hosted(planned, launcher.host) : planned;
      const weak = start.args.find(weakensSandbox);
      if (weak !== undefined) throw new NexusError("BROWSER_FAILED", `a browser is not started with its sandbox weakened (${weak})`);
      let run = start;
      caps = launcher.caps?.(opts.owner);
      if (caps) {
        const built = await (launcher.jobhost ?? (() => buildJobhost(launcher.supervisor)))();
        if (!built.ok) throw new NexusError("BROWSER_FAILED", `the browser is not started without its memory, processor and process caps: ${built.reason}`);
        if (opts.signal?.aborted) throw cancelled();
        report = `${places.profile}.job.json`;
        removeReport(report); // one of an earlier NEXUS would name a process that is not this browser
        run = cappedSpec(built.exe, start, caps, report);
      }
      handle = launcher.supervisor.start(run);
      void handle.done.then(uncount); // its place is free when the process is gone, not before
      if (!handle.toChild || !handle.fromChild) {
        const result = await handle.done;
        throw new NexusError("BROWSER_FAILED", `Chrome did not start: ${result.reason ?? "no pipe"}`);
      }
      const session = await ChromeSession.open(handle, places, opts, {
        timeoutMs: launcher.timeoutMs ?? 30_000, logs, release, kind: selected.kind, candidate: opts.candidate,
        maxEvidenceBytes: launcher.maxEvidenceBytes ?? DEFAULT_MAX_EVIDENCE_BYTES,
        caps, capReached: () => reached(report === undefined ? undefined : readJobReport(report), caps),
      });
      if (installed && !session.version.endsWith(`/${installed.version}`)) {
        throw new NexusError("BROWSER_FAILED", `the browser reports ${session.version}, but it was installed as ${installed.version}`);
      }
      if (opts.signal?.aborted) throw cancelled();
      if (launcher.ended) session.reportWhenOver(launcher.ended);
      return session;
    } catch (e) {
      // The launch's own failure is what is reported; a clean-up that fails as well is added to it.
      let also = "";
      let job: JobReport | undefined;
      await runAll(() => handle?.terminate("launch failed"), () => { job = report === undefined ? undefined : readJobReport(report); }, uncount, release, () => removeProfile(places.profile))
        .catch((failed: Error) => { also = `; cleaning up after it failed as well: ${failed.message}`; });
      if (opts.signal?.aborted) throw cancelled();
      // The job host that could not set the job up, or could not start the program in it, says why; nothing ran.
      const why = job?.error !== undefined ? new NexusError("BROWSER_FAILED", `the browser was not started in its job: ${job.error}`)
        : e instanceof NexusError ? e : new NexusError("BROWSER_FAILED", `Chrome could not be started: ${(e as Error).message}`);
      // A browser that cannot start (its sandbox, a missing file) usually says so itself. The end of that is passed on.
      const wrote = job?.error !== undefined ? "" : handle?.output?.().stderr.replace(/\s+/g, " ").trim().slice(-WROTE_QUOTED) ?? "";
      const cap = reached(job, caps);
      // A browser that ended at its cap while it started has said which already.
      const message = why.message + (cap === null || why.message.includes(cap) ? "" : `; it reached ${cap}`) + (wrote === "" ? "" : `; the browser last wrote: ${wrote}`) + also;
      throw message === why.message ? why : new NexusError(why.code, message);
    }
  };
}
