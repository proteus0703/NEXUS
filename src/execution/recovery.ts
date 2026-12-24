/**
 * Closes what a host that died left behind: its records become "interrupted" and its run folders are removed. Nothing is
 * started again, and no process is ever ended on the strength of a recorded process id, which may since belong to anyone.
 */
import { moveFolder, removeFolderAsync } from "../cleanup.ts";
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { readJobReport } from "../isolation/jobhost.ts";
import { halfMadeNote, lockFiles, lockNotes, removeLocks, setAsideHalfMade } from "./git-locks.ts";
import type { ExecutionRecord, Ledger } from "./ledger.ts";
import { isHeld } from "./liveness.ts";

export interface RecoveryReport {
  interrupted: ExecutionRecord[];
  /** Run ids whose temporary folders were taken out of use; deleting them ends later (see `Recovered.removal`). */
  removedRunDirs: string[];
  /** Interrupted process records whose process id still answers. */
  stillAlive: ExecutionRecord[];
}

export interface Recovered {
  report: RecoveryReport;
  /** Ends when what was set aside has been deleted, as far as it can be. Never rejects. */
  removal: Promise<void>;
}

/** What a branch-switch record says more once files are being written into the workspace. */
export const SWITCH_WRITING = ", files being written";

/** Is git at work on this project for a NEXUS that is still running? Its locks are then its own. */
export function gitAtWork(root: string, ledger: Ledger, projectId: string): boolean {
  return ledger.unfinished().some((r) => r.kind === "process" && r.summary.startsWith("git ") && r.projectId.toLowerCase() === projectId.toLowerCase()
    && isHeld(join(root, "hosts", `${r.instance}.lock`)));
}

/**
 * The locks, and a half-made worktree, that the git of a NEXUS which ended may have left: git ended with NEXUS. A lock made
 * before that git started, or after its time limit would have ended it, is not one of them.
 */
function removeWhatGitLeft(root: string, ledger: Ledger, record: ExecutionRecord, timeoutMs: number): void {
  if (gitAtWork(root, ledger, record.projectId)) return;
  const gitDir = join(root, "git", `${record.projectId}.git`);
  const since = Date.parse(record.startedAt) - 2000; // the file system's clock and the ledger's need not agree to the millisecond
  const until = Date.parse(record.startedAt) + timeoutMs + 30_000; // and the time it takes to end a process
  const locks = lockFiles(gitDir).filter((lock) => {
    try { const { mtimeMs } = statSync(join(gitDir, lock)); return mtimeMs >= since && mtimeMs <= until; }
    catch { return false; }
  });
  for (const { summary, outcome } of lockNotes(removeLocks(gitDir, locks))) ledger.note(record, "cleanup", summary, outcome);
  const [, name] = /^git worktree-add (\S+)$/.exec(record.summary) ?? [];
  const aside = name === undefined ? null : setAsideHalfMade(gitDir, join(root, "worktrees", record.projectId), name);
  if (name !== undefined && aside !== null) ledger.note(record, "cleanup", halfMadeNote(`NEXUS ended while git was making the worktree ${name}`, aside), "done");
}

function answers(pid: number): boolean {
  try { process.kill(pid, 0); return true; } // signal 0 only asks
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export function recoverWork(root: string, ledger: Ledger, gitTimeoutMs: number): Recovered {
  // Folders are listed before the records are read: a session writes its record before it makes its folder.
  const folders = readdirSync(join(root, "runs"));
  const lockOf = (instance: string): string => join(root, "hosts", `${instance}.lock`);
  const unfinished = ledger.unfinished().map((r) => ({ ...r, alive: isHeld(lockOf(r.instance)) }));
  const report: RecoveryReport = { interrupted: [], removedRunDirs: [], stillAlive: [] };

  for (const { instance: _instance, alive, ...record } of unfinished) {
    if (alive) continue;
    // What the job host saw of a confined program is still in the run folder, which is removed below.
    if (record.usage?.backend === "windows-job") {
      const seen = readJobReport(join(root, "runs", record.runId, "control", `${record.id}.json`));
      // Normally the helper dies with NEXUS and has written the process id only; figures it did not measure are left out.
      if (seen && seen.peakMemoryBytes > 0) {
        record.usage = { ...record.usage, peakMemoryMb: Math.round(seen.peakMemoryBytes / 1048576), cpuMs: seen.cpuMs };
        ledger.setUsage(record.id, record.usage);
      }
      if (seen) record.pid ??= seen.pid || null;
    }
    ledger.finish(record.id, "interrupted");
    const closed: ExecutionRecord = { ...record, outcome: "interrupted", endedAt: ledger.time() };
    report.interrupted.push(closed);
    if (record.kind === "session") ledger.note(record, "recovery", "work of an earlier host was interrupted; nothing was restarted", "done");
    if (record.kind === "branch-switch") {
      const writing = record.summary.endsWith(SWITCH_WRITING);
      ledger.note(record, "recovery", writing
        ? `NEXUS ended while a ${record.summary.slice(0, -SWITCH_WRITING.length)} was being written into the workspace: the workspace is compared with the switch before anything else is run, and if it holds files of both branches the owner chooses one, and git status then shows what differs from it`
        : `NEXUS ended during a ${record.summary}, before anything of it was written into the workspace: git goes back to the branch it left before the next git operation`, "done");
    }
    if (record.kind !== "process") continue;
    if (record.pid !== null && answers(record.pid)) {
      report.stillAlive.push(closed);
      ledger.note(record, "recovery", `process id ${record.pid} still answers; it was not touched and may belong to another program`, "still-alive");
    } else if (record.summary.startsWith("git ")) {
      try { removeWhatGitLeft(root, ledger, record, gitTimeoutMs); }
      catch (e) { ledger.note(record, "cleanup", `what an ended git left could not be removed: ${(e as NodeJS.ErrnoException).code ?? "error"}`, "failed"); }
    }
  }

  const failed = (name: string, e: unknown): void => {
    ledger.note({ projectId: "", assignmentId: "", runId: name, role: null }, "cleanup", `a stale run folder could not be removed: ${(e as Error).message}`, "failed");
  };
  // A stale run folder is moved out of its run's place at once, so that no run can meet it half removed, and is deleted
  // afterwards: deleting can take many seconds. What an earlier deletion did not finish is still there and goes with them.
  const removing = join(root, "removing");
  const inUse = new Set(unfinished.filter((r) => r.alive && r.kind === "session").map((r) => r.runId.toLowerCase()));
  for (const name of folders) {
    if (inUse.has(name.toLowerCase())) continue;
    try {
      moveFolder(join(root, "runs", name), join(removing, `${name}.${randomBytes(6).toString("hex")}`));
      report.removedRunDirs.push(name);
    } catch (e) { failed(name, e); }
  }
  const aside = readdirSync(removing);
  const removal = (async (): Promise<void> => {
    for (const name of aside) {
      try { await removeFolderAsync(join(removing, name)); }
      catch (e) {
        try { failed(name.slice(0, name.lastIndexOf(".")) || name, e); }
        catch { /* the record cannot be written now; the folder is still there for the next recovery */ }
      }
    }
  })();

  for (const instance of new Set(unfinished.filter((r) => !r.alive).map((r) => r.instance))) {
    try { rmSync(lockOf(instance), { force: true }); } catch { /* left for the next recovery */ }
  }
  return { report, removal };
}
