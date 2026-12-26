/**
 * One run of one role in one project. Every method checks that the session is still open, then the permission, then the
 * input; refusals are recorded. A reviewer's session works on a copy of the workspace, so there is nothing of the
 * implementation for it to change even before the permissions are considered.
 */
import { removeFolderAsync } from "../cleanup.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { NexusError } from "../errors.ts";
import type { Isolation, Launched } from "../isolation/manager.ts";
import { folderBytesAsync } from "../isolation/disk.ts";
import { programGrant } from "../isolation/network.ts";
import { findStreams, streamProblem } from "./streams.ts";
import { halfMadeNote, lockFiles, lockNotes, removeLocks, setAsideHalfMade } from "./git-locks.ts";
import { gitAtWork, SWITCH_WRITING } from "./recovery.ts";
import { compareWithSwitch, forgetSwitch, keptFolder, loadSwitch, saveSwitch } from "./switch-state.ts";
import { mixedSwitch, openSwitches } from "./switches.ts";
import { sharedLook } from "./shared-look.ts";
import type { IsolationPolicy, ResourcePolicy, RunUsage } from "../isolation/types.ts";
import { guardBrowser } from "./browser-handle.ts";
import { scriptArgs, testArgs } from "./commands.ts";
import { addedSince, snapshot, type Snapshot } from "./overrun.ts";
import { gitArgs, gitEnv, gitSteps, type GitFolders } from "./git.ts";
import type { EvidenceStore } from "./evidence.ts";
import type { Ledger, Who } from "./ledger.ts";
import { relPath, resolveInside } from "./paths.ts";
import { meet } from "./permissions.ts";
import { RunGateway, type ProgramChannel } from "./gateway.ts";
import { baseEnv, type ProcessHandle, type ProcessSpec, type ProcessSupervisor } from "./process.ts";
import type {
  BrowserLauncher, BrowserSession, Command, CommandResult, EvidenceItem, ExecutionSession, GitOp, Owner, RolePermissions, ServerCommand, ServerHandle,
} from "./types.ts";
import { GIT_READ_OPS } from "./types.ts";
import { checkWrite, copyTreeAsync, digestTree, digestTreeAsync, fileHashesAsync, hidingNamesAsync, inPassedOverDirectory, inspectTree, isSelectedRoot, inspectTreeAsync, listTree, planChanges, tallyTree, PartlyWritten, type Tally, type TreeLimits } from "./workspace.ts";

const MAX_BROWSERS = 2;
const BROWSER_WAIT_MS = 100;
/** How often the folders are measured again for a program that is to start, when they change under the measurement. */
const MAX_LOOKS = 5;
const LATE_LAUNCH_MS = 5000;
/** How long a count of the workspace is kept: what NEXUS does not know of, the owner's own edits, is seen after this. */
const TALLY_MS = 1000;
/** How many entries of a project's git history or worktrees are counted before they count as uncountable. */
const HISTORY_ENTRIES = 500_000;
const delay = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

/** A process of a run and its record. `launched` is set for a program of the agent, which runs confined. */
interface Started { handle: ProcessHandle; record: string; launched?: Launched; channel?: ProgramChannel; recorded?: Promise<void>; notStarted?: string; disk?: DiskHeld }

/** What a program's folders held before it and the figure they may not pass, to tell what is over once it has ended. */
interface DiskHeld { writable: string[]; ceiling: number; before: Snapshot | null }

/** What a session needs from its host. */
export interface SessionContext {
  /** NEXUS's storage folder in a selected project folder, made if need be. */
  storage: (workspace: string) => string;
  root: string;
  ledger: Ledger;
  supervisor: ProcessSupervisor;
  evidenceStore: EvidenceStore;
  limits: TreeLimits;
  maxFileBytes: number;
  commandTimeoutMs: number;
  serverStartTimeoutMs: number;
  /** The ports no program of a run may serve on or connect to: NEXUS's own. */
  reserved(): readonly number[];
  launchBrowser: BrowserLauncher | undefined;
  git: string | null;
  /** The last git operation of each project: they share one repository, so they take turns. */
  gitTurns: Map<string, Promise<unknown>>;
  isolation: Isolation;
  /** The guarantees a program of an agent must have. */
  policy(): IsolationPolicy;
  /** The limits as the settings stand now. */
  limitsFor(owner: Owner): ResourcePolicy;
  /** The limit on browsers that leaves this owner none just now, or null when one may be opened. */
  browserLimit(owner: Owner): number | null;
  /** The permissions as the settings stand now. */
  permissions(owner: Owner): RolePermissions;
  ended(session: Session): void;
  /** The project's workspace has just been found mixed: what its sessions have running is ended. */
  mixed(projectId: string): void;
  /** The limits of an inspection of this workspace: a folder the owner selected has its own. Left out, `limits` for every folder. */
  limitsOf?(workspace: string): TreeLimits;
}

export class Session implements ExecutionSession {
  readonly owner: Owner;
  readonly root: string;
  readonly startedAt: string;
  #ctx: SessionContext;
  #workspace: string;
  /** A folder the owner selected, outside NEXUS's own: used where it is, and never opened to NEXUS's confined programs. */
  #selected: boolean;
  /** NEXUS's storage folder in a selected project; null in a workspace of NEXUS's own. */
  #storage: string | null;
  #limits: TreeLimits;
  #workspaceDigest: string | null = null;
  #runDir: string;
  #granted: RolePermissions;
  #record: string;
  #state: "open" | "closed" | "cancelled" | "failed" = "open";
  #controller = new AbortController();
  #disposal: Promise<void> | null = null;
  #detach: () => void = () => undefined;
  #pending = new Set<Promise<void>>();
  /** The last start of a program of this run: they take turns. */
  #turn: Promise<unknown> = Promise.resolve();
  /** The servers that have been told to end and have not yet been looked at for the last time. */
  #ending = new Set<Promise<void>>();
  /** The ports of the run and what is carried between them and its programs (gateway.ts). */
  #gateway: RunGateway;
  /** The addresses of the run's development servers, and for each the channel of the program that serves it. */
  #origins = new Map<string, ProgramChannel>();
  /** Why the workspace may no longer be read or run, once a named stream has been seen in it. */
  #streams: string | null = null;
  /** What each writable folder held before the run's first program: the disk limit is for all of the run's together. */
  #diskBaselines = new Map<string, number>();
  /** This run's folders were found past the disk limit after a program: no further one is started. */
  #overLimit = false;
  /** Those who ask for the named streams at the same time share a look, and keep the order they came in. */
  #streamsNow = sharedLook(() => findStreams(this.#ctx.supervisor, this.root, this.owner, this.#controller.signal));
  #tempStreamsNow = sharedLook(() => findStreams(this.#ctx.supervisor, this.#home, this.owner, this.#controller.signal));
  #browsers = new Set<BrowserSession>();
  /** The programs of the agent that have not ended. */
  #programs = new Set<ProcessHandle>();
  #browserCount = 0;
  #launching = 0;
  /** Whether this session holds its workspace open to confined programs. */
  #holds = false;
  /** What the workspace held when last counted, kept by this session's writes; see #count. */
  #tally: (Tally & { stamp: string; until: number }) | null = null;

  constructor(ctx: SessionContext, owner: Owner, workspace: string, signal?: AbortSignal) {
    this.#ctx = ctx;
    this.#gateway = new RunGateway(() => ctx.reserved());
    this.owner = Object.freeze({ projectId: owner.projectId, assignmentId: owner.assignmentId, runId: owner.runId, role: owner.role });
    this.#workspace = workspace;
    this.#selected = isSelectedRoot(workspace);
    this.#limits = ctx.limitsOf?.(workspace) ?? ctx.limits;
    this.#granted = ctx.permissions(this.owner);
    this.startedAt = ctx.ledger.time();
    // Made only inside a project folder that is there: a missing one is never made again, and nothing goes anywhere else.
    this.#storage = this.#selected ? ctx.storage(workspace) : null;
    // The record comes before the run directory: recovery treats a directory without one as stale.
    this.#record = ctx.ledger.begin(this.who, "session", `${owner.role} session`);
    // A selected project keeps its run folders, the Reviewer's copy among them, inside itself.
    this.#runDir = join(this.#storage ?? ctx.root, "runs", owner.runId);
    this.root = owner.role === "reviewer" ? join(this.#runDir, "snapshot") : workspace;
    if (signal) {
      const cancel = (): void => { void this.dispose("cancelled"); };
      signal.addEventListener("abort", cancel, { once: true });
      this.#detach = () => signal.removeEventListener("abort", cancel);
    }
  }

  /**
   * Makes the run's own folder and, for a reviewer, the copy of the workspace it works on. Called once, before anything else
   * is asked of the session; one that fails is to be disposed of.
   */
  open(): Promise<void> { return this.#track(this.#setUp()); }

  async #setUp(): Promise<void> {
    // Whatever stands at the run's path goes first, however it is made up. One that cannot go is not built upon.
    await removeFolderAsync(this.#runDir);
    this.#assertLive();
    mkdirSync(join(this.#runDir, "home"), { recursive: true });
    if (this.owner.role !== "reviewer") return;
    try {
      await this.#ctx.isolation.rewritten(this.#workspace); // a switch half written is no state to review
      const digest = await digestTreeAsync(this.#workspace, this.#controller.signal);
      await copyTreeAsync(this.#workspace, this.root, this.#controller.signal);
      this.#workspaceDigest = digest;
    } catch (e) { this.#endedBy(e); }
  }

  /** Passes a failure on; work given up because the run ended is reported as that. */
  #endedBy(e: unknown): never {
    if ((e as Error).name === "AbortError") this.#assertLive();
    throw e;
  }

  get who(): Who { return { ...this.owner }; }
  get permissions(): RolePermissions { return meet(this.#granted, this.#ctx.permissions(this.owner)); }
  get browsersOpen(): number { return this.#browsers.size + this.#launching; }

  #assertLive(): void {
    if (this.#state === "cancelled") throw new NexusError("EXECUTION_CANCELLED", "the run was cancelled");
    if (this.#state !== "open") throw new NexusError("SESSION_CLOSED", "the session is closed");
  }

  #refuse(code: string, message: string): never {
    this.#ctx.ledger.note(this.who, "refusal", message, code);
    throw new NexusError(code, message);
  }

  /** Runs a check and records its refusal. */
  #checked<T>(check: () => T): T {
    try { return check(); }
    catch (e) {
      if (e instanceof NexusError) this.#ctx.ledger.note(this.who, "refusal", e.message, e.code);
      throw e;
    }
  }

  /** Refuses while the workspace holds files of two branches. Reading, git's read operations and ending a run go on. */
  #assertNotMixed(): void {
    const found = mixedSwitch(this.#ctx.ledger, this.owner.projectId);
    if (found) this.#refuse("WORKSPACE_REFUSED", `a switch from ${found.from} to ${found.to} left the workspace and it holds files of both: nothing is run or changed until the owner chooses which branch to keep it on`);
  }

  /** Ends what this run has running in a workspace that has just been found mixed. */
  holdForMixed(): void {
    for (const program of this.#programs) void program.terminate("the workspace holds files of two branches").catch(() => undefined);
    for (const browser of this.#browsers) void browser.close().catch(() => undefined);
  }

  #require(allowed: boolean, what: string): void {
    if (!allowed) this.#refuse("PERMISSION_DENIED", `the ${this.owner.role} is not allowed to ${what}`);
  }

  // Files.

  digest(): string {
    this.#assertLive();
    this.#require(this.permissions.workspace !== "none", "read the workspace");
    this.#inspect(); // a walk without limits could be made to take for ever by a program that fills the folder
    return digestTree(this.root);
  }

  digestAsync(): Promise<string> {
    return this.#track((async () => {
      this.#assertLive();
      this.#require(this.permissions.workspace !== "none", "read the workspace");
      try {
        await this.#inspectAsync();
        return await digestTreeAsync(this.root, this.#controller.signal);
      } catch (e) { return this.#endedBy(e); }
    })());
  }

  /**
   * The fingerprint a screenshot is recorded with. It is read off the event loop, so read again when NEXUS wrote to the
   * workspace meanwhile; a workspace that will not hold still has none recorded.
   */
  async #fingerprint(): Promise<string> {
    for (let look = 1; ; look++) {
      await this.#ctx.isolation.rewritten(this.root);
      const writes = this.#ctx.isolation.writes([this.root]);
      const digest = await this.digestAsync();
      if (this.#ctx.isolation.writes([this.root]) === writes) return digest;
      if (look >= MAX_LOOKS) throw new NexusError("LIMIT_REACHED", "the workspace kept changing while its fingerprint was read");
    }
  }

  listFiles(): string[] {
    this.#assertLive();
    this.#require(this.permissions.workspace !== "none", "read the workspace");
    this.#inspect();
    return listTree(this.root);
  }

  /** An existing ordinary file with one name, reached without any link. */
  #existingFile(path: string): { target: string; rel: string; size: number } {
    const target = resolveInside(this.root, path);
    const rel = relPath(path);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new NexusError("PATH_REFUSED", `${rel} is not a file in the workspace`);
    if (stat.nlink > 1) throw new NexusError("PATH_REFUSED", `${rel} has more than one hard link`);
    return { target, rel, size: stat.size };
  }

  readFile(path: string): string {
    this.#assertLive();
    this.#require(this.permissions.workspace !== "none", "read the workspace");
    return this.#checked(() => {
      const file = this.#existingFile(path);
      if (file.size > this.#ctx.maxFileBytes) throw new NexusError("LIMIT_REACHED", `${file.rel} is larger than ${this.#ctx.maxFileBytes} bytes`);
      return readFileSync(file.target, "utf8");
    });
  }

  /**
   * What the workspace holds, for a write to be held against. Counting it takes tens of milliseconds for a few thousand
   * files, in which NEXUS answers nothing, so the count is kept: only while neither NEXUS nor a program it started can have
   * changed the folder (Isolation.stamp), and for a second at most.
   */
  #count(): Tally {
    const stamp = this.#ctx.isolation.stamp(this.root);
    const kept = this.#tally;
    if (kept && kept.stamp === stamp && performance.now() < kept.until) return kept;
    const counted = tallyTree(this.root, this.#limits);
    this.#tally = stamp === null ? null : { ...counted, stamp, until: performance.now() + TALLY_MS };
    return this.#tally ?? counted;
  }

  /** Makes a change of NEXUS's own to the workspace, and takes it into the count if the count was current before it. */
  #change(entries: number, bytes: number, change: () => void): void {
    if (this.#ctx.isolation.rewritten(this.root)) throw new NexusError("WORKSPACE_REFUSED", "the workspace is being switched to another branch; try again when that has ended");
    const before = this.#ctx.isolation.stamp(this.root);
    if (this.root === this.#workspace) this.#ctx.isolation.wrote(this.root);
    change(); // should it fail, the count no longer matches the stamp and is made again
    const after = this.#ctx.isolation.stamp(this.root);
    const kept = this.#tally;
    if (kept && after !== null && kept.stamp === before) this.#tally = { entries: kept.entries + entries, bytes: kept.bytes + bytes, stamp: after, until: kept.until };
  }

  writeFile(path: string, content: string): void {
    this.#assertLive();
    this.#require(this.permissions.workspace === "write", "write to the workspace");
    this.#assertNotMixed();
    this.#checked(() => {
      const target = resolveInside(this.root, path);
      const rel = relPath(path);
      const bytes = Buffer.byteLength(content);
      if (bytes > this.#ctx.maxFileBytes) throw new NexusError("LIMIT_REACHED", `${rel} would be larger than ${this.#ctx.maxFileBytes} bytes`);
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink > 1)) throw new NexusError("PATH_REFUSED", `${rel} is not a file that can be overwritten`);
      this.#notPassedOver(rel);
      const { problem, added, delta } = checkWrite(this.root, rel, bytes, this.#limits, () => this.#count());
      if (problem) throw new NexusError(problem.code, `${rel} is not written: ${problem.why}`);
      this.#change(added, delta, () => {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      });
      this.#ctx.ledger.note(this.who, "file-write", `write ${rel} (${bytes} bytes)`, "done");
    });
  }

  deleteFile(path: string): void {
    this.#assertLive();
    this.#require(this.permissions.workspace === "write", "delete from the workspace");
    this.#assertNotMixed();
    this.#checked(() => {
      const file = this.#existingFile(path);
      this.#notPassedOver(file.rel);
      this.#change(-1, -file.size, () => unlinkSync(file.target));
      this.#ctx.ledger.note(this.who, "file-delete", `delete ${file.rel}`, "done");
    });
  }

  /** In a folder the owner selected, version-control data and installed dependencies are theirs: NEXUS's tools write nothing there. */
  #notPassedOver(rel: string): void {
    if (this.#selected && inPassedOverDirectory(this.root, rel)) throw new NexusError("PATH_REFUSED", `${rel} is version-control data or an installed dependency of a folder you selected: NEXUS's own tools do not write or delete there`);
  }

  // Processes, servers, git and the browser.

  #requireTerminal(level: "verify" | "develop", what: string): void {
    const { workspace, terminal } = this.permissions;
    this.#require(workspace !== "none" && (terminal === "develop" || (level === "verify" && terminal === "verify")), what);
  }

  /** Before anything runs against the folder: it must still be the kind of folder that was accepted. */
  #inspect(): void {
    if (this.#streams) this.#refuse("WORKSPACE_REFUSED", this.#streams);
    this.#accept(inspectTree(this.root, this.#limits));
  }

  async #inspectAsync(): Promise<void> {
    if (this.#streams) this.#refuse("WORKSPACE_REFUSED", this.#streams);
    this.#accept(await inspectTreeAsync(this.root, this.#limits, this.#controller.signal));
    this.#assertLive();
  }

  #accept(problems: string[]): void {
    if (problems.length) this.#refuse("WORKSPACE_REFUSED", `the workspace no longer passes inspection: ${problems.join("; ")}`);
  }

  /** Looks for named streams, which a program of the run may have made. Once seen, the session reads nothing more. */
  async #refuseStreams(): Promise<void> {
    const [found, temp] = await Promise.all([this.#streamsNow(), this.#tempStreamsNow()]);
    if (this.#state !== "open") return;
    const hidden = await hidingNamesAsync(this.#home, this.#controller.signal).catch((e: unknown) => {
      if (this.#state === "open") throw e;
      return []; // the run ended during the walk: there is nothing left to refuse
    });
    if (this.#state !== "open") return;
    const unseen = [...temp, ...hidden];
    if (found.length) this.#streams = streamProblem(found);
    else if (unseen.length) this.#streams = `the run's temporary folder holds data the disk limit cannot count, in a named data stream or behind a name that hides one: ${unseen.slice(0, 10).join(", ")}`;
    else return;
    this.#refuse("WORKSPACE_REFUSED", this.#streams);
  }

  get #home(): string { return join(this.#runDir, "home"); }

  /**
   * Before a program of the agent is started: there must be isolation on this computer that meets the policy. Waits, the
   * first time, until that is known.
   */
  async #isolated(writable: string[]): Promise<void> {
    const wait = this.#ctx.isolation.pending(writable);
    if (wait) {
      await wait;
      this.#assertLive();
      await this.#inspectAsync();
    }
    this.#checked(() => this.#ctx.isolation.select(this.#ctx.policy()));
  }

  /**
   * Starts a program of the agent once everything that must hold does, and hands it to `follow`. The programs of a run are
   * started one at a time, so that what its folders first held is measured before any of them can write there. `follow`
   * returns what goes on afterwards in an object, so that the next one does not wait for that too.
   */
  #startNext<T extends object>(args: string[], kind: "command" | "server", summary: string, extraEnv: Record<string, string>, follow: (started: Started) => T): Promise<T> {
    const turn = this.#turn.then(async () => {
      try { return follow(await this.#admit(args, kind, summary, extraEnv)); }
      catch (e) { return this.#endedBy(e); }
    });
    this.#turn = turn.catch(() => undefined);
    return this.#track(turn);
  }

  async #admit(args: string[], kind: "command" | "server", summary: string, extraEnv: Record<string, string>): Promise<Started> {
    this.#assertLive();
    this.#assertNotMixed();
    const writesWorkspace = this.owner.role === "implementer" && this.permissions.workspace === "write";
    const writable = writesWorkspace ? [this.#home, this.root] : [this.#home];
    // A confined program that may write the workspace has the folder opened to it, and closed again afterwards. That is done to NEXUS's own
    // folders only: one the owner selected is never altered to suit a program. The provider's own tools work there, under its own permissions.
    if (writesWorkspace && this.#selected) this.#refuse("COMMAND_REFUSED", "NEXUS's own confined terminal does not run in a project folder you selected: the folder would have to be opened to it. Nothing was run, so whatever this command or test was to show is NOT verified: report it as not run, never as passed. A provider that brings its own tools (Claude Code, Codex) runs its commands there under its own permission mode.");
    if (this.#overLimit) {
      this.#refuse("LIMIT_REACHED", `the run has already added more than ${this.#ctx.limitsFor(this.owner).diskMb} MB to its folders, counting what you or another run saved there meanwhile, so no further program is started`);
    }
    await this.#inspectAsync();
    // Held before anything is waited for: no clean-up of the workspace can begin from here on.
    if (writesWorkspace && !this.#holds) {
      this.#ctx.isolation.hold(this.root);
      this.#holds = true;
    }
    await this.#isolated(writable);
    for (let look = 1; ; look++) {
      // A server told to end can write until it has, and what it leaves is looked at before anything else starts.
      await Promise.all(this.#ending);
      await this.#ctx.isolation.rewritten(this.root); // nothing is run against a switch half written
      this.#assertLive();
      await this.#refuseStreams();
      const writes = this.#ctx.isolation.writes(writable);
      let baseline = 0;
      for (const folder of writable) baseline += await this.#baselineOf(folder);
      const holds = await folderBytesAsync(writable, this.#controller.signal);
      const before = await snapshot(writable);
      this.#assertLive();
      // From this test to the start nothing is waited for: no write of NEXUS and no stop can come between.
      if (!this.#ending.size && !this.#ctx.isolation.rewritten(this.root) && this.#ctx.isolation.writes(writable) === writes) {
        this.#assertNotMixed(); // the switch waited for above may have left it so
        return this.#launch(args, kind, summary, extraEnv, { writable, baseline, holds, before });
      }
      if (look >= MAX_LOOKS) this.#refuse("LIMIT_REACHED", "the run's folders kept changing while they were measured, so their size is not known and no program was started");
    }
  }

  /**
   * Starts a program of the agent and opens its record. It reads its own folder and home, writes only what is named here,
   * and has no network: what it serves and reaches on 127.0.0.1 goes over the pipes it is given, to this run only.
   */
  #launch(args: string[], kind: "command" | "server", summary: string, extraEnv: Record<string, string>,
    measured: { writable: string[]; baseline: number; holds: number; before: Snapshot | null }): Started {
    const limits = this.#ctx.limitsFor(this.owner);
    const record = this.#ctx.ledger.begin(this.who, "process", summary);
    let launched: Launched;
    try {
      const control = join(this.#runDir, "control"); // for the backend's reports: the program is never given it
      mkdirSync(control, { recursive: true });
      launched = this.#ctx.isolation.start({
        args, cwd: this.root,
        // A copy inside the project must not find the project's repository above it.
        env: { ...baseEnv(this.#home), ...(this.#storage === null ? {} : { GIT_CEILING_DIRECTORIES: this.#runDir }), ...extraEnv },
        folders: { read: [this.root, this.#home], write: measured.writable },
        diskBaseline: measured.baseline,
        network: programGrant({ reserved: this.#ctx.reserved() }),
        limits, owner: this.owner, kind,
        timeoutMs: kind === "command" ? Math.min(this.#ctx.commandTimeoutMs, limits.durationMs) : limits.durationMs,
        signal: this.#controller.signal, reportPath: join(control, `${record}.json`),
      }, this.#ctx.policy(), measured.holds);
    } catch (e) {
      this.#ctx.ledger.finish(record, e instanceof NexusError ? e.code : "spawn-failed");
      throw e;
    }
    // Under what it runs is recorded now, so that a record NEXUS never gets to finish still says it.
    this.#ctx.ledger.setUsage(record, { backend: launched.backend, enforces: launched.enforces, limits, wallMs: 0, outputBytes: 0 });
    if (launched.direct) this.#ctx.ledger.setPid(record, launched.handle.pid);
    const recorded = launched.worker.then((pid) => this.#ctx.ledger.setPid(record, pid)).catch(() => undefined);
    void this.#track(recorded);
    this.#programs.add(launched.handle);
    void launched.handle.done.then(() => this.#programs.delete(launched.handle));
    const disk: DiskHeld = { writable: measured.writable, ceiling: measured.baseline + limits.diskMb * 1024 * 1024, before: measured.before };
    return { handle: launched.handle, record, launched, recorded, disk, channel: this.#attach(launched.handle, kind) };
  }

  /**
   * After a program that was ended for the disk limit, or found past it at its end, and before its result is given: what is
   * over is put on record and the run starts nothing more. NEXUS removes and shortens nothing: what is new or grown may be
   * what the owner or another run saved meanwhile.
   */
  async #overran(disk: DiskHeld, usage: RunUsage, streams: string[]): Promise<void> {
    const over = await folderBytesAsync(disk.writable) > disk.ceiling;
    // Ended for what it had written in all, with the folders within the limit: nothing is over.
    if (!over && !usage.streamsOver) return;
    this.#overLimit = true;
    const note = (what: string): void => this.#ctx.ledger.note(this.who, "cleanup",
      `the run's folders are more than ${usage.limits.diskMb} MB larger than before; NEXUS removed and shortened nothing: what is over in the workspace stays until you remove it, the temporary folder goes with the run. ${what}`, "failed");
    const size = (bytes: number): string => bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${Math.round(bytes / 1048576)} MB`;
    const listed = (items: string[], of = items.length): string => items.slice(0, 5).join(", ") + (of > 5 ? ` and ${of - 5} more` : "");
    if (usage.streamsOver) note(`${usage.streamsOver} named data streams are in them: ${listed(streams, usage.streamsOver)}`);
    const added = disk.before ? await addedSince(disk.writable, disk.before) : null;
    if (!added) return note("Which files are new or grown could not be told.");
    if (!added.length) return;
    const named = added.map((file) => {
      const [folder, under] = disk.writable.includes(this.root) && file.path.startsWith(this.root) ? [this.root, ""] : [this.#home, "temporary folder/"];
      return `${under}${relative(folder, file.path).replaceAll("\\", "/")} (${file.fresh ? "new," : "grew by"} ${size(file.bytes)})`;
    });
    note(`New or grown since a program started, which may include files you or another run saved: ${listed(named)}`);
  }

  /** The run's end of the two pipes a program was started with. A program that breaks its rules is ended. */
  #attach(handle: ProcessHandle, kind: "command" | "server"): ProgramChannel | undefined {
    if (!handle.toChild || !handle.fromChild) return undefined;
    const channel = this.#gateway.attach({ toProgram: handle.toChild, fromProgram: handle.fromChild }, kind, (why) => {
      void handle.terminate(`it broke the rules of its channel to NEXUS: ${why}`).catch(() => undefined);
      try { this.#ctx.ledger.note(this.who, "refusal", `a program was ended: ${why} on its channel to NEXUS`, "CHANNEL_REFUSED"); }
      catch { /* the program is ended all the same */ }
    });
    void handle.done.then(() => channel.close());
    return channel;
  }

  /** Starts one of NEXUS's own tools for this run, and opens its record. */
  #start(spec: ProcessSpec, summary: string): Started {
    const record = this.#ctx.ledger.begin(this.who, "process", summary);
    let handle: ProcessHandle;
    try { handle = this.#ctx.supervisor.start(spec); }
    catch (e) {
      this.#ctx.ledger.finish(record, e instanceof NexusError ? e.code : "spawn-failed");
      throw e;
    }
    this.#ctx.ledger.setPid(record, handle.pid);
    return { handle, record };
  }

  /** Waits for a process, closes its record and keeps its output. */
  async #finished(started: Started, summary: string, kind: "command" | "diff" = "command"): Promise<CommandResult> {
    let r = await started.handle.done;
    let usage: RunUsage | undefined;
    if (started.launched) {
      const end = await started.launched.done;
      await started.recorded;
      usage = end.usage;
      r = end.result; // as the run sees it: a limit found only after the end still counts
      started.notStarted = end.notStarted;
      // The names are for the note; the process record keeps their number only.
      const { streams = [], ...measure } = usage;
      usage = measure;
      if (started.disk && usage.endedBy === "disk") {
        const looking = this.#overran(started.disk, usage, streams).catch((e: unknown) => {
          this.#overLimit = true;
          this.#ctx.ledger.note(this.who, "cleanup", `the run's folders could not be looked at after a program passed the disk limit: ${(e as NodeJS.ErrnoException).code ?? "error"}`, "failed");
        });
        this.#isEnding(looking); // no further program is measured while this goes on
        await looking;
      }
    }
    if (started.channel) {
      started.channel.close();
      if (usage) usage = { ...usage, ...started.channel.stats };
    }
    const outcome: CommandResult["outcome"] =
      r.outcome === "exited" ? (r.exitCode === 0 ? "succeeded" : "failed")
        : r.outcome === "timeout" ? "timeout" : r.outcome === "spawn-failed" || r.outcome === "limit" ? "failed" : "cancelled";
    if (usage) this.#ctx.ledger.setUsage(started.record, usage);
    this.#ctx.ledger.finish(started.record, started.notStarted === undefined ? outcome : "ISOLATION_UNAVAILABLE");
    if (started.notStarted !== undefined) this.#ctx.ledger.note(this.who, "refusal", `the program was not started: ${started.notStarted}`, "ISOLATION_UNAVAILABLE");
    this.#ctx.evidenceStore.save(this.owner.projectId, this.owner.runId, kind, summary,
      `${summary}\noutcome: ${outcome}, exit code ${r.exitCode}${r.truncated ? ", output truncated" : ""}\n` +
      (usage ? `isolation: ${usage.backend}${usage.endedBy ? `, ended by the ${usage.endedBy} limit` : ""}\n` : "") +
      (usage?.diskControl ? `disk limit: not a quota; held by ${usage.diskControl.watch}${usage.diskControl.stoppedBy ? `, ended after the writing by ${usage.diskControl.stoppedBy}` : ""}\n` : "") +
      `--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}${r.reason ? `\n--- ${r.reason}` : ""}\n`);
    return { outcome, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, durationMs: r.durationMs };
  }

  /** The session does not finish closing while `work` is unfinished. */
  #track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(() => undefined, () => undefined);
    this.#pending.add(settled);
    void settled.then(() => this.#pending.delete(settled));
    return work;
  }

  async #baselineOf(folder: string, most?: number): Promise<number> {
    const known = this.#diskBaselines.get(folder);
    if (known !== undefined) return known;
    const bytes = await folderBytesAsync([folder], this.#controller.signal, most);
    if (bytes < Number.MAX_SAFE_INTEGER) this.#diskBaselines.set(folder, bytes);
    return bytes;
  }

  async run(command: Command): Promise<CommandResult> {
    this.#assertLive();
    const tool: unknown = command?.tool;
    if (tool !== "node-test" && tool !== "node-script") this.#refuse("COMMAND_REFUSED", "there is no such tool");
    this.#requireTerminal(command.tool === "node-test" ? "verify" : "develop", `run ${command.tool}`);
    const args = this.#checked(() => command.tool === "node-test" ? testArgs(this.root, command.files) : scriptArgs(this.root, command));
    const what = command.tool === "node-test" ? (command.files ?? []).join(" ") : [command.script, ...(command.args ?? [])].join(" ");
    const summary = `${command.tool} ${what}`.trim();
    const { ended } = await this.#startNext(args, "command", summary, {}, (started) => ({
      ended: this.#track(this.#finished(started, summary).then(async (result) => {
        if (started.notStarted !== undefined) throw new NexusError("ISOLATION_UNAVAILABLE", `the program was not started: ${started.notStarted}`);
        if (this.#state === "open") await this.#refuseStreams();
        return result;
      })),
    }));
    return ended;
  }

  async startServer(command: ServerCommand): Promise<ServerHandle> {
    this.#assertLive();
    this.#requireTerminal("verify", "start a server");
    const args = this.#checked(() => scriptArgs(this.root, { script: command?.script, args: command?.args }));
    const summary = `server ${[command.script, ...(command.args ?? [])].join(" ")}`;
    const { up } = await this.#startNext(args, "server", summary, { PORT: "0", HOST: "127.0.0.1" }, (started) => ({ up: this.#track(this.#serve(started, summary)) }));
    return up;
  }

  /** Waits for a server that has been started to announce its port, and gives the run that port if NEXUS serves it there. */
  async #serve(started: Started, summary: string): Promise<ServerHandle> {
    let origin: string | null = null;
    let over = false;
    const ended = this.#track(this.#finished(started, summary).finally(() => {
      over = true;
      if (origin !== null && this.#origins.get(origin) === started.channel) this.#origins.delete(origin);
    }).then(async () => {
      // What the server left behind is looked at once it can write no more. The refusal is recorded as it is made.
      if (this.#state === "open") await this.#refuseStreams().catch(() => undefined);
    }));
    const stop = async (): Promise<void> => {
      started.channel?.close(); // nothing more is served from this moment; the port stays the run's
      this.#isEnding(ended);
      await started.handle.terminate("the server was stopped");
      await ended;
    };
    let port: number;
    try { port = await this.#announcedPort(started.handle); }
    catch (e) {
      await stop();
      this.#assertLive();
      if (started.notStarted !== undefined) throw new NexusError("ISOLATION_UNAVAILABLE", `the program was not started: ${started.notStarted}`);
      throw e;
    }
    // A process being ended can still deliver its address, and one that has ended serves nothing.
    if (this.#state !== "open") { await stop(); this.#assertLive(); }
    if (over) throw new NexusError("SERVER_FAILED", "the server ended as soon as it had announced its address");
    if (this.#ctx.reserved().includes(port)) {
      await stop();
      return this.#refuse("ORIGIN_REFUSED", `the server announced port ${port}, which is reserved`);
    }
    // Announcing a port is not serving it: a browser is sent only where NEXUS itself listens for this program.
    const serves = started.channel !== undefined && await started.channel.servingSoon(port);
    if (this.#state !== "open") { await stop(); this.#assertLive(); }
    if (over) throw new NexusError("SERVER_FAILED", "the server ended as soon as it had announced its address");
    if (!serves) {
      await stop();
      return this.#refuse("ORIGIN_REFUSED", `the server announced port ${port} but is not listening on it itself, on 127.0.0.1`);
    }
    origin = `http://127.0.0.1:${port}`;
    this.#origins.set(origin, started.channel as ProgramChannel);
    return { origin, stop };
  }

  /** Until `ended`, a server can still write: the next program's start waits for it. */
  #isEnding(ended: Promise<void>): void {
    const last = ended.catch(() => undefined);
    this.#ending.add(last);
    void last.then(() => this.#ending.delete(last));
  }

  /** Whether NEXUS listens at this address for a server of this run that is running. */
  #serves(origin: string): boolean {
    return this.#state === "open" && this.#origins.get(origin)?.serving(Number(new URL(origin).port)) === true;
  }

  /** The port of the first loopback origin the server prints. */
  #announcedPort(handle: ProcessHandle): Promise<number> {
    return new Promise((resolve, reject) => {
      let done = false;
      const settle = (finish: () => void): void => { if (!done) { done = true; clearTimeout(timer); finish(); } };
      const fail = (why: string): void => settle(() => reject(new NexusError("SERVER_FAILED", why)));
      const timer = setTimeout(() => fail(`the server did not announce http://127.0.0.1:<port> within ${this.#ctx.serverStartTimeoutMs} ms`), this.#ctx.serverStartTimeoutMs);
      handle.onOutput((stdout) => {
        if (done) return;
        // The digits must be followed by something, or half a port could be read from a partial write.
        for (const match of stdout.matchAll(/http:\/\/127\.0\.0\.1:(\d+)(?=\D)/g)) {
          const port = Number(match[1]);
          if (port > 0 && port <= 65_535) { settle(() => resolve(port)); return; }
        }
      });
      void handle.done.then((r) => fail(`the server ended before announcing its address: ${(r.stderr || r.reason || `exit code ${r.exitCode}`).slice(-800)}`));
    });
  }

  async git(op: GitOp): Promise<CommandResult> {
    this.#assertLive();
    this.#requireTerminal("verify", "use git");
    const read = GIT_READ_OPS.includes(op?.op);
    const { terminal, workspace } = this.permissions;
    if (!read) this.#require(terminal === "develop" && workspace === "write", "change the repository");
    // NEXUS's git tools keep a repository of NEXUS's own and can carry a branch back into the workspace. A folder the owner selected has its
    // own version control, which stays the owner's: nothing is committed or switched for it here.
    if (!read && this.#selected) this.#refuse("COMMAND_REFUSED", `NEXUS's own git tools do not ${op.op} in a project folder you selected: its version control is yours, and NEXUS leaves it as it is`);
    const folders: GitFolders = {
      gitDir: join(this.#ctx.root, "git", `${this.owner.projectId}.git`),
      worktrees: join(this.#ctx.root, "worktrees", this.owner.projectId),
      workTree: join(this.#runDir, "git-tree"), // a private copy of the workspace; no agent process can write it
      home: join(this.#runDir, "git-home"), // not the run home, which the run's own processes can write
      empty: join(this.#runDir, "git-home", "empty"),
      ceiling: this.#ctx.root,
    };
    const steps = this.#checked(() => gitSteps(op, folders));
    const git = this.#ctx.git;
    if (!git || !existsSync(git)) return this.#refuse("COMMAND_REFUSED", "git was not found on this computer");
    mkdirSync(folders.empty, { recursive: true });
    mkdirSync(folders.worktrees, { recursive: true });
    const named = "name" in op ? ` ${op.name}` : "";
    const summary = `git ${op.op}${named}`;
    const project = this.owner.projectId.toLowerCase(); // Windows folder names ignore case
    const turn = (this.#ctx.gitTurns.get(project) ?? Promise.resolve()).then(async () => {
      this.#assertLive();
      if (!read) this.#assertNotMixed();
      const tree = folders.workTree;
      const step = async (args: string[], back = false): Promise<CommandResult> => {
        if (!back) this.#assertLive(); // the way back of a switch runs after the run's end too, under its own time limit
        const locks = new Set(lockFiles(folders.gitDir));
        const started = this.#start({
          executable: git, args: gitArgs(folders, args), cwd: tree, env: gitEnv(folders, read), owner: this.owner, kind: "tool",
          timeoutMs: this.#ctx.commandTimeoutMs, signal: back ? undefined : this.#controller.signal,
        }, summary);
        const result = await this.#finished(started, summary, op.op === "diff" ? "diff" : "command");
        // Ended by NEXUS, git takes none of its locks away again, and every later commit and switch would fail on them.
        if (result.outcome === "cancelled" || result.outcome === "timeout") this.#afterCutOff(folders, op, lockFiles(folders.gitDir).filter((lock) => !locks.has(lock)));
        return result;
      };
      const goBack = (): Promise<CommandResult> => step(["switch", "--no-guess", "-"], true);
      const head = (): string => {
        try { return readFileSync(join(folders.gitDir, "HEAD"), "utf8").trim().replace(/^ref: refs\/heads\//, ""); }
        catch { return ""; }
      };
      let intent: string | null = null; // the record of a switch, from before git moves HEAD until the workspace shows it
      // How the record of a switch ends: "interrupted" leaves git to be put back before the next operation, "mixed" blocks.
      const ended = { as: "failed" };
      try {
        if (op.op === "commit" || op.op === "worktree-add") await this.#holdHistory([folders.gitDir, folders.worktrees]);
        await this.#inspectAsync();
        await this.#copyForGit(tree);
        await this.#settleSwitches(step, folders, read);
        const before = op.op === "switch" ? await fileHashesAsync(tree, this.#controller.signal) : null;
        const left = before ? head() : "";
        if (op.op === "switch") intent = this.#ctx.ledger.begin(this.who, "branch-switch", `branch switch from ${left} to ${op.name}`);
        let result: CommandResult | null = null;
        for (const args of steps) {
          result = await step(args);
          if (result.outcome !== "succeeded") break;
        }
        // Switching is the one operation that changes files: carry its changes, and only those, to the workspace.
        if (before && result?.outcome === "succeeded") {
          await this.#carry(before, tree, intent as string, { from: left, to: (op as { name: string }).name }, ended, goBack);
          ended.as = "done";
        }
        // The run's end or the time limit can fall after git has moved HEAD: nothing is written to the workspace then, so
        // git goes back to the branch the workspace shows.
        else if (before && head() !== left) {
          const returned = (await goBack().catch(() => null))?.outcome === "succeeded";
          if (!returned) ended.as = "interrupted";
          this.#ctx.ledger.note(this.who, "cleanup", `the switch was cut off after git had switched: git ${returned ? "was switched back" : "could not be switched back and is on another branch than the workspace shows"}`, returned ? "done" : "failed");
        }
        return result as CommandResult;
      } catch (e) {
        return this.#endedBy(e);
      } finally {
        if (intent !== null) {
          this.#ctx.ledger.finish(intent, ended.as);
          if (ended.as !== "mixed" && ended.as !== "interrupted") forgetSwitch(this.#ctx.root, intent);
        }
        await removeFolderAsync(tree);
      }
    });
    this.#ctx.gitTurns.set(project, turn.catch(() => undefined));
    return this.#track(turn);
  }

  /** After a git that NEXUS ended: takes away what it left that would stop the next one, and says so. */
  #afterCutOff(folders: GitFolders, op: GitOp, locks: string[]): void {
    try {
      // Another NEXUS at work on the same repository may own what appeared: then nothing is touched.
      if (gitAtWork(this.#ctx.root, this.#ctx.ledger, this.owner.projectId)) return;
      for (const { summary, outcome } of lockNotes(removeLocks(folders.gitDir, locks))) this.#ctx.ledger.note(this.who, "cleanup", summary, outcome);
      const aside = op.op === "worktree-add" ? setAsideHalfMade(folders.gitDir, folders.worktrees, op.name) : null;
      if (op.op === "worktree-add" && aside !== null) this.#ctx.ledger.note(this.who, "cleanup", halfMadeNote(`git was ended while it was making the worktree ${op.name}`, aside), "done");
    } catch (e) {
      this.#ctx.ledger.note(this.who, "cleanup", `what an ended git left could not be removed: ${(e as NodeJS.ErrnoException).code ?? "error"}`, "failed");
    }
  }

  /**
   * A switch that never finished left git, or the workspace, to be settled before git is used again. Git goes back to the
   * branch the workspace shows, or on to it, without any file of the workspace being written. A workspace holding both
   * branches is the owner's to decide (ExecutionHost.resolveSwitch): until then nothing is changed in the repository.
   */
  async #settleSwitches(step: (args: string[], back?: boolean) => Promise<CommandResult>, folders: GitFolders, read: boolean): Promise<void> {
    for (const found of openSwitches(this.#ctx.ledger, this.owner.projectId)) {
      const { record, from, to } = found;
      let branch = found.keep ?? (found.writing ? null : from);
      if (branch === null) {
        const plan = loadSwitch(this.#ctx.root, record.id);
        const side = plan === null ? "mixed" : (await compareWithSwitch(this.root, plan, keptFolder(this.#ctx.root, this.owner.projectId))).side;
        if (side === "mixed" || record.outcome === "mixed") {
          if (record.outcome !== "mixed") { this.#ctx.ledger.settle(record.id, "mixed"); this.#ctx.mixed(this.owner.projectId); }
          if (read) continue;
          this.#refuse("COMMAND_REFUSED", `an earlier switch from ${from} to ${to} never finished and the workspace holds files of both: the owner chooses which branch to keep it on`);
        }
        branch = side === "from" ? from : to;
      }
      this.#checked(() => gitSteps({ op: "switch", name: branch }, folders)); // the name is one NEXUS accepts
      for (const args of [["symbolic-ref", "HEAD", `refs/heads/${branch}`], ["read-tree", "HEAD"]]) {
        if ((await step(args, true)).outcome !== "succeeded") this.#refuse("COMMAND_REFUSED", `an earlier switch from ${from} to ${to} never finished, and the repository could not be put on ${branch}`);
      }
      this.#ctx.ledger.note(this.who, "cleanup", `an earlier switch from ${from} to ${to} never finished: git is on ${branch}`, "done");
      this.#ctx.ledger.settle(record.id, "settled");
      forgetSwitch(this.#ctx.root, record.id);
    }
  }

  /**
   * Carries what git changed in its copy to the workspace, or goes back to the branch the workspace still shows. The plan is
   * read off the event loop, so it is read again when NEXUS wrote to the workspace meanwhile; writing it begins in the same
   * turn of the event loop as that was last seen not to have happened, and from then NEXUS writes nothing else there until
   * it is done. Once git has switched, the run's end does not stop this: the repository and the workspace would be left
   * telling different things. The switch is on record from before git moved HEAD (`intent`), and the record says from
   * before the first file that files are being written, so that a NEXUS which ends in between or in the middle says which
   * when it next recovers.
   */
  async #carry(before: Map<string, string>, tree: string, intent: string, names: { from: string; to: string }, ended: { as: string }, goBack: () => Promise<CommandResult>): Promise<void> {
    /** Puts git back on the branch it left, and says so on the record when it cannot. */
    const back = async (): Promise<boolean> => {
      const done = (await goBack().catch(() => null))?.outcome === "succeeded";
      if (!done) this.#ctx.ledger.note(this.who, "cleanup", "the repository could not be switched back: it is on another branch than the workspace shows", "failed");
      return done;
    };
    let conflicts: string[] = [];
    try {
      for (let look = 1; ; look++) {
        const writes = this.#ctx.isolation.writes([this.root]);
        const changes = await planChanges(before, tree, this.root, keptFolder(this.#ctx.root, this.owner.projectId));
        const still = this.#ctx.isolation.writes([this.root]) === writes;
        if (still && changes.conflicts.length === 0) {
          // The disk limit needs nothing adjusted: every program is held against the folders' first size, whatever git moved.
          const written = this.#ctx.isolation.rewriting(this.root);
          try {
            // Kept before the first file is written, so that a NEXUS which ends in the middle can compare.
            saveSwitch(this.#ctx.root, intent, { ...names, token: changes.token, ...changes.plan });
            this.#ctx.ledger.extend(intent, SWITCH_WRITING);
            await changes.applyAsync();
          } catch (e) {
            // Said before anything of NEXUS's may write or start again (`written`).
            if (e instanceof PartlyWritten && e.left.length) {
              this.#ctx.ledger.finish(intent, "mixed");
              this.#ctx.mixed(this.owner.projectId);
            }
            throw e;
          } finally { written(); }
          return;
        }
        if (still || look >= MAX_LOOKS) { conflicts = changes.conflicts; break; }
      }
    } catch (e) {
      // A file held by another program, say. The reason carries the code alone: the error's own text names NEXUS's folders.
      const left = e instanceof PartlyWritten ? e.left : [];
      const changed = e instanceof PartlyWritten ? e.changed : [];
      const returned = await back();
      // Files of both branches, or git on a branch the workspace does not show: nothing more until that is settled.
      if (left.length) ended.as = "mixed";
      else if (!returned) ended.as = "interrupted";
      if (left.length) this.#ctx.ledger.note(this.who, "cleanup", `a branch switch failed partway and these files could not be put back: ${left.slice(0, 5).join(", ")}`, "failed");
      const state = !returned ? "and the repository could not be switched back" : left.length ? `and these files could not be put back: ${left.slice(0, 5).join(", ")}` : "so nothing was switched";
      const code = (e as NodeJS.ErrnoException).code ?? "error";
      const names = changed.slice(0, 5).join(", ");
      const cause = code === "EBUSY" && changed.length ? `a program has it open, so it is not replaced; close it and switch again: ${names}`
        : changed.length ? `it was changed while NEXUS was writing: ${names}`
          : code === "EKEPTAWAY" ? "the folder that keeps replaced files, under switch-kept beside the workspaces, cannot be used"
          : code === "EKEPTFULL" ? `the files earlier switches replaced fill this project's folder under switch-kept, beside the workspaces: move or remove what you do not need there`
            : code;
      this.#refuse("COMMAND_REFUSED", `the switch could not be carried over to the workspace (${cause}), ${state}`);
    }
    const returned = await back();
    if (!returned) ended.as = "interrupted";
    const why = conflicts.length ? `: ${conflicts.slice(0, 5).join(", ")}` : "";
    this.#refuse("COMMAND_REFUSED", `the workspace changed while git was switching, ${returned ? "so nothing was switched" : "and the repository could not be switched back"}${why}`);
  }

  /**
   * What git keeps lies outside the folders a program's disk limit counts, so what a run adds to it is held to the same
   * figure by itself, looked at before each operation that adds: the one that goes past is not undone, and a later run has
   * its own allowance. An old project's history holds far more files than a program's folders may, so it is counted to a
   * higher number of entries; one that cannot be counted at all is said to be that, and nothing is added to it.
   */
  async #holdHistory(folders: string[]): Promise<void> {
    let added = 0;
    for (const folder of folders) {
      const before = await this.#baselineOf(folder, HISTORY_ENTRIES);
      const now = await folderBytesAsync([folder], this.#controller.signal, HISTORY_ENTRIES);
      if (before >= Number.MAX_SAFE_INTEGER || now >= Number.MAX_SAFE_INTEGER) {
        this.#refuse("LIMIT_REACHED", `the project's git history or worktrees cannot be counted (more than ${HISTORY_ENTRIES} entries, nested too deep, or held by another program), so what this run adds to them is not known and nothing more is added`);
      }
      added += now - before;
    }
    const { diskMb } = this.#ctx.limitsFor(this.owner);
    if (added > diskMb * 1024 * 1024) this.#refuse("LIMIT_REACHED", `the project's git history and worktrees have grown by more than ${diskMb} MB in this run, so nothing more is added to them`);
  }

  /** The workspace as git is to see it. The copy is inspected, not the original: nothing can change it afterwards. */
  async #copyForGit(tree: string): Promise<void> {
    try {
      await removeFolderAsync(tree);
      await copyTreeAsync(this.root, tree, this.#controller.signal);
    } catch (e) {
      this.#assertLive();
      this.#refuse("WORKSPACE_REFUSED", `the workspace could not be copied for git: ${(e as Error).message}`);
    }
    this.#accept(await inspectTreeAsync(tree, this.#limits, this.#controller.signal));
  }

  async openBrowser(opts: { headless?: boolean; wait?: boolean } = {}): Promise<BrowserSession> {
    return this.#track(this.#openBrowser(opts));
  }

  async #openBrowser(opts: { headless?: boolean; wait?: boolean }): Promise<BrowserSession> {
    this.#assertLive();
    this.#require(this.permissions.browser, "use a browser");
    this.#assertNotMixed();
    const launcher = this.#ctx.launchBrowser;
    if (!launcher) return this.#refuse("BROWSER_FAILED", "no browser is configured");
    if (this.browsersOpen >= MAX_BROWSERS) this.#refuse("LIMIT_REACHED", `a run has at most ${MAX_BROWSERS} browsers`);
    // Nothing may be awaited between the last look at the limit and the count of this browser as launching.
    for (let limit = this.#ctx.browserLimit(this.owner); limit !== null; limit = this.#ctx.browserLimit(this.owner)) {
      // A run that holds a browser never waits for another: two such runs would wait for each other.
      if (!opts.wait || limit === 0 || this.browsersOpen > 0) this.#refuse("LIMIT_REACHED", `at most ${limit} browser instances may be open at once`);
      await delay(BROWSER_WAIT_MS);
      this.#assertLive();
    }
    const headless = opts.headless !== false;
    const profileDir = join(this.#runDir, `browser-${++this.#browserCount}`);
    const evidenceDir = this.#ctx.evidenceStore.folder(this.owner.projectId, this.owner.runId);
    mkdirSync(profileDir);
    mkdirSync(evidenceDir, { recursive: true });
    const summary = headless ? "headless browser" : "visible browser";
    const record = this.#ctx.ledger.begin(this.who, "browser", summary);
    const signal = this.#controller.signal;
    this.#launching++;
    const launch = (async () => launcher({
      owner: this.owner, profileDir, evidenceDir, executionRoot: this.#ctx.root, ...(this.#storage === null ? {} : { profileRoot: this.#storage }), headless, signal, candidate: () => this.#fingerprint(),
      allowedOrigins: () => [...this.#origins.keys()].filter((origin) => this.#serves(origin)),
      confirmOrigin: async (origin) => this.#serves(origin),
    }))();
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new NexusError("EXECUTION_CANCELLED", "the run ended while the browser was starting"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    let inner: BrowserSession;
    try { inner = await Promise.race([launch, aborted]); }
    catch (e) {
      if (signal.aborted) {
        this.#ctx.ledger.finish(record, "cancelled");
        // A browser that still appears is closed; the session waits for that, but not for ever.
        void this.#track(Promise.race([launch.then((late) => late.close()), delay(LATE_LAUNCH_MS)]));
        this.#assertLive();
      }
      this.#ctx.ledger.finish(record, "BROWSER_FAILED");
      throw new NexusError("BROWSER_FAILED", `the browser could not be started: ${(e as Error).message}`);
    } finally {
      this.#launching--;
      signal.removeEventListener("abort", onAbort);
    }
    if (this.#state !== "open") { // it finished starting as the run ended
      await inner.close().catch(() => undefined);
      this.#ctx.ledger.finish(record, "cancelled");
      this.#assertLive();
    }
    const held = inner.caps;
    if (held) this.#ctx.ledger.describe(record, `${summary}, held by Windows to ${held.memoryMb} MB of memory, ${held.cpuPercent}% of the processors and ${held.processes} processes`);
    const browser: BrowserSession = guardBrowser(inner, {
      allow: () => { this.#assertLive(); this.#require(this.permissions.browser, "use a browser"); this.#assertNotMixed(); },
      adopt: (item) => this.#checked(() => this.#ctx.evidenceStore.adopt(this.owner.projectId, this.owner.runId, item)),
      closed: (failure) => {
        this.#browsers.delete(browser);
        // The session does not finish closing until this has ended too.
        return this.#track((async () => {
          try { await removeFolderAsync(profileDir); }
          catch { /* the run directory is removed at the end of the session, and reported if it cannot be */ }
          this.#ctx.ledger.finish(record, failure ? "failed" : "closed");
        })());
      },
    });
    this.#browsers.add(browser);
    return browser;
  }

  evidence(): EvidenceItem[] {
    this.#assertLive();
    return this.#ctx.evidenceStore.list(this.owner.projectId, this.owner.runId);
  }

  // The end.

  close(): Promise<void> { return this.dispose("closed"); }

  /** Refuses further calls at once; resolves when nothing of the run is left but its records and evidence. */
  dispose(outcome: "closed" | "cancelled" | "failed", reason?: string): Promise<void> {
    if (this.#disposal) return this.#disposal;
    this.#state = outcome;
    this.#detach();
    this.#controller.abort();
    this.#gateway.halt(); // at once: nothing more is carried, whatever still has to be cleared away
    this.#disposal = this.#tearDown(outcome, reason);
    return this.#disposal;
  }

  /**
   * Never rejects: it also runs from an abort signal, where a failure would end NEXUS. A record that cannot be written
   * stays "running" and recovery closes it later.
   */
  async #tearDown(outcome: string, reason: string | undefined): Promise<void> {
    await Promise.resolve(); // the caller has its promise before anything can end
    const attempt = async (step: () => unknown): Promise<void> => { try { await step(); } catch { /* the rest still happens */ } };
    // Each one is waited for, whether or not another fails.
    const closeBrowsers = (): Promise<unknown> => Promise.allSettled([...this.#browsers].map((b) => b.close()));
    // Browsers and processes first: they hold files in the run directory.
    await attempt(closeBrowsers);
    while (this.#pending.size) await Promise.all(this.#pending);
    await attempt(closeBrowsers);
    // No program and no browser of the run is left: its ports are let go.
    await attempt(() => this.#gateway.close());
    // The run folder goes before the labels do: a second name in it for a workspace file would keep that file's label.
    let leftover = "";
    try { await removeFolderAsync(this.#runDir); }
    catch (e) { leftover = (e as Error).message; }
    if (this.#holds) {
      await attempt(async () => {
        const found = await findStreams(this.#ctx.supervisor, this.root, this.owner);
        if (found.length && !this.#streams) this.#ctx.ledger.note(this.who, "refusal", streamProblem(found), "WORKSPACE_REFUSED");
      });
      // No program of this run is left: the workspace is closed to confined programs again, unless another run writes it.
      try { await this.#ctx.isolation.release(this.root, this.owner); }
      catch (e) { await attempt(() => this.#ctx.ledger.note(this.who, "cleanup", `the workspace could not be closed to confined programs: ${(e as Error).message}`, "failed")); }
    }
    await attempt(() => this.#compareWorkspace());
    await attempt(() => {
      if (leftover) this.#ctx.ledger.note(this.who, "cleanup", `the run directory could not be removed: ${leftover}`, "failed");
      if (reason) this.#ctx.ledger.note(this.who, "cleanup", `session stopped: ${reason}`, "stopped");
      this.#ctx.ledger.finish(this.#record, outcome);
    });
    this.#ctx.ended(this);
  }

  async #compareWorkspace(): Promise<void> {
    if (this.#workspaceDigest === null) return;
    let now: string;
    // A workspace that has grown past its limits is not walked to the end: it has changed, whatever it holds.
    try { now = (await inspectTreeAsync(this.#workspace, this.#limits)).length ? "unacceptable" : await digestTreeAsync(this.#workspace); } catch { now = "unreadable"; }
    if (now !== this.#workspaceDigest) {
      this.#ctx.ledger.note(this.who, "workspace-changed", "the implementation workspace changed while this review session was open", "changed");
    }
  }
}
