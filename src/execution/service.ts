/**
 * The execution layer as NEXUS uses it: one host, one process supervisor and one browser launcher, the choice of
 * execution adapter for each project and role, and the read model the workspace shows.
 *
 * A run goes to the deterministic fixture only when its role is set to it. Which provider or model a role is configured
 * with has no part in that choice.
 */
import { runAll } from "../cleanup.ts";
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { samePath } from "./paths.ts";
import { fullPath, lookAtFolder } from "./selected.ts";
import type { AgentAdapter } from "../agents.ts";
import { recoverBrowsers, type BrowserRecovery } from "../browser/orphans.ts";
import { browserCaps, createChromeLauncher, findChrome, selectBrowser } from "../browser/chrome.ts";
import { ADAPTERS, ENVIRONMENTS, readiness, type Capability, type Facts, type Stage, type Status } from "../capabilities/readiness.ts";
import type { Db } from "../db.ts";
import { NexusError } from "../errors.ts";
import { effectiveLimits, readLimitSetting, writeLimitSetting, type LimitLevel } from "../isolation/limits.ts";
import { NETWORK_SCOPES, type ScopeRule } from "../isolation/network.ts";
import type { ResourcePolicy } from "../isolation/types.ts";
import { completeKey, completeName, deliveredKey, deliveryNotes, excludeFromGit, publish, purge, purgePlan, storageReport, type Delivered, type PurgeItem, type Purged, type StorageReport } from "../runner/storage.ts";
import { readJson, writeJson } from "../workspace/config.ts";
import { findGit } from "./discovery.ts";
import { fixtureAgent, template } from "./fixtures.ts";
import { ExecutionHost, type ExecutionRecord, type IsolationStatus, type RecoveryReport } from "./host.ts";
import { ProcessSupervisor } from "./process.ts";
import { ROLE_CEILING, type Owner, type Role, type RolePermissions } from "./types.ts";

export { GREETING_REQUIREMENTS } from "./fixtures.ts";

const ROLES: Role[] = ["architect", "implementer", "reviewer"];
const SELECTABLE_ADAPTERS = ["simulated", "fixture"];
const SELECTABLE_ENVIRONMENTS = ["windows-native"];
const SHOWN = 60;
/** The control plane's usual port is reserved even before a server says which one it has. */
const USUAL_PORT = 4780;

export interface RoleSettings { adapter: string; environment: string }
export interface RoleChange { adapter?: string; environment?: string; workspace?: string; terminal?: string; browser?: boolean }
export interface RoleModel extends RoleSettings {
  permissions: RolePermissions; ceiling: RolePermissions; status: Status; reason: string; capabilities: Capability[]; stage: Stage; guarantees: string[];
}
export interface OptionModel { id: string; name: string; selectable: boolean; note: string }
export interface EvidenceModel { id: string; kind: string; label: string; bytes: number; createdAt: string; runId: string }
export interface ExecutionProjectModel {
  id: string;
  /** The folder relative to the execution root, and in full so that the owner can open it. */
  workspace: string | null; location: string | null; visibleBrowser: boolean;
  /** A folder the owner selected, outside NEXUS's own: `workspace` is then its full path. `problem`: why it cannot be used now, or null. */
  selected: boolean; problem: string | null;
  roles: Record<Role, RoleModel>;
  running: Role[];
  processes: Array<{ kind: string; role: Role; pid: number; startedAt: string }>;
  /** A branch switch that left the workspace holding both branches, waiting for the owner. Filled in by the server. */
  unfinishedSwitch?: { from: string; to: string; differing: string[]; kept: string[] } | null;
  records: ExecutionRecord[];
  evidence: EvidenceModel[];
}
export interface ExecutionModel {
  enabled: boolean;
  adapters: OptionModel[]; environments: OptionModel[];
  /** Folders under the execution root that no project uses yet. */
  folders: string[];
  project: ExecutionProjectModel | null;
}

const options = (): Pick<ExecutionModel, "adapters" | "environments"> => ({
  adapters: ADAPTERS.map((a) => ({ id: a.id, name: a.name, selectable: SELECTABLE_ADAPTERS.includes(a.id), note: a.note })),
  environments: ENVIRONMENTS.map((e) => ({ id: e.id, name: e.name, selectable: SELECTABLE_ENVIRONMENTS.includes(e.id), note: e.note })),
});

const facts = (): Facts => ({ permissionModel: process.allowedNodeEnvironmentFlags.has("--permission"), chrome: findChrome() !== null, git: findGit() !== null });

/** What the workspace shows when NEXUS was started without local execution: nothing is operational. */
export function disabledModel(projectId: string | null): ExecutionModel {
  const role = (r: Role): RoleModel => ({
    adapter: "simulated", environment: "windows-native", permissions: ROLE_CEILING[r], ceiling: ROLE_CEILING[r],
    ...readiness({ role: r, adapterId: "simulated", environmentId: "windows-native", workspaceRegistered: false, permissions: ROLE_CEILING[r], executionEnabled: false, running: false, interrupted: false, facts: { permissionModel: false, chrome: false, git: false } }),
  });
  return {
    enabled: false, ...options(), folders: [],
    project: projectId === null ? null : {
      id: projectId, workspace: null, location: null, visibleBrowser: false, selected: false, problem: null,
      roles: { architect: role("architect"), implementer: role("implementer"), reviewer: role("reviewer") },
      running: [], processes: [], records: [], evidence: [],
    },
  };
}

export interface ServiceOptions {
  db: Db;
  /** The execution root; must lie inside <repo>/var. */
  root: string;
  /**
   * The application as it is used (real providers only): NEXUS's own fixed scripts are no adapter that can be chosen, the greeting test
   * application cannot be set up, and a role an earlier version left on the fixed scripts is not run by them. What is stored is left as it is.
   */
  realProvidersOnly?: boolean;
  /** Where this NEXUS keeps its records (databases, provider record, sign-in data): no project or blueprint folder may overlap it. */
  recordsDir?: string;
}

/** Why a fixed script, or anything else of the internal test environment, is refused in the application. One sentence, the same everywhere. */
export const NOT_IN_APPLICATION = "is part of NEXUS's internal test environment and cannot be used here. Each role works through the provider chosen for it on its own panel.";

export class ExecutionService {
  readonly host: ExecutionHost;
  readonly supervisor = new ProcessSupervisor();
  readonly realProvidersOnly: boolean;
  /** What the previous process left unfinished. */
  readonly recovery: RecoveryReport;
  #db: Db;
  #facts = facts();
  #reserved = new Set<number>([USUAL_PORT]);

  constructor(opts: ServiceOptions) {
    this.#db = opts.db;
    this.realProvidersOnly = opts.realProvidersOnly === true;
    this.host = new ExecutionHost({
      root: opts.root, ...(opts.recordsDir === undefined ? {} : { protectedFolders: [opts.recordsDir] }), supervisor: this.supervisor, reservedPorts: () => [...this.#reserved],
      limits: (o) => effectiveLimits(this.#db, { projectId: o.projectId, assignmentId: o.assignmentId }),
      launchBrowser: createChromeLauncher({
        supervisor: this.supervisor,
        // On Windows a run's browser runs under the memory and processor limits of its assignment, or not at all.
        ...(process.platform === "win32" ? { caps: (o: Owner) => browserCaps(effectiveLimits(this.#db, { projectId: o.projectId, assignmentId: o.assignmentId })) } : {}),
      }),
    });
    this.recovery = this.host.recover();
  }

  /** Ends browsers a killed NEXUS left behind and removes their profiles. Only ones inside this service's own folder. */
  recoverBrowsers(): Promise<BrowserRecovery> {
    return this.host.runFolders().reduce(async (before, runsDir) => {
      const all = await before, one = await recoverBrowsers({ runsDir, supervisor: this.supervisor });
      return Object.fromEntries(Object.entries(one).map(([key, value]) => [key, [...(all[key as keyof BrowserRecovery] ?? []), ...value]])) as unknown as BrowserRecovery;
    }, Promise.resolve({} as BrowserRecovery));
  }

  /** A port of the control plane: no agent's server may claim it, so no agent's browser is ever allowed to load it. */
  reserve(port: number): void { this.#reserved.add(port); }

  // Isolation and limits.

  /** The backends and what each enforces, what programs run on, and the network one scope at a time. */
  async isolation(): Promise<IsolationStatus & { network: readonly ScopeRule[] }> {
    return { ...(await this.host.isolationStatus()), network: NETWORK_SCOPES };
  }

  /** What is set at one level and what is therefore in force there. */
  limits(level: LimitLevel = {}): { set: Partial<ResourcePolicy>; effective: ResourcePolicy } {
    return { set: readLimitSetting(this.#db, level), effective: effectiveLimits(this.#db, level) };
  }

  /** Replaces the settings of one level; they apply to whatever starts afterwards. */
  setLimits(level: LimitLevel, input: unknown): void { writeLimitSetting(this.#db, level, input); }

  // Which adapter does a role use?

  roleSettings(projectId: string, role: Role): RoleSettings {
    return readJson<RoleSettings>(this.#db, `exec_role:${projectId}:${role}`) ?? { adapter: "simulated", environment: "windows-native" };
  }

  setRole(projectId: string, role: Role, change: RoleChange): void {
    if (!ROLES.includes(role)) throw new NexusError("INVALID_INPUT", "there is no such role");
    // A run was started under the settings as they were: pause the project first.
    if (this.host.activeSessions({ projectId }).length > 0) throw new NexusError("RUN_IN_FLIGHT", "a run is using these settings; wait for it, or pause the project first");
    const next = { ...this.roleSettings(projectId, role) };
    if (this.realProvidersOnly && (change.adapter !== undefined || change.environment !== undefined)) throw new NexusError("SIMULATION_NOT_AVAILABLE", `Choosing an execution adapter ${NOT_IN_APPLICATION}`);
    if (change.adapter !== undefined) {
      if (!SELECTABLE_ADAPTERS.includes(change.adapter)) throw new NexusError("COMMAND_REFUSED", `${change.adapter} cannot be used: it is not available in this version`);
      next.adapter = change.adapter;
    }
    if (change.environment !== undefined) {
      if (!SELECTABLE_ENVIRONMENTS.includes(change.environment)) throw new NexusError("COMMAND_REFUSED", `${change.environment} cannot be used: it has not been verified`);
      next.environment = change.environment;
    }
    const restriction: Partial<RolePermissions> = {};
    if (change.workspace !== undefined) restriction.workspace = change.workspace as RolePermissions["workspace"];
    if (change.terminal !== undefined) restriction.terminal = change.terminal as RolePermissions["terminal"];
    if (change.browser !== undefined) restriction.browser = change.browser;
    if (Object.keys(restriction).length > 0) this.host.restrict(projectId, role, restriction); // validates before anything is kept
    writeJson(this.#db, `exec_role:${projectId}:${role}`, next);
  }

  /**
   * Why the built-in agent of this role could not do its work for want of something the owner has to set up, or null. Its
   * run is then not started, so that it takes no attempt.
   */
  unready(projectId: string, assignmentId: string, role: Role): string | null {
    if (role === "architect" || !this.#scripted(projectId, role)) return null;
    const needs = `the built-in ${role} works in a browser`;
    const browser = selectBrowser();
    if (browser.path === null) return `${needs}, and ${browser.detail}. Set one up, restart NEXUS and run the step again.`;
    if (effectiveLimits(this.#db, { projectId, assignmentId }).browserInstances === 0) return `${needs}, and the limit on browsers open at once is 0`;
    return null;
  }

  visibleBrowser(projectId: string): boolean { return readJson<boolean>(this.#db, `exec_visible:${projectId}`) === true; }
  setVisibleBrowser(projectId: string, visible: boolean): void { writeJson(this.#db, `exec_visible:${projectId}`, visible); }

  /** The agents to register with the engine: each run goes where its project's settings say. */
  route(simulated: AgentAdapter[]): AgentAdapter[] {
    return simulated.map((sim) => {
      const fixture = fixtureAgent(sim.agentId, sim.role,
        (req) => this.host.openSession({ projectId: req.projectId, assignmentId: req.assignmentId, runId: req.runId, role: sim.role }, { signal: req.context.signal }),
        (projectId) => !this.visibleBrowser(projectId));
      return {
        agentId: sim.agentId, role: sim.role, kind: sim.kind,
        run: (req) => (this.#scripted(req.projectId, sim.role) ? fixture.run(req) : sim.run(req)),
      };
    });
  }

  // Workspaces.

  /** A new, nearly empty workspace folder named after the project. */
  createWorkspace(projectId: string): string { return this.host.createWorkspace(projectId, template("scaffold")); }

  /** A new workspace for the built-in test application, with every role on the deterministic adapter. */
  createDemoWorkspace(projectId: string): string {
    const root = this.createWorkspace(projectId);
    this.useFixtures(projectId);
    return root;
  }

  /**
   * The workspace of a demonstration project that has none yet: made, or, where a start that was cut off left the folder
   * and no project, that folder taken up and given the files it did not get.
   */
  async demoWorkspace(projectId: string): Promise<string> {
    if (!existsSync(this.#folderNamed(projectId))) return this.createDemoWorkspace(projectId);
    const root = await this.useCheckedFolder(projectId, projectId);
    for (const [path, content] of Object.entries(template("scaffold"))) {
      const target = join(root, path);
      if (existsSync(target)) continue;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, { flag: "wx" });
    }
    this.useFixtures(projectId);
    return root;
  }

  /** Takes an existing folder under the execution root, by name. */
  /** A folder that is already there, refused also when it holds named data streams; nothing is held up while it is examined. */
  async useCheckedFolder(projectId: string, name: string): Promise<string> {
    return this.host.registerCheckedWorkspace(projectId, this.#folderNamed(name));
  }

  /**
   * A folder the owner selected anywhere on this computer, used where it is (requirement A). With `create`, a folder that is not there
   * yet is made first: one new, empty folder inside a folder that exists, and nothing in it. An existing folder is never written to.
   */
  async useSelectedFolder(projectId: string, path: string, create = false): Promise<string> {
    if (!create) return this.host.registerSelectedWorkspace(projectId, path);
    // Everything that can refuse is asked before the folder is made, of the path exactly as it was given: a refusal leaves the disk as it was.
    const target = this.newFolderTarget(path);
    try { mkdirSync(target); }
    catch (e) { throw new NexusError("FOLDER_NO_ACCESS", `NEXUS could not make the folder ${target} (${(e as NodeJS.ErrnoException).code ?? "error"}). Check that the account NEXUS runs under may write in ${dirname(target)}.`); }
    const undo = (): void => { try { rmdirSync(target); } catch { /* not empty any more, or gone: left as it is */ } };
    let registered: string;
    try { registered = await this.host.registerSelectedWorkspace(projectId, target); }
    catch (e) { undo(); throw e; }
    // What was made and registered is the place that was named and confirmed, or nothing is.
    if (!samePath(registered, target)) {
      this.host.unregisterWorkspace(projectId);
      undo();
      throw new NexusError("PATH_INVALID", `The new folder would not be at ${target} but at ${registered}. Nothing was made. Give the path of the real location.`);
    }
    return registered;
  }

  /**
   * Where a new project folder named by `given` would be made, or the refusal. Looked at without making anything: the text must be a full
   * path (never resolved against the folder NEXUS runs in), the folder that is to hold it must be there and be a real folder, nothing may
   * be at the path yet, and its place must be one a project folder may have.
   */
  newFolderTarget(given: unknown): string {
    const full = fullPath(given);
    if (!full.ok) throw new NexusError(full.code, `The new folder cannot be made. ${full.message}`);
    const above = dirname(full.path);
    if (samePath(above, full.path)) throw new NexusError("PATH_INVALID", `${full.path} is a drive, not a folder that can be made. Give a folder on it.`);
    const parent = lookAtFolder(above);
    if (!parent.ok) throw new NexusError(parent.code, `The new folder cannot be made there. ${parent.message}`);
    const target = join(parent.path, basename(full.path));
    if (!samePath(target, full.path)) throw new NexusError("PATH_INVALID", `${full.path} is not where that folder would really be (${target}). Give that path.`);
    if (existsSync(target)) throw new NexusError("FOLDER_EXISTS", `${target} is already there. To work in it, choose "Open an existing project folder".`);
    const place = this.host.placeProblem(target);
    if (place !== null) throw new NexusError("WORKSPACE_REFUSED", place);
    return target;
  }

  #folderNamed(name: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new NexusError("WORKSPACE_REFUSED", "choose one of the listed folders");
    return join(this.host.root, "workspaces", name);
  }

  /**
   * For start-up: lets go of the workspaces claimed for projects the record does not have, as when NEXUS ended between
   * claiming the folder and writing the project. The folders and what is in them are left as they are.
   */
  releaseUnrecorded(recorded: (projectId: string) => boolean): void {
    for (const projectId of this.host.claimedProjects()) if (!recorded(projectId)) this.host.unregisterWorkspace(projectId);
  }

  removeWorkspace(projectId: string): void {
    this.host.unregisterWorkspace(projectId);
    // The delivery folder's name, and what was written there, belonged to the folder that was let go.
    this.#db.prepare("DELETE FROM meta WHERE key IN (?,?)").run(completeKey(projectId), deliveredKey(projectId));
    for (const role of ROLES) writeJson(this.#db, `exec_role:${projectId}:${role}`, { adapter: "simulated", environment: "windows-native" });
  }

  // A selected project's storage and its delivery (runner/storage.ts).

  /**
   * The delivery folder's name in a selected project folder, kept once chosen. Null where the project has no selected folder, or a folder of
   * that name is there that NEXUS did not make: that one is the owner's, stays part of the work, and is never written to.
   */
  reserveDelivery(projectId: string, projectName: string): string | null {
    const root = this.host.workspaceOf(projectId);
    if (root === null || !this.host.isSelected(projectId) || !existsSync(root)) return null;
    const kept = readJson<string>(this.#db, completeKey(projectId));
    const name = kept ?? completeName(projectName);
    if (!this.host.deliveryFree(projectId, name)) return null;
    if (kept === null) writeJson(this.#db, completeKey(projectId), name);
    return name;
  }

  delivered(projectId: string): Delivered | null { return readJson<Delivered>(this.#db, deliveredKey(projectId)); }

  /**
   * Builds the delivery folder from accepted work: only where `unchanged` says the project folder still holds what was verified. It calls
   * no model, and one that failed or was cut off is simply built again. Null where the project has no selected folder.
   */
  async deliver(projectId: string, projectName: string, accepted: { assignmentId: string; candidateId: string; unchanged: () => boolean }): Promise<Delivered | null> {
    const root = this.host.workspaceOf(projectId);
    if (root === null || !this.host.isSelected(projectId)) return null;
    const before = this.delivered(projectId);
    const name = this.reserveDelivery(projectId, projectName);
    const record: Delivered = {
      state: "publishing", folder: join(root, name ?? completeName(projectName)), assignmentId: accepted.assignmentId, candidateId: accepted.candidateId,
      files: before?.files ?? {}, extras: [], at: new Date().toISOString(),
    };
    const keep = (patch: Partial<Delivered>): Delivered => { const next = { ...record, ...patch }; writeJson(this.#db, deliveredKey(projectId), next); return next; };
    try {
      if (name === null) throw new NexusError("DELIVERY_CONFLICT", `${record.folder} is already there and NEXUS did not make it, or the project folder is not available. Move it away and build the folder again.`);
      // Listed first, then compared: a file changed after this is caught when its copy is read back.
      const files = await this.host.workspaceFiles(projectId);
      if (!accepted.unchanged()) throw new NexusError("DELIVERY_CHANGED", "the project folder no longer holds what was verified and accepted, so no delivery folder was built from it");
      const written = Object.fromEntries([...files].map(([path, hash]) => [path, [hash]]));
      // Before the first byte: if this is cut off, what was being written is known to be NEXUS's own.
      record.files = Object.fromEntries([...new Set([...Object.keys(record.files), ...files.keys()])].map((path) => [path, [...new Set([...(record.files[path] ?? []), ...(written[path] ?? [])])]]));
      keep({});
      const { extras } = await publish(root, name, files, before?.files ?? {}, () => { this.host.claimDelivery(projectId, name); excludeFromGit(root, name); });
      return keep({ state: "complete", files: written, extras, notes: await deliveryNotes(root, files, this.host.storageDir(projectId)) });
    } catch (e) {
      // A refusal before anything was written leaves what was on record as NEXUS's as it was.
      return keep({ state: "failed", ...((e as NexusError).code === "DELIVERY_CONFLICT" ? { files: before?.files ?? {} } : {}), problem: (e as Error).message });
    }
  }

  async storage(projectId: string, projectName: string): Promise<StorageReport | null> {
    const root = this.host.workspaceOf(projectId);
    if (root === null || !this.host.isSelected(projectId)) return null;
    return storageReport(root, readJson<string>(this.#db, completeKey(projectId)) ?? completeName(projectName), this.host.storageDir(projectId), join(this.host.root, "evidence", projectId));
  }

  /** The selected folder whose disposable storage may be purged now: none of its runs open. */
  purgeableFolder(projectId: string): string {
    const root = this.host.workspaceOf(projectId);
    if (root === null || !this.host.isSelected(projectId)) throw new NexusError("WORKSPACE_REQUIRED", "this project has no folder of your own, so it has no development files of its own to purge");
    if (this.host.activeSessions({ projectId }).length > 0) throw new NexusError("RUN_IN_FLIGHT", "a run is using the project; wait for it to end");
    return root;
  }

  /** What Purge development files would delete now, with what each takes up. */
  purgePlan(projectId: string): Promise<PurgeItem[]> {
    this.purgeableFolder(projectId);
    return purgePlan(this.host.storageDir(projectId));
  }

  purge(projectId: string): Promise<Purged> {
    this.purgeableFolder(projectId);
    return purge(this.host.storageDir(projectId));
  }

  /** Whether this role's runs go to NEXUS's own fixed scripts: never in the application, whatever an earlier version stored. */
  #scripted(projectId: string, role: Role): boolean { return !this.realProvidersOnly && this.roleSettings(projectId, role).adapter === "fixture"; }

  useFixtures(projectId: string): void {
    if (this.realProvidersOnly) throw new NexusError("SIMULATION_NOT_AVAILABLE", `The built-in greeting test application ${NOT_IN_APPLICATION}`);
    for (const role of ROLES) writeJson(this.#db, `exec_role:${projectId}:${role}`, { adapter: "fixture", environment: "windows-native" });
  }

  // Stopping.

  /** Ends the runs of one project, or all of them. */
  async stop(projectId: string | null, reason: string): Promise<void> {
    await this.host.stop(projectId === null ? {} : { projectId }, reason);
  }

  /** Waits, for a bounded time, until no run or process is left. */
  async idle(timeoutMs = 15_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end && (this.host.activeSessions().length > 0 || this.supervisor.list().length > 0)) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async close(): Promise<void> {
    await runAll(() => this.host.close(), () => this.supervisor.terminateAll("NEXUS is closing"));
  }

  // Reading.

  describe(projectId: string | null, interrupted: boolean): ExecutionModel {
    const folders = this.host.selectableFolders().map((path) => basename(path));
    const offered = options();
    // In the application no adapter is there to choose: the list says so itself, whatever a page does with it.
    if (this.realProvidersOnly) offered.adapters = offered.adapters.map((a) => ({ ...a, selectable: false, note: "Not used: each role works through its provider connection." }));
    return { enabled: true, ...offered, folders, project: projectId === null ? null : this.#project(projectId, interrupted) };
  }

  #project(projectId: string, interrupted: boolean): ExecutionProjectModel {
    const location = this.host.workspaceOf(projectId);
    const selected = this.host.isSelected(projectId);
    const permissions = this.host.permissions(projectId);
    const running = [...new Set(this.host.activeSessions({ projectId }).map((s) => s.role))];
    const role = (r: Role): RoleModel => {
      const settings = this.roleSettings(projectId, r);
      return {
        ...settings, permissions: permissions[r], ceiling: ROLE_CEILING[r],
        ...readiness({
          role: r, adapterId: settings.adapter, environmentId: settings.environment, workspaceRegistered: location !== null, permissions: permissions[r],
          executionEnabled: true, running: running.includes(r), interrupted, facts: this.#facts,
        }),
      };
    };
    const evidence = this.host.evidence(projectId).map((e) => ({ id: e.id, kind: e.kind, label: e.label, bytes: e.bytes, createdAt: e.createdAt, runId: e.file.split("/")[2] ?? "" }));
    return {
      id: projectId, location, workspace: location === null ? null : selected ? location : location.slice(this.host.root.length + 1).replaceAll("\\", "/"),
      selected, problem: selected && location !== null ? ((look) => (look.ok ? null : look.message))(lookAtFolder(location)) : null,
      visibleBrowser: this.visibleBrowser(projectId),
      roles: { architect: role("architect"), implementer: role("implementer"), reviewer: role("reviewer") },
      running,
      processes: this.supervisor.list({ projectId }).map((p) => ({ kind: p.kind, role: p.owner.role, pid: p.workerPid, startedAt: p.startedAt })),
      records: this.host.records({ projectId }).slice(-SHOWN).reverse(),
      evidence: evidence.slice(-SHOWN).reverse(),
    };
  }

  /** One piece of evidence of this project, with the content type to serve it as. */
  evidenceFile(projectId: string, id: string): { type: string; data: Buffer } {
    const { item, data } = this.host.readEvidence(projectId, id);
    return { type: item.kind === "screenshot" ? "image/png" : "text/plain; charset=utf-8", data };
  }
}
