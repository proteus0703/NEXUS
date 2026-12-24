/**
 * The Windows backend without any host change: the Node program of the permission-model backend, started by the job host
 * inside a Job Object and with a restricted token at low integrity. Only NEXUS's own writable folders of the run are
 * labelled low. Before it is offered it has to show, on this computer, that a program so started can write where it
 * should and nowhere else, cannot pass the memory or process cap, and leaves nothing running; and the helper reads each
 * program's job and token back before it lets the program run.
 */
import { removeFolder } from "../cleanup.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NexusError } from "../errors.ts";
import { ProcessSupervisor, baseEnv, type ProcessSpec } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";
import type { Confined, IsolationBackend, Workload } from "./backend.ts";
import { BACKSTOP_MS, HELPER_DIR, buildJobhost, jobMeasure, jobSpec, probeHost, readJobReport, removeLabels, type JobSettings } from "./jobhost.ts";
import { nodeSpec } from "./node-backend.ts";
import type { BackendReport, IsolationCheck } from "./types.ts";

const OWN: Owner = { projectId: "nexus-isolation", assignmentId: "none", runId: "none", role: "implementer" };
/** The hostile programs of the self-test. */
const TRIAL = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "native", "job-trial.cjs");

interface Ready { exe: string; warnings: string[]; checks: IsolationCheck[]; uiLimited: boolean }
/** `exe`: a helper that was built and is not offered; it still takes labels off. */
interface NotReady { why: string; checks: IsolationCheck[]; exe?: string }
export interface WindowsJobOptions { dir?: string; compiler?: string; source?: string }

/** Built and tested once for this process, per build folder: the answer does not change while NEXUS runs. */
const prepared = new Map<string, Promise<Ready | NotReady>>();

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
const gone = async (pids: number[]): Promise<boolean> => {
  for (let i = 0; i < 200 && pids.some(alive); i++) await new Promise((resolve) => { setTimeout(resolve, 10); });
  return !pids.some(alive);
};

/** Runs the trials, every one of them whatever the others showed, and sees whether the jobs have user-interface limits. */
async function selfTest(own: ProcessSupervisor, exe: string, folder: string): Promise<{ checks: IsolationCheck[]; uiLimited: boolean }> {
  const inside = join(folder, "inside");
  mkdirSync(inside, { recursive: true });
  let n = 0;
  const trial = async (mode: string, extra: Partial<JobSettings>, args: string[] = []) => {
    const report = join(folder, `report-${++n}.json`);
    const inner: ProcessSpec = { executable: process.execPath, args: [TRIAL, mode, ...(args.length ? args : [report])], cwd: inside, env: baseEnv(inside), owner: OWN, kind: "tool", timeoutMs: 60_000 };
    const result = await own.start(jobSpec(exe, inner, { memoryMb: 256, cpuPercent: 100, processes: 4, durationMs: 60_000, token: "restricted-low", writable: [inside], reportPath: report, ...extra })).done;
    const seen = readJobReport(report);
    const line = result.stdout.split("\n").find((l) => l.startsWith("RESULT "));
    return {
      exitCode: result.exitCode, seen,
      said: line === undefined ? null : JSON.parse(line.slice(7)) as Record<string, unknown>,
      otherwise: seen?.error ?? (result.stderr.trim().slice(0, 300) || `exit code ${result.exitCode}`),
    };
  };
  const checks: IsolationCheck[] = [];
  const check = (name: string, passed: boolean, detail: string) => { checks.push({ name, passed, detail: passed ? "" : detail }); };

  const writes = await trial("writes", {});
  check("writes inside its folder, and nowhere else",
    writes.exitCode === 0 && writes.seen?.integrity === "low" && writes.said?.inside === true && writes.said.outside === false
    && existsSync(join(inside, "in.txt")) && !existsSync(join(folder, "out.txt")), writes.otherwise);
  check("the helper's report is out of its reach", writes.said?.report === false, writes.otherwise);
  // Judged by what the programs could do: Windows does not promise to deliver a job's notice that a limit was reached.
  const memory = await trial("memory", { memoryMb: 128 });
  const peak = (memory.seen?.peakMemoryBytes ?? 0) / 1048576;
  check("memory cap", memory.seen?.error === undefined && memory.exitCode !== 0 && memory.said === null
    && (memory.seen?.hits.includes("memory") === true || peak > 64), memory.otherwise); // it had got going when it was stopped
  const processes = await trial("processes", { processes: 2 });
  const made = Array.isArray(processes.said?.made) ? processes.said.made as number[] : [];
  check("process cap", made.length === 1, processes.otherwise);
  check("nothing it started outlives it", made.length > 0 && await gone(made), processes.otherwise);
  return { checks, uiLimited: (writes.seen?.uiLimits ?? 0) > 0 };
}

async function setUp(dir: string, options: WindowsJobOptions): Promise<Ready | NotReady> {
  // NEXUS's own use of the helper is not counted against any project.
  const own = new ProcessSupervisor();
  const built = await buildJobhost(own, { dir, compiler: options.compiler, source: options.source });
  if (!built.ok) return { why: built.reason, checks: [] };

  const folder = join(dir, `selftest-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    const { checks, uiLimited } = await selfTest(own, built.exe, folder);
    const failed = checks.filter((c) => !c.passed);
    if (failed.length) {
      const why = [...new Set(failed.map((c) => c.detail))].join("; ");
      return { why: `The self-test failed (${failed.map((c) => c.name).join(", ")}), so nothing is run with it: ${why}`.slice(0, 800), checks, exe: built.exe };
    }
    const host = await probeHost(own, built.exe);
    const warnings: string[] = [];
    if (host.elevated || host.integrity === "high" || host.integrity === "system") {
      warnings.push("NEXUS itself is running with administrator rights (User Account Control is off, or it was started as administrator). Agent programs are started without them; the browser, git and NEXUS itself are not.");
    }
    if (!uiLimited) warnings.push("Windows gives agent programs' jobs no user-interface limits here, as happens when NEXUS itself was started inside another Windows job: a program that gets past the in-program rules can reach the clipboard and the windows of your session.");
    return { exe: built.exe, checks, warnings, uiLimited };
  } catch (e) {
    return { why: `The self-test could not be run: ${(e as Error).message}`, checks: [], exe: built.exe };
  } finally {
    removeFolder(folder);
  }
}

export function windowsJobBackend(options: WindowsJobOptions = {}): IsolationBackend {
  const dir = options.dir ?? HELPER_DIR;
  let ready: Ready | null = null;
  /** The built helper, whether or not it passed its trials: taking a label off only takes access away. */
  let helper: string | null = null;
  let report: BackendReport = {
    id: "windows-job", name: "Windows Job Object and restricted token",
    state: "unavailable", detail: "Not checked yet.",
    enforces: {
      filesystem: "application", writes: "os", privileges: "os", network: "application", memory: "os", cpu: "os", processes: "os",
      duration: "application", output: "application", disk: "application", cleanup: "os",
    },
    verified: false,
  };
  return {
    id: "windows-job",
    report: () => report,
    async prepare() {
      const key = `${dir}|${options.compiler ?? ""}|${options.source ?? ""}`;
      let work = prepared.get(key);
      if (!work) prepared.set(key, (work = setUp(dir, options)));
      const outcome = await work;
      helper = outcome.exe ?? null;
      if ("why" in outcome) {
        ready = null;
        report = { ...report, state: "unavailable", detail: outcome.why, verified: false, checks: outcome.checks };
        return;
      }
      ready = outcome;
      report = {
        ...report, state: "ready", verified: true, warnings: outcome.warnings, checks: outcome.checks,
        detail: "Windows enforces the memory, processor and process caps, ends the whole tree, and refuses administrator rights and writes to anything not labelled for low-integrity programs. That covers your documents, but not places Windows labels so itself, such as AppData\\LocalLow, which only the in-program rules close. " +
          (outcome.uiLimited ? "Their jobs also carry Windows' user-interface limits (clipboard, log-off, system and display settings, desktops, global atoms, other programs' window handles), set and read back, not tried. " : "") +
          "There is no disk quota: Windows gives a job none. While a program runs, how much its job has written is looked at every few milliseconds, and NEXUS counts the folders; both end a program only after the bytes are written. " +
          "It does not keep one run's program from writing another's folders: that, reading files and the network are restricted only inside the program. Nor does it keep running programs apart: past those in-program rules, one project's program can open another project's running program, run code in it and end it, a reviewer's test run included. It can do the same to any other program of yours that runs at low integrity and does not protect itself, and act with that program's rights.",
      };
    },
    confine(workload: Workload): Confined {
      if (!ready) throw new NexusError("ISOLATION_UNAVAILABLE", report.detail);
      const spec = jobSpec(ready.exe, nodeSpec(workload), {
        memoryMb: workload.limits.memoryMb, cpuPercent: workload.limits.cpuPercent, processes: workload.limits.processes,
        durationMs: workload.timeoutMs + BACKSTOP_MS, token: "restricted-low", writable: workload.folders.write, reportPath: workload.reportPath,
        passPipes: workload.network.gateway === true, disk: workload.disk,
      });
      return { spec, diskWatch: workload.disk !== undefined, measure: (result) => jobMeasure(workload.reportPath, result) };
    },
    async release(folders, owner) {
      if (helper === null) {
        if (process.platform !== "win32") return; // nothing is ever labelled where there are no Job Objects
        throw new NexusError("ISOLATION_UNAVAILABLE", `no low label an earlier run may have left was removed: ${report.detail}`);
      }
      const second = await removeLabels(new ProcessSupervisor(), helper, folders, owner);
      if (!second) return;
      const names = second.names.join(", ") + (second.count > second.names.length ? `, and ${second.count - second.names.length} more` : "");
      return `files with more than one name (hard links) were found when the workspace was closed to confined programs: ${names}. Their labels were removed too; the workspace is refused until each has one name again.`.slice(0, 1000);
    },
  };
}
