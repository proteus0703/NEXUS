/**
 * The execution layer's entry point (N20). The host owns the execution root: which folders are workspaces, what each role
 * may do in each project, the sessions in progress, and the record and evidence of everything they did.
 */
import { runAll } from "../cleanup.ts";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findStreams, streamProblem } from "./streams.ts";
import { NexusError } from "../errors.ts";
import type { IsolationBackend } from "../isolation/backend.ts";
import { combineLimits } from "../isolation/limits.ts";
import { Isolation, defaultBackends } from "../isolation/manager.ts";
import { defaultPolicy, strictest } from "../isolation/policy.ts";
import type { BackendId, BackendReport, IsolationPolicy, ResourcePolicy } from "../isolation/types.ts";
import { findGit } from "./discovery.ts";
import { EvidenceStore } from "./evidence.ts";
import { Ledger, newId, type ExecutionRecord, type RecordFilter, type Who } from "./ledger.ts";
import { holdLock, isHeld } from "./liveness.ts";
import { isWithin, relPath, safeId, samePath } from "./paths.ts";
import { checkRestriction, effective, isRole } from "./permissions.ts";
import { recoverWork, type RecoveryReport } from "./recovery.ts";
import { compareWithSwitch, forgetSwitch, keptFolder, loadSwitch } from "./switch-state.ts";
import { mixedSwitch, openSwitches } from "./switches.ts";
import { ProcessSupervisor } from "./process.ts";
import { Session, type SessionContext } from "./session.ts";
import type { BrowserLauncher, EvidenceItem, ExecutionSession, Owner, Role, RolePermissions } from "./types.ts";
import { lookAtFolder } from "./selected.ts";
import { claimDelivery, claimStorage, deliveryFree, ownedName } from "./owned.ts";
import { digestTreeAsync, fileHashesAsync, inspectTree, inspectTreeAsync, isRealFolder, isSelectedRoot, markSelected, unmarkSelected, type TreeLimits } from "./workspace.ts";

export type { ExecutionRecord, RecordFilter, RecordKind } from "./ledger.ts";
export type { RecoveryReport } from "./recovery.ts";

export interface ExecutionHostOptions {
  /** Must lie inside <repo>/var. */
  root: string;
  supervisor?: ProcessSupervisor;
  maxSessionsPerProject?: number;
  commandTimeoutMs?: number;
  serverStartTimeoutMs?: number;
  /** Defaults to the git found on the PATH. */
  gitExecutable?: string;
  /** Without one, no session can open a browser. */
  launchBrowser?: BrowserLauncher;
  /** Ports no server may claim: the NEXUS control plane. */
  reservedPorts?: () => readonly number[];
  maxWorkspaceFiles?: number;
  maxWorkspaceBytes?: number;
  /** The same two limits for a project folder the owner selected, counted without what NEXUS does not look into there. */
  maxSelectedFiles?: number;
  maxSelectedBytes?: number;
  /**
   * The folders where NEXUS keeps its own records (its databases, the provider record, its sign-in data): no folder the owner selects may
   * be one of them, hold one or be inside one. The execution root is always among them.
   */
  protectedFolders?: readonly string[];
  /** The largest file a session reads or writes. */
  maxFileBytes?: number;
  now?: () => Date;
  /** Where programs of agents may run, in order of preference. */
  backends?: IsolationBackend[];
  /** Guarantees demanded on top of this platform's default, which nothing here can weaken. */
  policy?: () => IsolationPolicy;
  /** The limits as the settings stand now. */
  limits?: (owner: Owner) => ResourcePolicy; // an owner with empty ids asks for the whole installation's
}
export interface IsolationStatus {
  backends: BackendReport[];
  policy: IsolationPolicy;
  /** The backend programs run on, or null and why nothing may run. */
  selected: BackendId | null;
  reason: string | null;
}
export interface SessionFilter { projectId?: string; assignmentId?: string; runId?: string }
export interface ActiveSession extends Owner { startedAt: string }

const REPO_VAR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "var");

/** Where the NEXUS program is: no project folder may hold it. */
const PROGRAM_FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SELECTED_APART = "version-control data and installed dependencies (.git, node_modules and the like)";
const hostWho = (projectId: string): Who => ({ projectId, assignmentId: "", runId: "", role: null });

/** The root, resolved, after checking it really is inside <repo>/var; nothing is created outside it. */
function prepareRoot(root: string): string {
  const refuse = (): never => { throw new NexusError("WORKSPACE_REFUSED", `the execution root must lie inside ${REPO_VAR}`); };
  const wanted = resolve(root);
  if (!isWithin(REPO_VAR, wanted) || /[*,]/.test(wanted)) refuse();
  mkdirSync(REPO_VAR, { recursive: true });
  const realVar = realpathSync.native(REPO_VAR);
  let existing = wanted;
  while (!existsSync(existing)) existing = dirname(existing);
  const real = realpathSync.native(existing);
  if (!samePath(real, realVar) && !isWithin(realVar, real)) refuse();
  mkdirSync(wanted, { recursive: true });
  return realpathSync.native(wanted);
}

/** A switch that left the workspace holding files of both branches. */
export interface UnfinishedSwitch { record: string; from: string; to: string; differing: string[]; kept: string[] }

export class ExecutionHost {
  readonly root: string;
  #workspaces: string;
  #limits: TreeLimits;
  #protected: string[];
  #selectedLimits: TreeLimits;
  #ledger: Ledger;
  #lock: { release(): void };
  /** Sessions being opened, so that a stop can reach them. */
  #opening = new Set<{ owner: Who; stopped: boolean }>();
  #sessions = new Map<string, Session>();
  #maxSessions: number;
  #context: SessionContext;
  #evidence: EvidenceStore;
  #isolation: Isolation;
  /** This host's name in the ledger and among the host locks. */
  #instance: string;
  /** Deletions of what a recovery set aside, still under way. */
  #removals = new Set<Promise<void>>();
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(options: ExecutionHostOptions) {
    this.root = prepareRoot(options.root);
    this.#workspaces = join(this.root, "workspaces");
    this.#protected = [this.root, ...(options.protectedFolders ?? []).map((folder) => resolve(folder))];
    for (const name of ["workspaces", "runs", "removing", "evidence", "git", "worktrees", "hosts"]) mkdirSync(join(this.root, name), { recursive: true });
    this.#limits = { maxFiles: options.maxWorkspaceFiles ?? 5000, maxBytes: options.maxWorkspaceBytes ?? 64 * 1024 * 1024, maxDepth: 32 };
    this.#selectedLimits = { maxFiles: options.maxSelectedFiles ?? 50_000, maxBytes: options.maxSelectedBytes ?? 1024 ** 3, maxDepth: 32 };
    const instance = newId("HOST");
    this.#lock = holdLock(join(this.root, "hosts", `${instance}.lock`));
    this.#ledger = new Ledger(join(this.root, "execution.db"), instance, options.now ?? (() => new Date()));
    this.#maxSessions = options.maxSessionsPerProject ?? 4;
    this.#evidence = new EvidenceStore(this.root, this.#ledger);
    const supervisor = options.supervisor ?? new ProcessSupervisor();
    this.#isolation = new Isolation(supervisor, options.backends ?? defaultBackends(),
      (owner, what) => { if (!this.#closed) this.#ledger.note(owner, "cleanup", what, "done"); }, {
        opened: (folder) => this.#ledger.folderOpened(folder),
        closed: (folder) => this.#ledger.folderClosed(folder),
      });
    this.#instance = instance;
    // The folders the owner selected are remembered in the ledger, by their path: they are told apart from NEXUS's own by where they are.
    for (const w of this.#ledger.workspaces()) if (!isWithin(this.#workspaces, w.path)) this.#mark(w.path);
    const demanded = options.policy ?? (() => ({}));
    this.#context = {
      root: this.root,
      storage: (workspace: string) => this.#claimStorage(workspace),
      ledger: this.#ledger,
      supervisor,
      isolation: this.#isolation,
      policy: () => strictest(defaultPolicy(), demanded()),
      limitsFor: options.limits ?? (() => combineLimits({})),
      browserLimit: (owner) => this.#browserLimit(owner),
      evidenceStore: this.#evidence,
      limits: this.#limits,
      limitsOf: (workspace) => this.#limitsOf(workspace),
      commandTimeoutMs: options.commandTimeoutMs ?? 120_000,
      serverStartTimeoutMs: options.serverStartTimeoutMs ?? 15_000,
      reserved: options.reservedPorts ?? (() => []),
      launchBrowser: options.launchBrowser,
      git: options.gitExecutable ?? findGit(),
      gitTurns: new Map(),
      maxFileBytes: options.maxFileBytes ?? 4 * 1024 * 1024,
      permissions: (o) => effective(o.role, this.#ledger.restriction(o.projectId, o.role)),
      ended: (session) => { this.#sessions.delete(session.owner.runId.toLowerCase()); },
      mixed: (projectId) => { for (const s of this.#sessions.values()) if (s.owner.projectId === projectId) s.holdForMixed(); },
    };
  }

  #assertOpen(): void {
    if (this.#closed) throw new NexusError("SESSION_CLOSED", "the execution host is closed");
  }

  #refuse(who: Who, code: string, message: string): never {
    this.#ledger.note(who, "refusal", message, code);
    throw new NexusError(code, message);
  }

  // Workspaces.

  /**
   * Why `path` is not even looked at. Nothing outside root/workspaces is read, but for a folder the owner selected for a project
   * (registerSelectedWorkspace), which is on the record under that project.
   */
  #outside(path: string): string[] | null {
    if (isAbsolute(path) && isWithin(this.#workspaces, path)) return null;
    if (isAbsolute(path) && this.#isSelectedPath(path)) return null;
    return [`${path} is not a folder under ${this.#workspaces}, and not a project folder you selected`];
  }

  #isSelectedPath(path: string): boolean {
    return isSelectedRoot(path) && this.#ledger.workspaces().some((w) => samePath(w.path, path));
  }

  #limitsOf(path: string): TreeLimits { return isSelectedRoot(path) ? this.#selectedLimits : this.#limits; }

  /** A selected folder that is not there any more is said to be so in the owner's words: a missing drive, a moved folder. */
  #gone(path: string): string[] | null {
    if (!isSelectedRoot(path)) return null;
    const look = lookAtFolder(path);
    return look.ok ? null : [look.message];
  }

  /** Problems with `path` as a workspace. */
  #folderProblems(path: string): string[] {
    return this.#outside(path) ?? this.#gone(path) ?? inspectTree(resolve(path), this.#limitsOf(path));
  }

  /** The same, off the event loop. */
  async #folderProblemsAsync(path: string): Promise<string[]> {
    return this.#outside(path) ?? this.#gone(path) ?? await inspectTreeAsync(resolve(path), this.#limitsOf(path));
  }

  /** Whether the project works in a folder the owner selected, outside NEXUS's own. */
  isSelected(projectId: string): boolean {
    this.#assertOpen();
    const folder = this.#ledger.workspace(projectId);
    return folder !== null && !isWithin(this.#workspaces, folder);
  }

  /**
   * Why a folder at `path` may not be among NEXUS's own records: it is one of the folders NEXUS keeps them in, holds one, or is inside
   * one. Null when it is apart from all of them. Judged from where the path is; the folder need not be there.
   */
  protectedProblem(path: string): string | null {
    const folder = resolve(path);
    const hit = this.#protected.find((kept) => samePath(folder, kept) || isWithin(kept, folder) || isWithin(folder, kept));
    return hit === undefined ? null : `${folder} is, holds or is inside the folder where NEXUS keeps its own records (${hit}). Choose a folder apart from it.`;
  }

  /**
   * Why `path` cannot be a project folder the owner selects, from where it is alone: among NEXUS's records, holding the NEXUS program, or
   * overlapping another project's folder. Null when its place is acceptable. The folder need not be there yet, so that the place of a new
   * folder is judged before it is made. One of NEXUS's own workspace folders is not selected by its path: it is chosen from the list.
   */
  placeProblem(path: string): string | null {
    this.#assertOpen();
    const folder = resolve(path);
    if (isWithin(this.#workspaces, folder)) return `${folder} is one of NEXUS's own workspace folders: choose it from the listed folders instead`;
    const kept = this.protectedProblem(folder);
    if (kept !== null) return kept;
    if (samePath(folder, PROGRAM_FOLDER) || isWithin(folder, PROGRAM_FOLDER)) return `${folder} holds the NEXUS program itself. Choose the folder of the project you want worked on.`;
    if (this.#overlapping(folder)) return `${folder} is, holds or is inside the folder of another project. Two projects cannot work in the same files.`;
    return null;
  }

  /**
   * Gives a project a folder the owner selected, anywhere on this computer, and uses it where it is: nothing is copied, moved, created
   * or written in it. It has to be a real folder that can be read, apart from NEXUS's own folders and from every other project's, and it
   * has to pass the inspection every workspace passes, counted without its version-control data and installed dependencies. Refused
   * with the reason otherwise; no other folder is ever used in its place.
   */
  async registerSelectedWorkspace(projectId: string, path: string): Promise<string> {
    this.#assertOpen();
    safeId(projectId, "project id");
    const who = hostWho(projectId);
    const look = lookAtFolder(path);
    if (!look.ok) return this.#refuse(who, look.code, look.message);
    const folder = look.path;
    const place = this.placeProblem(folder);
    if (place !== null) return this.#refuse(who, "WORKSPACE_REFUSED", place);
    // Marked before it is looked at, so that the look passes over what NEXUS does not look into; unmarked again if it is not taken.
    const marked = !isSelectedRoot(folder);
    this.#mark(folder);
    try {
      let problems = await inspectTreeAsync(folder, this.#selectedLimits);
      if (!problems.length) {
        const found = await findStreams(this.#context.supervisor, folder, { ...who, role: "implementer" });
        if (found.length) problems = [`${streamProblem(found)} (in PowerShell, Unblock-File takes away the mark of a download, and Remove-Item -Stream any other)`];
      }
      this.#assertOpen();
      if (problems.length) this.#refuse(who, "WORKSPACE_REFUSED", `${folder} cannot be used as it is: ${problems.join("; ")}. Counted without ${SELECTED_APART}, which NEXUS does not look into.`);
      this.#claim(projectId);
      this.#ledger.addWorkspace(projectId, folder);
      this.#ledger.note(who, "registration", `selected folder ${folder}`, "registered");
      return folder;
    } catch (e) {
      if (marked) unmarkSelected(folder);
      throw e;
    }
  }

  #overlapping(path: string): boolean {
    return this.#ledger.workspaces().some((w) => samePath(w.path, path) || isWithin(w.path, path) || isWithin(path, w.path));
  }

  #claim(projectId: string): void {
    if (this.#ledger.workspace(projectId) !== null) this.#refuse(hostWho(projectId), "WORKSPACE_REFUSED", `project ${projectId} already has a workspace`);
    if (!this.#ledger.claimProject(projectId)) {
      this.#refuse(hostWho(projectId), "WORKSPACE_REFUSED", `another project id differs from ${projectId} only in case`);
    }
  }

  inspectWorkspace(path: string): { ok: boolean; problems: string[] } {
    this.#assertOpen();
    const problems = this.#folderProblems(path);
    return { ok: problems.length === 0, problems };
  }

  registerWorkspace(projectId: string, path: string): string {
    this.#assertOpen();
    safeId(projectId, "project id");
    return this.#register(hostWho(projectId), path, this.#folderProblems(path));
  }

  /**
   * As `registerWorkspace`, and looks for named data streams too, which downloaded folders often carry: registered with
   * them, a folder would have every session refused. The folder is examined off the event loop.
   */
  async registerCheckedWorkspace(projectId: string, path: string): Promise<string> {
    this.#assertOpen();
    safeId(projectId, "project id");
    const who = hostWho(projectId);
    let problems = await this.#folderProblemsAsync(path);
    if (!problems.length) {
      const found = await findStreams(this.#context.supervisor, resolve(path), { ...who, role: "implementer" });
      if (found.length) problems = [`${streamProblem(found)} (in PowerShell, Unblock-File takes away the mark of a download, and Remove-Item -Stream any other)`];
    }
    this.#assertOpen();
    return this.#register(who, path, problems);
  }

  #register(who: Who, path: string, problems: string[]): string {
    const { projectId } = who;
    if (problems.length) this.#refuse(who, "WORKSPACE_REFUSED", `the folder cannot be a workspace: ${problems.join("; ")}`);
    const folder = resolve(path);
    if (this.#overlapping(folder)) this.#refuse(who, "WORKSPACE_REFUSED", `${folder} overlaps a registered workspace`);
    this.#claim(projectId);
    this.#ledger.addWorkspace(projectId, folder);
    this.#ledger.note(who, "registration", `workspace ${folder}`, "registered");
    return folder;
  }

  /**
   * The limit on browsers that leaves this owner none just now, or null. The installation's limit counts every browser
   * that is open or opening; one a project or assignment lowers counts that project's only.
   */
  #browserLimit(owner: Owner): number | null {
    const sessions = [...this.#sessions.values()];
    const open = (list: typeof sessions): number => list.reduce((sum, s) => sum + s.browsersOpen, 0);
    const installation = this.#context.limitsFor({ ...owner, projectId: "", assignmentId: "", runId: "" }).browserInstances;
    if (open(sessions) >= installation) return installation;
    const own = this.#context.limitsFor(owner).browserInstances;
    return open(sessions.filter((s) => s.owner.projectId === owner.projectId)) >= own ? own : null;
  }

  createWorkspace(projectId: string, files: Record<string, string> = {}): string {
    this.#assertOpen();
    safeId(projectId, "project id");
    const entries = Object.entries(files).map(([path, content]) => [relPath(path), content] as const);
    this.#claim(projectId);
    const folder = join(this.#workspaces, projectId);
    if (existsSync(folder)) this.#refuse(hostWho(projectId), "WORKSPACE_REFUSED", `the folder ${folder} already exists; it can be chosen as an existing folder`);
    mkdirSync(folder);
    try {
      for (const [path, content] of entries) {
        const target = join(folder, ...path.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, { flag: "wx" });
      }
      return this.registerWorkspace(projectId, folder);
    } catch (e) {
      rmSync(folder, { recursive: true, force: true });
      throw e;
    }
  }

  workspaceOf(projectId: string): string | null {
    this.#assertOpen();
    return this.#ledger.workspace(projectId);
  }

  /** The projects that have a workspace. */
  claimedProjects(): string[] {
    this.#assertOpen();
    return this.#ledger.workspaces().map((w) => w.projectId);
  }

  /**
   * What the project's workspace holds now, read by NEXUS itself: every file by its content hash, and the digest of the
   * whole. Refused when the workspace does not pass inspection, as a session would be.
   */
  async workspaceFiles(projectId: string): Promise<Map<string, string>> {
    return fileHashesAsync(await this.#inspected(projectId));
  }

  async workspaceDigest(projectId: string): Promise<string> {
    return digestTreeAsync(await this.#inspected(projectId));
  }

  async #inspected(projectId: string): Promise<string> {
    const folder = this.workspaceOf(projectId);
    if (folder === null) throw new NexusError("WORKSPACE_REQUIRED", "the project has no workspace");
    if (isSelectedRoot(folder)) this.#mark(folder);
    await this.#isolation.rewritten(folder); // a switch half written is not what the workspace holds
    const problems = await this.#folderProblemsAsync(folder);
    if (problems.length) this.#refuse(hostWho(projectId), "WORKSPACE_REFUSED", `the workspace does not pass inspection: ${problems.join("; ")}`);
    return folder;
  }

  // A selected project's own folders (execution/owned.ts). Which are NEXUS's is verified each time the folder is about to be looked at.
  #mark(folder: string): void {
    markSelected(folder, (["storage", "delivery"] as const).map((kind) => ownedName(this.#ledger, folder, kind)).filter((name) => name !== null));
  }

  #claimStorage(folder: string): string {
    const storage = claimStorage(this.#ledger, folder);
    this.#mark(folder);
    return storage;
  }

  #selected(projectId: string): string | null {
    const folder = this.workspaceOf(projectId);
    return folder !== null && isSelectedRoot(folder) ? folder : null;
  }

  /** NEXUS's storage folder in the project's selected folder, made if need be. Null where the project has no selected folder. */
  prepareStorage(projectId: string): string | null {
    const folder = this.#selected(projectId);
    return folder === null ? null : this.#claimStorage(folder);
  }

  /** As it is now, making nothing. */
  storageDir(projectId: string): string | null {
    const folder = this.#selected(projectId);
    const name = folder === null ? null : ownedName(this.#ledger, folder, "storage");
    return name === null ? null : join(folder!, name);
  }

  deliveryFree(projectId: string, name: string): boolean {
    const folder = this.#selected(projectId);
    return folder !== null && deliveryFree(this.#ledger, folder, name);
  }

  claimDelivery(projectId: string, name: string): void {
    const folder = this.#selected(projectId);
    if (folder === null) return;
    claimDelivery(this.#ledger, folder, name);
    this.#mark(folder);
  }

  /** NEXUS's storage folders in the selected projects that have one. */
  storageDirs(): string[] {
    return this.#ledger.workspaces().map((w) => this.storageDir(w.projectId)).filter((path) => path !== null);
  }

  /** Every folder that may hold run folders: NEXUS's own, and that of each selected project that has one. */
  runFolders(): string[] {
    return [join(this.root, "runs"), ...this.storageDirs().map((dir) => join(dir, "runs")).filter((path) => isRealFolder(path))];
  }

  unregisterWorkspace(projectId: string): void {
    this.#assertOpen();
    safeId(projectId, "project id");
    if (this.#matching({ projectId }).length || [...this.#opening].some((p) => p.owner.projectId === projectId)) this.#refuse(hostWho(projectId), "WORKSPACE_REFUSED", "the project still has open sessions");
    const held = this.#ledger.workspace(projectId);
    this.#ledger.removeWorkspace(projectId);
    if (held !== null) unmarkSelected(held);
    this.#ledger.note(hostWho(projectId), "registration", "workspace unregistered", "unregistered");
  }

  selectableFolders(): string[] {
    this.#assertOpen();
    return readdirSync(this.#workspaces).sort().map((name) => join(this.#workspaces, name))
      .filter((path) => isRealFolder(path) && !this.#overlapping(path));
  }

  // Permissions.

  permissions(projectId: string): Record<Role, RolePermissions> {
    this.#assertOpen();
    const of = (role: Role): RolePermissions => effective(role, this.#ledger.restriction(projectId, role));
    return { architect: of("architect"), implementer: of("implementer"), reviewer: of("reviewer") };
  }

  restrict(projectId: string, role: Role, change: Partial<RolePermissions>): void {
    this.#assertOpen();
    safeId(projectId, "project id");
    let checked: Partial<RolePermissions>;
    try { checked = checkRestriction(role, change); }
    catch (e) { return this.#refuse(hostWho(projectId), "PERMISSION_DENIED", (e as Error).message); }
    const value = { ...this.#ledger.restriction(projectId, role), ...checked };
    this.#ledger.setRestriction(projectId, role, value);
    this.#ledger.note(hostWho(projectId), "permissions", `${role} settings ${JSON.stringify(value)}`, "set");
  }

  // Sessions.

  async openSession(owner: Owner, opts: { signal?: AbortSignal } = {}): Promise<ExecutionSession> {
    this.#assertOpen();
    if (this.#closing) throw new NexusError("SESSION_CLOSED", "the execution host is closing");
    const who: Who = {
      projectId: safeId(owner.projectId, "project id"), assignmentId: safeId(owner.assignmentId, "assignment id"),
      runId: safeId(owner.runId, "run id"), role: owner.role,
    };
    if (!isRole(owner.role)) this.#refuse({ ...who, role: null }, "PERMISSION_DENIED", `there is no role ${String(owner.role)}`);
    if (opts.signal?.aborted) throw new NexusError("EXECUTION_CANCELLED", "the run was cancelled before the session opened");
    const workspace = this.#ledger.workspace(who.projectId);
    if (workspace === null) return this.#refuse(who, "WORKSPACE_REFUSED", `project ${who.projectId} has no workspace`);
    if (isSelectedRoot(workspace)) this.#mark(workspace);
    // A stop that comes while the workspace is being looked at has to reach this run too.
    const pending = { owner: who, stopped: false };
    this.#opening.add(pending);
    let problems: string[];
    let streams: string[] = [];
    let mixed: UnfinishedSwitch | null = null;
    try {
      problems = await this.#folderProblemsAsync(workspace);
      if (!problems.length) streams = await findStreams(this.#context.supervisor, workspace, { ...who, role: owner.role }, opts.signal);
      if (!problems.length) mixed = await this.unfinishedSwitch(who.projectId);
    } catch (e) {
      // A look that was cut off because everything, or this run, is being stopped says nothing about the workspace.
      if (this.#closing) throw new NexusError("SESSION_CLOSED", "the execution host is closing");
      if (pending.stopped) throw new NexusError("EXECUTION_CANCELLED", "the run was stopped before the session opened");
      throw e;
    } finally { this.#opening.delete(pending); }
    if (pending.stopped) throw new NexusError("EXECUTION_CANCELLED", "the run was stopped before the session opened");
    this.#assertOpen();
    if (this.#closing) throw new NexusError("SESSION_CLOSED", "the execution host is closing");
    if (opts.signal?.aborted) throw new NexusError("EXECUTION_CANCELLED", "the run was cancelled before the session opened");
    if (problems.length) this.#refuse(who, "WORKSPACE_REFUSED", `the workspace no longer passes inspection: ${problems.join("; ")}`);
    if (streams.length) this.#refuse(who, "WORKSPACE_REFUSED", streamProblem(streams));
    if (mixed) this.#refuse(who, "WORKSPACE_REFUSED", `an earlier switch from ${mixed.from} to ${mixed.to} never finished and the workspace holds files of both: choose which branch to keep it on before anything is run`);
    const run = who.runId.toLowerCase(); // Windows folder names ignore case
    if (this.#sessions.has(run)) this.#refuse(who, "LIMIT_REACHED", `run ${who.runId} already has an open session`);
    if (this.#matching({ projectId: who.projectId }).length >= this.#maxSessions) {
      this.#refuse(who, "LIMIT_REACHED", `project ${who.projectId} already has ${this.#maxSessions} open sessions`);
    }
    const { concurrentProjects, concurrentAgents } = this.#context.limitsFor(owner);
    const busy = new Set(this.#matching({}).map((s) => s.owner.projectId));
    if (!busy.has(who.projectId) && busy.size >= concurrentProjects) this.#refuse(who, "LIMIT_REACHED", `at most ${concurrentProjects} projects may run at once`);
    if (this.#sessions.size >= concurrentAgents) this.#refuse(who, "LIMIT_REACHED", `at most ${concurrentAgents} agents may run at once`);
    const session = new Session(this.#context, owner, workspace, opts.signal);
    // Its place is taken before anything is waited for: a stop finds it, and no second session of the run gets past.
    this.#sessions.set(run, session);
    try { await session.open(); }
    catch (e) {
      await session.dispose("failed");
      throw e;
    }
    return session;
  }

  #matching(filter: SessionFilter): Session[] {
    return [...this.#sessions.values()].filter(({ owner }) =>
      (filter.projectId === undefined || owner.projectId === filter.projectId) &&
      (filter.assignmentId === undefined || owner.assignmentId === filter.assignmentId) &&
      (filter.runId === undefined || owner.runId === filter.runId));
  }

  activeSessions(filter: SessionFilter = {}): ActiveSession[] {
    this.#assertOpen();
    return this.#matching(filter).map((s) => ({ ...s.owner, startedAt: s.startedAt }));
  }

  /** Ends the matching runs; resolves when their processes and browsers are gone. */
  async stop(filter: SessionFilter, reason: string): Promise<number> {
    this.#assertOpen();
    for (const pending of this.#opening) {
      const { owner } = pending;
      if ((filter.projectId === undefined || filter.projectId === owner.projectId) && (filter.assignmentId === undefined || filter.assignmentId === owner.assignmentId) &&
        (filter.runId === undefined || filter.runId === owner.runId)) pending.stopped = true;
    }
    const found = this.#matching(filter);
    await Promise.all(found.map((s) => s.dispose("cancelled", reason)));
    return found.length;
  }

  stopAll(reason: string): Promise<number> { return this.stop({}, reason); }

  // Branch switches that never finished (NEXUS-09, D-3).

  /**
   * The switch of this project that left its workspace holding files of both branches, or null. One that left the
   * workspace wholly on either branch is not reported: git is put there before its next operation.
   */
  async unfinishedSwitch(projectId: string): Promise<UnfinishedSwitch | null> {
    this.#assertOpen();
    const folder = this.#ledger.workspace(projectId);
    if (folder === null) return null;
    for (const { record, from, to, writing, keep } of openSwitches(this.#ledger, projectId)) {
      if (!writing || keep !== null) continue;
      await this.#isolation.rewritten(folder);
      const plan = loadSwitch(this.root, record.id);
      const found = plan === null ? null : await compareWithSwitch(folder, plan, keptFolder(this.root, projectId));
      // Once known to be mixed it stays the owner's to decide, whatever the files have come to look like.
      if (found === null || found.side === "mixed" || record.outcome === "mixed") {
        if (record.outcome !== "mixed") { this.#ledger.settle(record.id, "mixed"); this.#context.mixed(projectId); }
        return { record: record.id, from, to, differing: found?.differing ?? [], kept: found?.kept ?? [] };
      }
    }
    return null;
  }

  /** The record of the switch whose mixture is waiting for the owner, or null: what a confirmation of the choice is bound to. */
  mixedRecord(projectId: string): string | null { return mixedSwitch(this.#ledger, projectId)?.record.id ?? null; }

  /**
   * The owner's choice for a mixed workspace: keep its files as they are and record them on `branch`. Nothing in the
   * workspace is written; git is put on the branch before its next operation, and what differs from it shows as changes.
   */
  async resolveSwitch(projectId: string, branch: string): Promise<void> {
    const found = await this.unfinishedSwitch(projectId);
    if (found === null) throw new NexusError("WORKSPACE_REFUSED", "no unfinished switch is waiting for a choice");
    if (branch !== found.from && branch !== found.to) throw new NexusError("INVALID_INPUT", `the branch must be ${found.from} or ${found.to}`);
    this.#ledger.settle(found.record, `keep:${branch}`);
    forgetSwitch(this.root, found.record);
    this.#ledger.note(hostWho(projectId), "cleanup", `the owner keeps the workspace of an unfinished switch from ${found.from} to ${found.to} on ${branch}`, "done");
  }

  /**
   * Closes what an earlier host left. Its run folders are out of use when this returns; they are deleted afterwards, off the
   * event loop, and `close()` waits for that.
   */
  recover(): RecoveryReport {
    this.#assertOpen();
    const { report, removal } = recoverWork(this.root, this.#ledger, this.#context.commandTimeoutMs, this.storageDirs());
    this.#removals.add(removal);
    void removal.then(() => this.#removals.delete(removal));
    this.#closeLeftOpen(report, removal);
    return report;
  }

  /**
   * Closes the folders that may still be open to confined programs: those on the record of opened folders, which a release
   * that a kill cut off, or one that failed, leaves there; and the workspaces of the runs just found cut off.
   */
  #closeLeftOpen(report: RecoveryReport, removal: Promise<void>): void {
    const left = new Map<string, Who>();
    for (const record of report.interrupted.filter((r) => r.kind === "session" && r.role === "implementer")) {
      const folder = this.#ledger.workspace(record.projectId);
      // A folder the owner selected is never opened to confined programs (Session), so there is nothing of NEXUS's to close on it.
      if (folder === null || isSelectedRoot(folder)) continue;
      this.#ledger.folderLeftOpen(folder, record.projectId); // the record of the run is finished; this one stays until closed
      left.set(folder, record);
    }
    for (const { path, projectId, instance } of this.#ledger.openFolders()) {
      // One that another NEXUS, still running, opened is that one's to close.
      if (left.has(path) || (instance !== this.#instance && isHeld(join(this.root, "hosts", `${instance}.lock`)))) continue;
      left.set(path, { ...hostWho(projectId), role: "implementer" });
    }
    for (const [folder, who] of left) {
      const owner: Owner = { projectId: who.projectId, assignmentId: who.assignmentId, runId: who.runId, role: "implementer" };
      // After the deletion: a second name for one of its files, in a folder being deleted, would keep that file's label.
      void this.#isolation.close(folder, owner, removal).catch((e: Error) => {
        if (!this.#closed) this.#ledger.note(who, "cleanup", `the workspace could not be closed to confined programs: ${e.message}`, "failed");
      });
    }
  }

  /** What isolation there is on this computer, and what programs of agents would run on. Changes nothing. */
  async isolationStatus(): Promise<IsolationStatus> {
    this.#assertOpen();
    await this.#isolation.prepare();
    const policy = this.#context.policy();
    let selected: BackendId | null = null;
    let reason: string | null = null;
    try { selected = this.#isolation.select(policy).id; }
    catch (e) { reason = (e as Error).message; }
    return { backends: this.#isolation.reports(), policy, selected, reason };
  }

  // Records and evidence.

  records(filter: RecordFilter = {}): ExecutionRecord[] {
    this.#assertOpen();
    return this.#ledger.records(filter);
  }

  evidence(projectId: string, runId?: string): EvidenceItem[] {
    this.#assertOpen();
    return this.#evidence.list(projectId, runId);
  }

  readEvidence(projectId: string, evidenceId: string): { item: EvidenceItem; data: Buffer } {
    this.#assertOpen();
    return this.#evidence.read(projectId, evidenceId);
  }

  /** Ends every run, then lets go of the database. Every call resolves when that has happened. */
  close(): Promise<void> {
    return (this.#closing ??= this.#shutDown());
  }

  async #shutDown(): Promise<void> {
    await runAll(
      () => Promise.all(this.#matching({}).map((s) => s.dispose("cancelled", "the execution host closed"))),
      () => Promise.all(this.#removals),
      () => this.#isolation.settled(),
      () => { this.#closed = true; this.#ledger.close(); },
      () => this.#lock.release(),
    );
  }
}
