/**
 * What a NEXUS that was killed leaves behind: browsers still running and their profile folders. The next start removes
 * them. A process is ended only when all of this holds: it has the name of a browser NEXUS starts, the profile it was
 * started with (its last --user-data-dir) is inside the given run folder, and nobody holds that profile's owner lock.
 * So the owner's own Chrome, a test run, another program and a NEXUS that is still alive are never touched. No recorded
 * process id is used: an id is taken from a command line read a moment before.
 */
import { removeFolder } from "../cleanup.ts";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { NexusError } from "../errors.ts";
import { isHeld } from "../execution/liveness.ts";
import { baseEnv, systemTool, type ProcessResult, type ProcessSupervisor } from "../execution/process.ts";
import { inside, ownerLock, removeProfile } from "./profile.ts";
import { findChrome } from "./select.ts";

export interface BrowserRecovery {
  /** Process ids that were ended. */
  killed: number[];
  /** Profile folders that were removed. */
  removed: string[];
  /** Orphaned process ids that were still there afterwards. */
  survivors: number[];
  problems: string[];
}

export interface RecoveryOptions {
  /** The folder all run folders, and so all browser profiles, are in. */
  runsDir: string;
  supervisor: ProcessSupervisor;
}

const ROUNDS = 4;

/** The arguments of a Windows command line: quotes group, and are not part of the argument. */
function words(line: string): string[] {
  const out: string[] = [];
  let word = "";
  let quoted = false;
  for (const char of line) {
    if (char === "\"") quoted = !quoted;
    else if (!quoted && (char === " " || char === "\t")) {
      if (word !== "") out.push(word);
      word = "";
    } else word += char;
  }
  if (word !== "") out.push(word);
  return out;
}

function profileIn(args: readonly string[], runsDir: string): string | null {
  const value = args.filter((a) => a.startsWith("--user-data-dir=")).pop()?.slice("--user-data-dir=".length);
  if (value === undefined || !isAbsolute(value)) return null;
  const profile = resolve(value);
  const folder = resolve(runsDir);
  // Resolved through links when it still exists, so that a junction cannot lead the match elsewhere.
  if (existsSync(profile)) return inside(realpathSync.native(folder), realpathSync.native(profile)) ? profile : null;
  return inside(folder, profile) ? profile : null;
}

/** The browser profile inside `runsDir` this command line was started with, or null. */
export function profileOf(commandLine: string, runsDir: string): string | null {
  return profileIn(words(commandLine), runsDir);
}

interface Found { pid: number; args: string[] }

/** Lists processes of the given names that mention the folder. Reads names and command lines only. */
const LIST = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$names = $env:NEXUS_BROWSER_NAMES.Split(';')
Get-CimInstance Win32_Process | Where-Object { $names -contains $_.Name -and $_.CommandLine -and $_.CommandLine.IndexOf($env:NEXUS_RUNS_DIR, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.CommandLine }
'listed'`;

function browserNames(): string[] {
  const chosen = findChrome();
  return [...new Set(["chrome.exe", "chrome-headless-shell.exe", "chrome", "chrome-headless-shell", ...(chosen === null ? [] : [basename(chosen)])])];
}

async function listProcesses(runsDir: string, supervisor: ProcessSupervisor): Promise<Found[]> {
  if (process.platform === "win32") {
    // PowerShell writes into its profile folders; it gets ones of its own, gone again with the listing.
    const scratch = mkdtempSync(join(runsDir, ".recovery-"));
    let result: ProcessResult;
    try {
      result = await supervisor.start({
        executable: systemTool("WindowsPowerShell\\v1.0\\powershell.exe"), args: ["-NoProfile", "-NonInteractive", "-Command", LIST],
        cwd: systemTool(""), env: { ...baseEnv(scratch), NEXUS_BROWSER_NAMES: browserNames().join(";"), NEXUS_RUNS_DIR: runsDir },
        owner: { projectId: "nexus-recovery", assignmentId: "recovery", runId: "recovery", role: "reviewer" }, kind: "tool",
        timeoutMs: 60_000, maxOutputBytes: 8 * 1024 * 1024,
      }).done;
    } finally {
      removeFolder(scratch);
    }
    const lines = result.stdout.split(/\r?\n/).filter((l) => l !== "");
    if (result.outcome !== "exited" || result.exitCode !== 0 || result.truncated || lines.pop() !== "listed") {
      throw new Error(`the processes could not be listed (${result.outcome}, exit code ${result.exitCode}) ${result.stderr.slice(0, 300)}`);
    }
    return lines.map((line) => ({ pid: Number(line.slice(0, line.indexOf("|"))), args: words(line.slice(line.indexOf("|") + 1)) }));
  }
  if (process.platform !== "linux") throw new Error(`orphaned browsers cannot be looked for on ${process.platform}`);
  const names = new Set(browserNames());
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    try {
      if (!names.has(basename(readlinkSync(`/proc/${name}/exe`)))) return [];
      return [{ pid: Number(name), args: readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0") }];
    } catch { return []; } // gone, or not ours to read
  });
}

/** Profile folders (runs/<run>/<profile>) that NEXUS made: they hold its owner lock folder. Links are not followed. */
function profileFolders(runsDir: string): string[] {
  const folders = (dir: string): string[] => {
    try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)); }
    catch { return []; }
  };
  return folders(runsDir).flatMap(folders).filter((path) => folders(path).some((child) => basename(child) === "nexus-home"));
}

export async function recoverBrowsers({ runsDir, supervisor }: RecoveryOptions): Promise<BrowserRecovery> {
  if (!isAbsolute(runsDir) || dirname(resolve(runsDir)) === resolve(runsDir)) {
    throw new NexusError("INVALID_INPUT", "orphaned browsers are only looked for in a folder given by its full path, and not a whole drive");
  }
  const report: BrowserRecovery = { killed: [], removed: [], survivors: [], problems: [] };
  if (!existsSync(runsDir)) return report;
  const runs = realpathSync.native(runsDir);
  const orphaned = new Set<string>();
  const free = (profile: string): boolean => !isHeld(ownerLock(profile));

  try {
    for (let round = 0; ; round++) {
      const left = (await listProcesses(runs, supervisor)).flatMap(({ pid, args }) => {
        const profile = profileIn(args, runs);
        return profile !== null && pid !== process.pid && free(profile) ? [{ pid, profile }] : [];
      });
      if (left.length === 0) break;
      if (round === ROUNDS) {
        report.survivors = left.map((p) => p.pid);
        break;
      }
      for (const { pid, profile } of left) {
        orphaned.add(profile);
        try {
          process.kill(pid, "SIGKILL");
          if (!report.killed.includes(pid)) report.killed.push(pid);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") report.problems.push(`process ${pid} could not be ended: ${(e as Error).message}`);
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (e) {
    report.problems.push((e as Error).message);
  }

  for (const profile of new Set([...orphaned, ...profileFolders(runs)])) {
    // Only what carries NEXUS's own marker is ever deleted.
    if (!existsSync(join(profile, "nexus-home")) || !free(profile)) continue;
    try {
      await removeProfile(profile);
      report.removed.push(profile);
    } catch (e) {
      report.problems.push((e as Error).message);
    }
  }
  return report;
}
