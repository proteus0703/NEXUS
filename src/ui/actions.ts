/**
 * The operational UI's control actions. Each one only calls the existing Engine or approval-broker API; none implements workflow.
 * The one exception, "preferences", stores presentation data only and reaches neither.
 * The browser sends intent and never an owner credential: in the demonstration the synthetic one lives here; in operational
 * mode the server passes the grant of the signed-in session with each action.
 * Every action first passes the fail-closed gate (disposable marker, location, simulated adapters and sessions only).
 */
import { isAssignmentRequirement, parseAssignmentText } from "../requirements.ts";
import { setKeepAwake } from "../host/keep-awake.ts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { stepUpFor } from "../auth/step-up.ts";
import { grantEffort, saveEffortSettings } from "../effort/store.ts";
import { withTransaction, type Db } from "../db.ts";
import type { AgentConfig } from "../workspace/types.ts";
import type { Engine } from "../engine.ts";
import { NexusError } from "../errors.ts";
import { checkGate, isOperational } from "./gate.ts";
import type { Role } from "./model.ts";
import { writePreferences } from "./preferences.ts";
import { isChargeable, listConnections, recordChargeable, ROLES, parseTeam, refuseSecret, safeReason, applyPreset, giveDefaultTeam, listPresets, readProjectSettings, removeConnection, removePreset, saveConnection, saveLimits, savePreset, saveProjectSettings, saveRole, saveTeam, setArchived, testConnection } from "../workspace/config.ts";
import { keyOf, type Scheduler } from "../workspace/scheduler.ts";
import { listFolders, lookAtFolder } from "../execution/selected.ts";
import { isWithin, samePath } from "../execution/paths.ts";
import { blueprintProblem, readBlueprint, saveBlueprint, summariseBlueprint, type BlueprintSummary } from "../runner/blueprint.ts";
import { isAgentStep } from "../workflow.ts";
import { deliveryView, entryPath } from "./delivery.ts";
import { removalRequest } from "../runner/artifacts.ts";
import { PURGE_KEEPS, freeAt, purgeRequest, sum } from "../runner/storage.ts";
import { openOnDesktop } from "../execution/process.ts";
import { GREETING_REQUIREMENTS, NOT_IN_APPLICATION, type ExecutionService, type RoleChange } from "../execution/service.ts";
import { clearProviderRoles, providerRole, type ProviderService } from "../runner/service.ts";
import { chargeableConnection } from "../workspace/catalogue.ts";
import { configurationDigest } from "../capabilities/connection.ts";

export type Body = Record<string, unknown>;
export const ROUTES = [
  "assignments", "assignment-revise", "start", "step", "run", "pause", "resume", "halt", "clear-halt", "decision", "confirm", "recover", "preferences",
  "completed-work-take", "completed-work-run-again", "time-limits", "execution-policy", "assignment-recover", "artifact-folders", "remove-generated-files", "assignment-unattended", "assignment-correct", "assignment-delegate", "assignment-allow-escalated",
  "project-create", "project-rename", "project-archive", "project-settings", "project-continue", "project-pause", "project-resume", "project-halt", "project-clear-halt",
  "pause-all", "resume-all", "team", "preset-apply", "preset-save", "preset-remove", "connection-test", "connection-save", "connection-remove", "limits",
  "host-folders", "project-blueprint", "blueprint-summary", "delivery-open", "project-storage", "project-deliver", "project-purge",
  "execution-role", "execution-workspace", "execution-visible", "execution-stop", "execution-limits", "execution-switch-resolve",
  "provider-check", "provider-approval-request", "provider-approval-confirm", "provider-approval-revoke", "provider-live-authorise", "provider-consent", "provider-consent-withdraw", "provider-discover", "onboarding-scan", "provider-role", "provider-role-configure", "provider-program-location",
  "provider-connection-save", "provider-connection-remove", "provider-cost-reconcile", "provider-prompt-answer", "keep-awake", "effort-settings", "effort-escalate",
] as const;
export type RouteName = (typeof ROUTES)[number];

const bad = (message: string) => new NexusError("INVALID_INPUT", message);
/** Equal, or one inside the other, either way round. */
const overlap = (a: string, b: string): boolean => samePath(a, b) || isWithin(a, b) || isWithin(b, a);
/** A1: a folder a role may write and a folder of protected documents are never the same files. */
const overlapRefusal = (blueprint: string, project: string, name: string, ofBlueprint = false): NexusError => new NexusError("FOLDERS_OVERLAP",
  ofBlueprint ? `The project folder ${project} is, holds or is inside the blueprint folder ${blueprint} (${name}). A project folder can be written by a role; blueprint documents are kept apart from it. Choose folders that do not overlap.`
    : `The blueprint folder ${blueprint} is, holds or is inside the project folder ${project} (${name}). A project folder can be written by a role; blueprint documents are kept apart from it. Choose a folder outside every project folder.`);
/** An assignment's own requirements, from the text the owner wrote. */
function ownRequirements(value: unknown) {
  const parsed = parseAssignmentText(value);
  for (const r of parsed) refuseSecret(r.text, "a requirement");
  return parsed;
}

function text(b: Body, k: string, max = 300): string {
  const v = b[k];
  if (typeof v !== "string" || v.trim() === "" || v.length > max) throw bad(`${k} must be a non-empty string of at most ${max} characters`);
  return v;
}
function nullableText(b: Body, k: string): string | null {
  const v = b[k];
  if (v === null || v === undefined) return null;
  return text(b, k);
}

export class UiActions {
  /** Keys "project/assignment" of runs this process launched and that have not yet returned. */
  readonly inFlight: ReadonlySet<string>;
  #scheduler: Scheduler;
  #confirmations = new Map<string, string>();
  /** The folder association that is being made, if one is: the next waits for it (#folderTurn). */
  #folders: Promise<unknown> = Promise.resolve();
  #engine: Engine;
  #db: Db;
  #credential: string;

  #execution: ExecutionService | undefined;
  #providers: ProviderService | undefined;

  /** Shows a checked folder or page on this computer's desktop (execution/process.ts); a test notes it instead. */
  #openOnHost: (path: string) => void;
  constructor(engine: Engine, db: Db, credential: string, scheduler: Scheduler, execution?: ExecutionService, providers?: ProviderService, openOnHost: (path: string) => void = openOnDesktop) {
    this.#openOnHost = openOnHost;
    this.#execution = execution;
    this.#providers = providers;
    this.#scheduler = scheduler;
    this.inFlight = scheduler.inFlight;
    this.#engine = engine;
    this.#db = db;
    this.#credential = credential;
  }

  confirmable = (requestId: string): boolean => this.#confirmations.has(requestId);

  /** Throws GATE_CLOSED unless every condition for synthetic control still holds. Evaluated per request. */
  #gate(scope?: { projectId: string; id: string }): void {
    const g = checkGate(this.#engine, this.#db, scope);
    if (!g.ok) throw new NexusError("GATE_CLOSED", `refused: NEXUS could not confirm that this is its own data folder with only its own agents (${g.reasons.join("; ")})`);
  }

  /**
   * The application as it is used (the owner signed in, real providers only): what belongs to the internal test environment cannot be selected
   * through any route, whatever a page shows or hides. Refused here: the legacy synthetic connections, the legacy team configuration and its
   * presets, an execution adapter, and the built-in greeting test application. Throws; called before a password is asked for, and again by handle.
   * Tests that need these ask for the synthetic provider (syntheticForTests) or use the demonstration environment, where nothing is refused.
   */
  refuseInApplication(route: RouteName, b: Body): void {
    if (this.#providers?.realProvidersOnly !== true) return;
    const no = (what: string): never => { throw new NexusError("SIMULATION_NOT_AVAILABLE", `${what} ${NOT_IN_APPLICATION}`); };
    const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "" && v !== false;
    switch (route) {
      case "team": no("The earlier team configuration"); break;
      case "preset-apply": case "preset-save": case "preset-remove": no("A team preset"); break;
      case "connection-test": case "connection-save": case "connection-remove": no("A simulated connection"); break;
      case "execution-role": if (b.adapter !== undefined || b.environment !== undefined) no("Choosing an execution adapter"); break;
      case "project-create":
        if (given(b.presetId)) no("A team preset");
        if (given(b.testApp)) no("The built-in greeting test application");
        break;
      default:
    }
  }

  async handle(route: RouteName, b: Body, credential: unknown = this.#credential): Promise<unknown> {
    this.refuseInApplication(route, b);
    const scoped = typeof b.projectId === "string" && typeof b.assignmentId === "string" ? { projectId: b.projectId, id: b.assignmentId } : undefined;
    this.#gate(scoped);
    const e = this.#engine;
    const cred = credential;
    switch (route) {
      case "assignments": {
        const pick = (role: Role): string => {
          const found = e.agentKinds().find((k) => k.role === role);
          if (!found) throw bad(`no ${role} adapter is registered`);
          return found.agentId;
        };
        const target = text(b, "projectId");
        this.#assertNotArchived(target);
        const title = refuseSecret(text(b, "title", 200), "the title");
        // In the application an assignment says what it requires: nothing is made up from a name. The demonstration's scripted agents need none.
        const own = isOperational(this.#db) || b.requirements !== undefined ? ownRequirements(b.requirements) : [];
        const a = e.createAssignment(target, { title, agents: { architect: pick("architect"), implementer: pick("implementer"), reviewer: pick("reviewer") }, requirements: own });
        return { assignmentId: a.id, state: a.state };
      }
      case "start": return { state: this.#startAssignment(text(b, "projectId"), text(b, "assignmentId")) };
      case "assignment-revise": {
        const projectId = this.#project(b.projectId);
        this.#assertNotArchived(projectId);
        const title = refuseSecret(text(b, "title", 200), "the title");
        const revision = e.reviseRequirements(cred, projectId, text(b, "assignmentId"), { title, requirements: ownRequirements(b.requirements) });
        this.#scheduler.reconsider();
        return { revised: revision.revised, state: revision.assignment.state };
      }
      case "step": return b.detach === true ? this.#launch(b, true) : await this.#drive(b, false);
      case "run": return b.detach === true ? this.#launch(b, false) : await this.#drive(b, true);
      case "pause": return { state: e.pause(cred, text(b, "projectId"), text(b, "assignmentId")).state };
      case "resume": return { state: e.resume(cred, text(b, "projectId"), text(b, "assignmentId")).state };
      case "halt": {
        e.halt(cred, safeReason(b.reason, "halted from the operational UI"));
        const check = this.#providers?.halt(); // told before anything is waited for
        await this.#execution?.stop(null, "emergency halt");
        await check;
        return { halted: true };
      }
      case "clear-halt": e.clearHalt(cred); return { halted: false };
      case "decision": {
        // LQ-2: an unfinished assignment that nothing is asked about is ended by the same rejection, under the same password.
        if (b.requestId === undefined && b.verdict === "reject") return { outcome: "applied", verdict: "reject", state: e.abandon(cred, text(b, "projectId"), text(b, "assignmentId")).state };
        const binding = this.#binding(b);
        const verdict = b.verdict;
        if (verdict !== "approve" && verdict !== "reject") throw new NexusError("INVALID_DECISION", "verdict must be approve or reject");
        const r = e.approvals.submitDecision(cred, { ...binding, verdict });
        if (r.outcome === "awaiting_confirmation") {
          this.#confirmations.set(binding.requestId, r.confirmationToken);
          return { outcome: "awaiting_confirmation" };
        }
        this.#confirmations.delete(binding.requestId);
        if (verdict === "approve") this.#progress(binding.projectId, binding.assignmentId);
        await this.#delivering(binding.projectId, binding.assignmentId, r.assignment.state);
        return { outcome: "applied", verdict: r.verdict, state: r.assignment.state };
      }
      case "confirm": {
        const binding = this.#binding(b);
        const token = this.#confirmations.get(binding.requestId);
        if (token === undefined) throw new NexusError("CONFIRMATION_UNAVAILABLE", "this server holds no pending confirmation for that request (it may have restarted); the request can only be rejected");
        const r = e.approvals.confirmDecision(cred, { ...binding, token });
        this.#confirmations.delete(binding.requestId);
        this.#progress(binding.projectId, binding.assignmentId);
        await this.#delivering(binding.projectId, binding.assignmentId, r.outcome === "applied" ? r.assignment.state : null);
        return { outcome: "applied", state: r.outcome === "applied" ? r.assignment.state : null };
      }
      case "recover": return { recovered: e.recover() };
      // NXR-1: leaving an assignment unattended only narrows what runs, and coming back restores what was consented to.
      case "assignment-unattended": {
        const projectId = this.#project(b.projectId);
        const assignmentId = text(b, "assignmentId", 80);
        if (!e.get(projectId, assignmentId)) throw new NexusError("ASSIGNMENT_NOT_FOUND", "assignment not found");
        const on = b.on;
        if (typeof on !== "boolean") throw bad("on is true or false");
        const providers = this.#standIn();
        const phase = on ? "permission requests refused without asking" : "permission requests asked again";
        e.approvals.ownerChoice(cred, { phase, projectId, assignmentId, claimed: { on }, stepUp: null }, () => providers.setUnattended(projectId, assignmentId, on));
        return { on };
      }
      // NXR-5: the owner sends a blocked assessment's findings to the Implementer, instead of repeating the assessment.
      case "assignment-correct": {
        const projectId = this.#project(b.projectId);
        const assignmentId = text(b, "assignmentId", 80);
        this.#assertNotArchived(projectId);
        const state = e.correctFromAssessment(cred, projectId, assignmentId).state;
        this.#scheduler.reconsider();
        this.#progress(projectId, assignmentId);
        return { state };
      }
      // NXR-1: this is what widens what may run, so it is the signed-in owner's, against the disclosure as it was shown.
      case "assignment-delegate": {
        const projectId = this.#project(b.projectId);
        const assignmentId = text(b, "assignmentId", 80);
        this.#assertNotArchived(projectId);
        if (!e.get(projectId, assignmentId)) throw new NexusError("ASSIGNMENT_NOT_FOUND", "assignment not found");
        const on = b.on;
        if (typeof on !== "boolean") throw bad("on is true or false");
        const classes = b.classes ?? [];
        if (!Array.isArray(classes)) throw bad("classes is a list");
        const providers = this.#standIn();
        e.approvals.ownerChoice(cred, { phase: on ? "permissions delegated" : "delegated permissions taken back", projectId, assignmentId, claimed: { on, classes }, stepUp: on ? stepUpFor(route, b)!.action : null },
          (owner) => providers.setDelegation(projectId, assignmentId, on ? { classes, disclosure: b.disclosure, by: owner.id } : null));
        return { on };
      }
      case "assignment-allow-escalated": {
        const projectId = this.#project(b.projectId);
        const assignmentId = text(b, "assignmentId", 80);
        this.#assertNotArchived(projectId);
        const state = e.allowEscalated(cred, projectId, assignmentId, b.commands).state;
        this.#scheduler.reconsider();
        this.#progress(projectId, assignmentId);
        return { state };
      }
      case "completed-work-take": {
        const state = e.takeCompletedWork(cred, text(b, "projectId"), text(b, "assignmentId"), text(b, "runId", 80)).state;
        this.#scheduler.reconsider();
        this.#progress(text(b, "projectId"), text(b, "assignmentId"));
        return { state };
      }
      case "completed-work-run-again":
        e.discardCompletedWork(cred, text(b, "projectId"), text(b, "assignmentId"), text(b, "runId", 80));
        this.#scheduler.reconsider();
        this.#progress(text(b, "projectId"), text(b, "assignmentId"));
        return { saved: true };
      case "time-limits": {
        const { projectId, maxMs, ...change } = b;
        if (projectId === undefined) {
          if (Object.keys(change).length > 0) throw bad("a role's time limit needs its project");
          e.setMaxStepTime(cred, maxMs);
          return { saved: true };
        }
        if (maxMs !== undefined) throw bad("the installation's maximum is not a setting of one project");
        e.setTimeLimits(cred, this.#project(projectId), change);
        return { saved: true };
      }
      // How far an assignment is carried before the owner is asked (policy.ts).
      case "execution-policy": {
        const { projectId, ...change } = b;
        const policy = e.setExecutionPolicy(cred, this.#project(projectId), change);
        this.#scheduler.reconsider();
        return { policy };
      }
      case "assignment-recover": {
        const projectId = this.#project(b.projectId);
        const assignmentId = text(b, "assignmentId", 80);
        this.#assertNotArchived(projectId);
        const state = e.recoverFromLimit(cred, projectId, assignmentId).state;
        this.#scheduler.reconsider();
        this.#progress(projectId, assignmentId);
        return { state };
      }
      // Where generated files may be removed after a run (runner/artifacts.ts).
      case "artifact-folders": {
        const projectId = this.#project(b.projectId);
        const choice = { phase: "generated-file folders changed", projectId, assignmentId: null, claimed: { folders: b.folders }, stepUp: "files.cleanup-authority" };
        return { folders: e.approvals.ownerChoice(cred, choice, () => e.setArtifactFolders(cred, projectId, b.folders)) };
      }
      case "remove-generated-files": {
        const projectId = this.#project(b.projectId);
        const assignmentId = text(b, "assignmentId", 80);
        this.#assertNotArchived(projectId);
        const files = removalRequest(b.files);
        const choice = { phase: "files deleted", projectId, assignmentId, claimed: { files }, stepUp: "files.delete" };
        const done = e.approvals.ownerChoice(cred, choice, () => this.#standIn().removeLeftovers(cred, projectId, assignmentId, files));
        this.#progress(projectId, assignmentId);
        return done;
      }
      case "preferences": return { preferences: writePreferences(this.#db, b) };
      case "project-create": return this.#folderTurn(() => this.#createProject(b, cred));
      // What a Browse dialog shows: the names of the folders in one folder of the computer NEXUS runs on. Read-only; nothing is chosen by it.
      case "host-folders": return { listing: listFolders(b.path), freeBytes: freeAt(b.path) };
      case "project-blueprint": return this.#folderTurn(() => this.#blueprint(b));
      case "blueprint-summary": return this.#blueprintSummary(b);
      case "project-rename": return { name: e.registry.renameProject(text(b, "projectId"), refuseSecret(text(b, "name", 80), "the project name")).name };
      case "project-archive": return this.#archive(b);
      case "delivery-open": return this.#openDelivery(b);
      // What a project takes up on the disk, and the same for every project together. Read-only.
      case "project-storage": return this.#storage(this.#project(b.projectId));
      case "project-deliver": return { delivered: await this.#folderTurn(() => this.#deliver(this.#project(b.projectId), text(b, "assignmentId", 80))) };
      case "project-purge": return this.#folderTurn(() => this.#purge(this.#project(b.projectId), b, cred));
      case "project-settings": {
        const { projectId, ...patch } = b;
        const id = this.#project(projectId);
        const { archived: _kept, ...settings } = saveProjectSettings(this.#db, id, patch);
        this.#scheduler.reconsider();
        return { settings };
      }
      // NEXUS-10: how much effort AUTO may use, and an approval for one assignment to use more. Both are the owner's
      // decisions about spending and are kept with the decision log.
      case "effort-settings": {
        const { projectId, ...change } = b;
        const id = this.#project(projectId);
        const choice = { phase: "effort settings changed", projectId: id, assignmentId: null, claimed: change, stepUp: stepUpFor(route, b)?.action ?? "limits.change" };
        return { effort: e.approvals.ownerChoice(cred, choice, () => saveEffortSettings(this.#db, id, change)) };
      }
      case "effort-escalate": {
        const id = this.#project(b.projectId);
        const assignmentId = text(b, "assignmentId", 80);
        if (!e.get(id, assignmentId)) throw new NexusError("ASSIGNMENT_NOT_FOUND", "that project has no such assignment");
        const choice = { phase: "effort approval", projectId: id, assignmentId, claimed: { level: b.level }, stepUp: stepUpFor(route, b)?.action ?? "limits.change" };
        const grant = e.approvals.ownerChoice(cred, choice, (actor) => grantEffort(this.#db, id, assignmentId, b.level, { at: new Date().toISOString(), by: actor.id, assurance: actor.assurance }));
        return { grant };
      }
      case "project-continue": return this.#continue(this.#project(b.projectId));
      case "project-pause": {
        const id = text(b, "projectId");
        e.pauseProject(cred, id);
        await this.#execution?.stop(id, "project paused");
        return { paused: true };
      }
      case "project-resume": e.resumeProject(cred, text(b, "projectId")); return { paused: false };
      case "project-halt": {
        const id = text(b, "projectId");
        e.haltProject(cred, id, safeReason(b.reason, "project halted by the owner"));
        await this.#execution?.stop(id, "project halted");
        return { halted: true };
      }
      case "project-clear-halt": e.clearProjectHalt(cred, text(b, "projectId")); return { halted: false };
      case "pause-all": {
        const paused = e.pauseAll(cred);
        await this.#execution?.stop(null, "all projects paused");
        return { paused };
      }
      case "resume-all": return e.resumeEligible(cred);
      case "team": {
        const id = this.#project(b.projectId);
        const wanted = b.role === undefined ? b.team : { [String(b.role)]: b.config };
        const saved = this.#chosen(route, b, cred, id, wanted, () => (b.role === undefined ? saveTeam(this.#db, id, b.team) : saveRole(this.#db, id, b.role, b.config)));
        this.#scheduler.reconsider();
        return saved;
      }
      case "preset-apply": {
        const id = this.#project(b.projectId);
        const presetId = text(b, "presetId");
        const saved = this.#chosen(route, b, cred, id, listPresets(this.#db).find((p) => p.id === presetId)?.team, () => applyPreset(this.#db, id, presetId));
        this.#scheduler.reconsider();
        return saved;
      }
      case "preset-save": return { preset: savePreset(this.#db, b) };
      case "preset-remove": removePreset(this.#db, text(b, "id")); return { removed: true };
      case "connection-test": return { connection: testConnection(b) };
      case "connection-save": {
        const connection = saveConnection(this.#db, b);
        this.#scheduler.reconsider();
        return { connection };
      }
      case "connection-remove": removeConnection(this.#db, text(b, "id")); return { removed: true };
      case "keep-awake": {
        if (typeof b.enabled !== "boolean") throw bad("enabled must be true or false");
        setKeepAwake(this.#db, b.enabled);
        return { enabled: b.enabled };
      }
      case "limits": {
        const limits = saveLimits(this.#db, b);
        this.#scheduler.reconsider();
        return { limits };
      }
      case "execution-role": {
        const execution = this.#local();
        const id = this.#project(b.projectId);
        const role = text(b, "role", 20) as Role;
        const change: RoleChange = {};
        for (const k of ["adapter", "environment", "workspace", "terminal"] as const) if (b[k] !== undefined) change[k] = text(b, k, 40);
        if (b.browser !== undefined) {
          if (typeof b.browser !== "boolean") throw bad("browser must be true or false");
          change.browser = b.browser;
        }
        execution.setRole(id, role, change);
        this.#scheduler.reconsider();
        return { saved: true };
      }
      case "execution-workspace": return this.#folderTurn(() => this.#workspace(b));
      case "execution-switch-resolve": {
        const execution = this.#local();
        const id = this.#project(b.projectId);
        const branch = text(b, "branch", 100);
        const found = await execution.host.unfinishedSwitch(id);
        if (found === null) throw new NexusError("WORKSPACE_REFUSED", "no unfinished switch is waiting for a choice");
        if (branch !== found.from && branch !== found.to) throw new NexusError("INVALID_INPUT", `the branch must be ${found.from} or ${found.to}`);
        // The owner's decision: kept with who and when, and for a signed-in owner only with the password given for this.
        const choice = { phase: "mixed workspace resolved", projectId: id, assignmentId: null, claimed: { branch, switch: found.record }, stepUp: stepUpFor(route, b)!.action };
        this.#engine.approvals.ownerChoice(cred, choice, () => undefined);
        await execution.host.resolveSwitch(id, branch);
        return { resolved: true };
      }
      case "execution-limits": {
        const execution = this.#local();
        // No project means all projects, so a scope under another name must not pass as none.
        const stray = Object.keys(b).find((key) => !["projectId", "assignmentId", "limits"].includes(key));
        if (stray !== undefined) throw bad(`execution limits have no "${stray}"`);
        const level = b.projectId === undefined ? {} : { projectId: this.#project(b.projectId) };
        if (b.assignmentId !== undefined) {
          if (level.projectId === undefined) throw bad("an assignment's limits need its project");
          const assignmentId = text(b, "assignmentId");
          if (!e.get(level.projectId, assignmentId)) throw new NexusError("ASSIGNMENT_NOT_FOUND", `assignment ${assignmentId} not found`);
          Object.assign(level, { assignmentId });
        }
        execution.setLimits(level, b.limits);
        this.#scheduler.reconsider();
        return { limits: execution.limits(level) };
      }
      case "execution-visible": {
        const execution = this.#local();
        const id = this.#project(b.projectId);
        if (typeof b.visible !== "boolean") throw bad("visible must be true or false");
        execution.setVisibleBrowser(id, b.visible);
        return { visible: b.visible };
      }
      case "execution-stop": {
        const execution = this.#local();
        const id = b.projectId === undefined ? null : this.#project(b.projectId);
        // Stopping is a pause: the abandoned run is discarded, not counted as a failed attempt, and nothing starts again
        // until the owner resumes. A halted project is already stopped.
        if (!e.haltInfo()) {
          if (id === null) e.pauseAll(cred);
          else if (!e.projectHaltInfo(id)) e.pauseProject(cred, id);
        }
        await execution.stop(id, "stopped by the owner");
        return { stopped: true };
      }
      case "provider-check": {
        const providers = this.#standIn();
        // A check starts a program. Nothing is started while everything is halted.
        if (e.haltInfo()) throw new NexusError("HALTED", "execution is halted; clear the halt first");
        const facts = await providers.check(text(b, "id", 80), b.acceptCharges === true);
        this.#scheduler.reconsider();
        return { facts };
      }
      case "provider-approval-request": return this.#standIn().requestApproval(cred, text(b, "id", 80), b.days, b.acknowledgement);
      case "provider-approval-confirm": {
        const done = this.#standIn().confirmApproval(cred, text(b, "id", 80), text(b, "configuration", 80));
        this.#scheduler.reconsider();
        return done;
      }
      // Looking for providers asks the owner's own programs for their version and models. It calls no model and changes no connection.
      case "provider-discover": {
        if (e.haltInfo()) throw new NexusError("HALTED", "execution is halted; clear the halt first");
        return { found: await this.#standIn().discover() };
      }
      // The setup wizard's look: the files first, so that a folder that will not do is said before any program is asked.
      case "onboarding-scan": {
        if (e.haltInfo()) throw new NexusError("HALTED", "execution is halted; clear the halt first");
        const folder = typeof b.folder === "string" && b.folder.trim() !== "" ? text(b, "folder", 500).trim().replace(/^"(.*)"$/s, "$1") : null;
        const installed = await this.#standIn().installed(folder);
        return { installed, found: await this.#standIn().discover() };
      }
      case "provider-consent": {
        const done = this.#standIn().consent(cred, text(b, "id", 80), { acknowledgement: b.acknowledgement, runs: b.runs, days: b.days });
        this.#scheduler.reconsider();
        return done;
      }
      // Taking a consent back only stops things: it is never behind a password.
      case "provider-consent-withdraw": {
        const told = this.#standIn().withdrawConsent(cred, text(b, "id", 80), (id) => this.#supersedeUsing(id));
        this.#scheduler.reconsider();
        return { withdrawn: true, stopped: told.stopped };
      }
      case "provider-live-authorise": {
        const a = this.#standIn().authoriseLive(cred, text(b, "id", 80), b.runs, b.hours);
        this.#scheduler.reconsider();
        return { runsLeft: a.runsLeft, expiresAt: a.expiresAt };
      }
      // The owner's answer to the provider's own prompt. Not asked for while halted: the run is being stopped, and its prompts are refused with it.
      case "provider-prompt-answer": {
        if (b.answer !== "deny" && e.haltInfo()) throw new NexusError("HALTED", "execution is halted; nothing is allowed while it is");
        return this.#standIn().answerPrompt(cred, text(b, "id", 80), b.answer);
      }
      case "provider-approval-revoke": {
        this.#standIn().revoke(cred, text(b, "id", 80), text(b, "approvalId", 80), (id) => this.#supersedeUsing(id));
        this.#scheduler.reconsider();
        return { revoked: true };
      }
      case "provider-cost-reconcile": {
        const kind = b.kind === "run" || b.kind === "check" ? b.kind : null;
        if (kind === null || typeof b.additionalUsd !== "number") throw bad("say which run or check, and the amount in USD");
        this.#standIn().reconcile(cred, {
          kind, ref: text(b, "ref", 80), additionalUsd: b.additionalUsd,
          evidence: refuseSecret(text(b, "evidence", 500), "the evidence"), reason: refuseSecret(text(b, "reason", 500), "the reason"),
        });
        this.#scheduler.reconsider();
        return { reconciled: true };
      }
      // What was asked to run was asked of a configuration and under a consent: a change of either ends it before the change is written.
      case "provider-connection-save": {
        const saved = this.#standIn().saveConnection(cred, b, (id) => this.#supersedeUsing(id));
        this.#scheduler.reconsider();
        return saved;
      }
      case "provider-connection-remove": {
        this.#standIn().removeConnection(cred, text(b, "id", 80), (id) => this.#supersedeUsing(id));
        this.#scheduler.reconsider();
        return { removed: true };
      }
      case "provider-role": {
        const providers = this.#standIn();
        providers.settleRoleChanges((project) => this.#engine.supersedeExecution(project));
        const id = this.#project(b.projectId);
        this.#assertNotArchived(id);
        const connectionId = b.connectionId === null || b.connectionId === "" ? null : text(b, "connectionId", 80);
        const role = ROLES.find((r) => r === b.role);
        const before = role === undefined ? null : providerRole(this.#db, id, role);
        // Another connection for a role that had one is a material change of what was asked to run: the project's requests end with it.
        // One transaction: the role does not change while what was asked for the old one stands.
        const set = (): void => withTransaction(this.#db, () => { providers.setRole(id, b.role, connectionId); if (before !== connectionId) this.#engine.supersedeExecution(id); });
        if (connectionId !== null && role !== undefined && chargeableConnection(providers.offered(connectionId).connection)) {
          // The owner's choice (D9), made with the password and kept with the connection as it is now.
          const choice = { phase: "chargeable model chosen", projectId: id, assignmentId: null, claimed: { role, connectionId }, stepUp: stepUpFor(route, b)?.action ?? "team.change" };
          this.#engine.approvals.ownerChoice(cred, choice, (actor) => {
            set();
            providers.recordConsent(id, role, connectionId, { at: new Date().toISOString(), by: actor.id, assurance: actor.assurance });
          });
        } else set();
        this.#scheduler.reconsider();
        return { saved: true };
      }
      case "provider-role-configure": {
        const providers = this.#standIn();
        const id = this.#project(b.projectId);
        this.#assertNotArchived(id);
        const ended = (affected: string): void => this.#engine.supersedeExecution(affected);
        providers.settleRoleChanges(ended);
        const project = this.#engine.registry.listProjects().find((p) => p.id === id)!;
        const plan = providers.planRole({ id, name: project.name }, b.role, b, this.#engine.registry.listProjects());
        if (plan.unchanged !== null) return { connectionId: plan.unchanged, changed: false };
        // Everything about the new connection is checked before anything is written.
        const chargeable = chargeableConnection(providers.draft(plan.draft!).connection);
        const begin = (consent: { at: string; by: string; assurance: string } | null) => {
          this.#engine.supersedeExecution(id);
          return providers.beginRoleChange({ projectId: id, role: plan.role, previous: plan.previous, consent });
        };
        // The owner's choice of a model that could cost something (D9), recorded as it is where a saved connection is chosen.
        const change = chargeable
          ? this.#engine.approvals.ownerChoice(cred, { phase: "chargeable model chosen", projectId: id, assignmentId: null, claimed: { role: plan.role, providerId: b.providerId, modelId: b.modelId }, stepUp: stepUpFor(route, b)?.action ?? "connection.change" },
            (actor) => begin({ at: new Date().toISOString(), by: actor.id, assurance: actor.assurance }))
          : withTransaction(this.#db, () => begin(null));
        providers.writeRoleConnections(cred, change, plan.draft!, this.#engine.registry.listProjects());
        providers.completeRoleChange(change, ended);
        this.#scheduler.reconsider();
        return { connectionId: change.connectionId, changed: true };
      }
      case "provider-program-location": {
        this.#standIn().setProgramLocation(cred, b.providerId, b.path, (id) => this.#supersedeUsing(id));
        this.#scheduler.reconsider();
        return { saved: true };
      }
    }
  }

  /**
   * Makes a change of models. Where it selects one that could cost something, it is the owner's decision (D9): recorded
   * with who and when, in the decision log as well, and for a signed-in owner only with the password given for this.
   */
  #chosen<T>(route: RouteName, b: Body, credential: unknown, projectId: string, wanted: unknown, change: () => T): T {
    const team = typeof wanted === "object" && wanted !== null ? wanted as Partial<Record<Role, AgentConfig>> : {};
    const connections = listConnections(this.#db);
    const roles = ROLES.filter((role) => typeof team[role] === "object" && team[role] !== null && isChargeable(connections, team[role]));
    if (roles.length === 0) return change();
    const models = roles.map((role) => ({ role, modelId: String(team[role]!.modelId) }));
    const choice = { phase: "chargeable model chosen", projectId, assignmentId: null, claimed: { models }, stepUp: stepUpFor(route, b)?.action ?? "team.change" };
    return this.#engine.approvals.ownerChoice(credential, choice, (actor) => {
      const out = change();
      recordChargeable(this.#db, projectId, roles, { at: new Date().toISOString(), by: actor.id, assurance: actor.assurance });
      return out;
    });
  }

  #standIn(): ProviderService {
    if (!this.#providers) throw new NexusError("PROVIDERS_DISABLED", "providers are switched off; start NEXUS with --providers to use them");
    return this.#providers;
  }

  #local(): ExecutionService {
    if (!this.#execution) throw new NexusError("EXECUTION_DISABLED", "local execution is switched off; start NEXUS with local execution to use it");
    return this.#execution;
  }

  /**
   * A1.1: everything that associates a folder with a project, or takes one away, is done one at a time. The separation checks and the
   * registration they allow are apart in time (a folder is looked over off the event loop), and a folder that is still being registered
   * is on no record another request could be held against. So the next request is judged only when this one is on record or refused.
   */
  #folderTurn<T>(op: () => T | Promise<T>): Promise<T> {
    const turn = this.#folders.then(op);
    this.#folders = turn.catch(() => {});
    return turn;
  }

  /** Gives a project a workspace, or takes it away. Never under work that was planned against another folder. */
  async #workspace(b: Body): Promise<{ workspace: string | null }> {
    const execution = this.#local();
    const id = this.#project(b.projectId);
    if (execution.host.activeSessions({ projectId: id }).length > 0) throw new NexusError("RUN_IN_FLIGHT", "a run is using the workspace; wait for it or pause the project");
    const begun = () => this.#engine.listAssignments(id).some((a) => a.state !== "ASSIGNED");
    if (b.action === "remove") {
      const held = execution.host.workspaceOf(id);
      execution.removeWorkspace(id);
      // Work planned against the folder stays bound to it. Otherwise the record lets go too, so that another may take it.
      if (!begun() && this.#engine.registry.requireProject(id).workspaceRoot === held) this.#engine.setWorkspaceRoot(id, this.#noWorkspace(id));
      clearProviderRoles(this.#db, id);
      return { workspace: null };
    }
    if (b.action !== "create" && b.action !== "use" && b.action !== "select") throw bad("action must be create, use, select or remove");
    const fixed = () => new NexusError("WORKSPACE_IN_USE", "this project's work was planned against another folder, so its workspace cannot change");
    if (b.action === "create" && begun()) throw fixed();
    // A folder that is already there is examined off the event loop: the project is read after that, as it then is.
    // A folder the owner selected (action "select") is used where it is; with createFolder, one new empty folder is made for it first.
    // Once work was planned, only the folder it was planned against can be given back; no new folder is made to find that out.
    if (b.action === "select" && b.createFolder === true && begun()) throw fixed();
    // A1: the folder asked for is held against every blueprint folder before it is made or registered.
    const target = this.#targetOf(execution, id, b.action === "create" ? "new" : b.action === "use" ? "listed" : b.createFolder === true ? "make" : "existing", b.action === "create" ? "" : text(b, b.action === "use" ? "folder" : "path", 1024));
    if (target !== null) this.#assertApartFromBlueprints(target);
    const root = b.action === "create" ? execution.createWorkspace(id)
      : b.action === "select" ? await execution.useSelectedFolder(id, text(b, "path", 1024), b.createFolder === true)
        : await execution.useCheckedFolder(id, text(b, "folder", 64));
    if (root === this.#engine.registry.requireProject(id).workspaceRoot) return { workspace: root };
    try {
      if (begun()) throw fixed();
      this.#engine.setWorkspaceRoot(id, root);
    } catch (e) {
      execution.removeWorkspace(id);
      throw e;
    }
    execution.reserveDelivery(id, this.#engine.registry.requireProject(id).name);
    return { workspace: root };
  }

  /** Builds the delivery folder of an accepted assignment (runner/storage.ts); null where there is nothing to build one from. */
  async #deliver(projectId: string, assignmentId: string): Promise<unknown> {
    const history = this.#engine.history(projectId, assignmentId);
    const candidate = history?.candidates.find((c) => c.id === history.assignment.currentCandidateId);
    if (history?.assignment.state !== "ACCEPTED" || !candidate) throw new NexusError("DELIVERY_NOT_ACCEPTED", "only accepted work is put in the delivery folder");
    // What was verified is the folder as the Architect's last assessment of this candidate, or the run that made it, left it.
    const judged = history.runs.filter((r) => r.step === "ARCHITECT_ASSESSMENT" && r.status === "completed").at(-1);
    const unchanged = (): boolean => [judged?.id, candidate.runId].some((run) => run !== undefined && this.#providers?.workspaceAsLeftBy(projectId, run, true) === true);
    return this.#execution === undefined ? null : this.#execution.deliver(projectId, this.#engine.registry.requireProject(projectId).name, { assignmentId, candidateId: candidate.id, unchanged });
  }

  /** After the owner's acceptance. A delivery that cannot be built is recorded and shown; the acceptance stands either way. */
  async #delivering(projectId: string, assignmentId: string, state: string | null): Promise<void> {
    if (state !== "ACCEPTED") return;
    try { await this.#folderTurn(() => this.#deliver(projectId, assignmentId)); }
    catch { /* the folder can be built again from project storage */ }
  }

  async #storage(projectId: string): Promise<unknown> {
    const execution = this.#execution;
    if (execution === undefined) return { storage: null, delivered: null, purge: null, projects: [] };
    const all = this.#engine.registry.listProjects();
    const projects = [];
    for (const p of all) {
      const report = await execution.storage(p.id, p.name);
      if (report !== null) projects.push({ projectId: p.id, name: p.name, total: report.total });
    }
    const storage = await execution.storage(projectId, this.#engine.registry.requireProject(projectId).name);
    let plan = null;
    if (storage !== null && this.#finished(projectId)) {
      try { plan = { files: await execution.purgePlan(projectId), keeps: PURGE_KEEPS }; } catch { /* not now */ }
    }
    // Accepted before there was a delivery folder, or one that failed: this is what one would be built from.
    const accepted = this.#engine.listAssignments(projectId).filter((a) => a.state === "ACCEPTED").at(-1)?.id ?? null;
    return { storage, delivered: execution.delivered(projectId), accepted, purge: plan, projects, allProjects: sum(projects.map((p) => p.total)) };
  }

  /** Every assignment of the project has ended, and there is at least one: nothing is active or waiting to be taken up again. */
  #finished(projectId: string): boolean {
    const all = this.#engine.listAssignments(projectId);
    return all.length > 0 && all.every((a) => a.state === "ACCEPTED" || a.state === "REJECTED");
  }

  async #purge(projectId: string, b: Body, cred: unknown): Promise<unknown> {
    const execution = this.#local();
    if (!this.#finished(projectId)) throw new NexusError("PROJECT_NOT_COMPLETE", "development files are purged once every assignment of the project is accepted or rejected");
    const files = purgeRequest(b.files);
    const approvals = this.#engine.approvals;
    // Under the same password as deleting files. What is recorded here is that it was asked for; what became of it is recorded after.
    approvals.ownerChoice(cred, { phase: "purge of development files confirmed", projectId, assignmentId: null, claimed: { files }, stepUp: "files.delete" }, () => undefined);
    // Exactly what was shown is what is removed: a list that has changed since is shown again, not acted on.
    if (JSON.stringify(files) !== JSON.stringify(await execution.purgePlan(projectId))) throw new NexusError("PURGE_CHANGED", "what would be removed has changed; look at it again before purging");
    const done = await execution.purge(projectId);
    const phase = done.kept.length ? "development files purge incomplete" : "development files purged";
    approvals.ownerChoice(cred, { phase, projectId, assignmentId: null, claimed: { ...done }, stepUp: null }, () => undefined);
    return done;
  }

  /** The project folder, or the delivered page, of one assignment with finished work. What is opened is taken from the record, never from the request. */
  #openDelivery(b: Body): { opened: string } {
    const what = b.what;
    if (what !== "folder" && what !== "application") throw bad("what is folder or application");
    const projectId = this.#project(b.projectId);
    const view = deliveryView(this.#engine, this.#db, projectId, text(b, "assignmentId"));
    const target = !view ? null : what === "folder" ? (view.folderThere ? view.folder : null) : entryPath(view.folder, view.application ?? undefined);
    if (target === null) throw new NexusError("DELIVERY_NOT_OPENABLE", what === "folder" ? "there is no delivered work whose folder could be opened" : "there is no delivered page to open: start the application as its instructions say");
    this.#openOnHost(target);
    return { opened: what };
  }

  #project(value: unknown): string {
    if (typeof value !== "string") throw bad("projectId is required");
    return this.#engine.registry.requireProject(value).id;
  }

  #assertNotArchived(projectId: string): void {
    if (readProjectSettings(this.#db, projectId).archived) throw new NexusError("PROJECT_ARCHIVED", "the project is archived; restore it first");
  }

  /** What the record names for a project without a workspace: a folder that is not there. */
  #noWorkspace(projectId: string): string { return `C:/synthetic/${isOperational(this.#db) ? "no-workspace" : "ui-demo"}/${projectId}`; }

  /** A new synthetic project: a name, its requirements and, optionally, a team preset. */
  async #createProject(b: Body, credential: unknown): Promise<{ projectId: string }> {
    const name = refuseSecret(text(b, "name", 80).trim(), "the project name");
    const lines = typeof b.requirements === "string" ? b.requirements.split("\n").map((l) => l.trim()).filter((l) => l !== "") : [];
    if (lines.length > 30 || lines.some((l) => l.length > 500)) throw bad("give at most 30 requirements of at most 500 characters");
    for (const line of lines) refuseSecret(line, "a requirement");
    const choice = b.workspace === undefined ? "" : b.workspace;
    if (typeof choice !== "string" || !(choice === "" || choice === "new" || choice === "path" || /^folder:[A-Za-z0-9_-]{1,64}$/.test(choice))) throw bad("choose a new workspace, a folder of your own, one of the listed folders, or none");
    // A folder of the owner's own, anywhere on this computer: named in full, looked at here, and used where it is.
    const ownPath = choice === "path" ? text(b, "path", 1024) : "";
    if (choice !== "path" && (b.path !== undefined || b.createFolder !== undefined)) throw bad("a path is given only with a folder of your own");
    // An empty blueprint means none is wanted for the new project; anything else has to be a folder that can be used.
    if (b.blueprint !== undefined && typeof b.blueprint !== "string") throw bad("the blueprint folder is given by its path");
    const blueprint = b.blueprint === undefined || b.blueprint === "" ? null : this.#blueprintFolder(b.blueprint);
    const testApp = b.testApp === true;
    if (testApp && choice === "") throw bad("the test application needs a workspace");
    const execution = choice === "" ? undefined : this.#local();
    // Everything that could refuse is checked before anything is written: there is no deleting a half-made project.
    const preset = (): string => {
      if (b.presetId === undefined || b.presetId === "") return "";
      const found = listPresets(this.#db).find((p) => p.id === b.presetId);
      if (!found) throw new NexusError("PRESET_NOT_FOUND", "that preset no longer exists");
      parseTeam(this.#db, found.team);
      return JSON.stringify(found);
    };
    const chosen = preset();
    const id = `P-${randomBytes(4).toString("hex")}`;
    const registry = this.#engine.registry;
    // Without a workspace the folder name is synthetic: nothing is created on disk.
    // A1: where the project is to work is settled, and held against every blueprint folder, before anything is made or registered.
    if (execution !== undefined) {
      const target = this.#targetOf(execution, id, choice === "new" ? "new" : choice === "path" ? (b.createFolder === true ? "make" : "existing") : "listed", choice === "path" ? ownPath : choice.slice(7));
      if (target !== null) this.#assertApartFromBlueprints(target, blueprint);
    }
    const root = execution === undefined ? this.#noWorkspace(id) : choice === "new" ? execution.createWorkspace(id)
      : choice === "path" ? await execution.useSelectedFolder(id, ownPath, b.createFolder === true)
        : await execution.useCheckedFolder(id, choice.slice(7));
    // A folder that was already there was examined off the event loop: the preset is looked at again, as it now is.
    // Whatever refuses until the project is on record, the folder is given back: no other could ever release the claim.
    try {
      if (preset() !== chosen) throw new NexusError("PRESET_CHANGED", "that preset changed while the folder was being looked over; choose it again");
      registry.registerProject({ id, name, workspaceRoot: root });
    } catch (e) {
      execution?.host.unregisterWorkspace(id);
      throw e;
    }
    execution?.reserveDelivery(id, name);
    giveDefaultTeam(this.#db, id);
    if (blueprint !== null) saveBlueprint(this.#db, id, blueprint);
    // The application writes down only what the owner wrote: a project given no requirements has none, and each assignment says its own. The
    // demonstration keeps a line of its own, so that its scripted agents have something to cover.
    const written = lines.length > 0 || isOperational(this.#db) ? lines : [`Deliver ${name}.`];
    if (testApp || written.length > 0) registry.freezeRequirements(id, testApp ? GREETING_REQUIREMENTS : written.map((line, i) => ({ id: `R-${i + 1}`, text: line })));
    if (testApp) execution?.useFixtures(id);
    if (typeof b.presetId === "string" && b.presetId !== "") {
      const presetId = b.presetId;
      this.#chosen("project-create", b, credential, id, listPresets(this.#db).find((p) => p.id === presetId)?.team, () => applyPreset(this.#db, id, presetId));
    }
    return { projectId: id };
  }

  /**
   * The blueprint folder named in a request, looked at now: where it really is. Refused with the reason when it is not a folder that can
   * be read, when it is among NEXUS's own records (A3), and when it is, holds or is inside a folder a project works in (A1). Nothing is
   * written in it, now or later. `self`: the project it is for, if that exists already.
   */
  #blueprintFolder(given: unknown): string {
    const look = lookAtFolder(given);
    if (!look.ok) throw new NexusError(look.code, `The blueprint folder cannot be used. ${look.message}`);
    const kept = this.#local().host.protectedProblem(look.path);
    if (kept !== null) throw new NexusError("PATH_INVALID", `The blueprint folder cannot be used. ${kept}`);
    for (const w of this.#projectFolders()) if (overlap(w.path, look.path)) throw overlapRefusal(look.path, w.path, w.name);
    return look.path;
  }

  /** Every folder a project works in or was planned against: what the execution host holds for it, and what its record names. */
  #projectFolders(): Array<{ projectId: string; name: string; path: string }> {
    const found: Array<{ projectId: string; name: string; path: string }> = [];
    for (const p of this.#engine.registry.listProjects()) {
      const held = this.#execution?.host.workspaceOf(p.id) ?? null;
      for (const path of new Set([held, p.workspaceRoot.startsWith("C:/synthetic/") ? null : p.workspaceRoot])) if (path !== null) found.push({ projectId: p.id, name: p.name, path });
    }
    return found;
  }

  /**
   * A1: a folder a project is to work in may not be, hold or be inside any project's blueprint folder, its own included. `also`: a
   * blueprint folder being given in the same request. Asked before anything is made or registered.
   */
  #assertApartFromBlueprints(target: string, also: string | null = null): void {
    const blueprints = this.#engine.registry.listProjects().flatMap((p) => { const path = readBlueprint(this.#db, p.id); return path === null ? [] : [{ name: p.name, path }]; });
    if (also !== null) blueprints.push({ name: "this project", path: also });
    for (const bp of blueprints) if (overlap(target, bp.path)) throw overlapRefusal(bp.path, target, bp.name, true);
  }

  /** Where a workspace request would put the project's folder, without making or registering anything; null when that cannot be told yet. */
  #targetOf(execution: ExecutionService, projectId: string, kind: "new" | "listed" | "existing" | "make", given: string): string | null {
    if (kind === "new") return join(execution.host.root, "workspaces", projectId);
    if (kind === "listed") return /^[A-Za-z0-9_-]{1,64}$/.test(given) ? join(execution.host.root, "workspaces", given) : null;
    if (kind === "make") return execution.newFolderTarget(given);
    const look = lookAtFolder(given);
    return look.ok ? look.path : null; // one that cannot be used is refused, with the reason, where it is registered
  }

  /**
   * Sets or changes a project's blueprint folder (action "set", with the folder's path), or removes it (action "remove", and nothing
   * else). A4: removal is its own request. A change with no path, an empty one or one that cannot be used is refused, and the folder
   * the project has stays. Not while a run of the project is under way: a run keeps what it was started with.
   */
  #blueprint(b: Body): { blueprint: string | null; delivery: BlueprintSummary | null } {
    const id = this.#project(b.projectId);
    this.#assertNotArchived(id);
    if (b.action !== "set" && b.action !== "remove") throw bad('action must be "set" (with the path of the folder) or "remove"');
    if (b.action === "remove" && b.path !== undefined) throw bad("removing the blueprint folder takes no path; to change it, use set");
    if (b.action === "set" && (typeof b.path !== "string" || b.path.trim() === "")) throw bad("give the path of the blueprint folder; the one this project has was left as it is");
    const busy = this.#engine.listAssignments(id).some((a) => this.inFlight.has(keyOf(id, a.id))) || (this.#execution?.host.activeSessions({ projectId: id }).length ?? 0) > 0;
    if (busy) throw new NexusError("RUN_IN_FLIGHT", "a run of this project is under way; change the blueprint folder when it has ended");
    const chosen = b.action === "remove" ? null : this.#blueprintFolder(b.path);
    saveBlueprint(this.#db, id, chosen);
    return { blueprint: chosen, delivery: chosen === null ? null : summariseBlueprint(chosen) };
  }

  /** What of a project's blueprint folder would be handed over now: every document included and every entry left out, with the limits. Read-only. */
  #blueprintSummary(b: Body): { blueprint: string | null; problem: string | null; delivery: BlueprintSummary | null } {
    const chosen = readBlueprint(this.#db, this.#project(b.projectId));
    if (chosen === null) return { blueprint: null, problem: null, delivery: null };
    return { blueprint: chosen, problem: blueprintProblem(chosen), delivery: summariseBlueprint(chosen) };
  }

  #archive(b: Body): { archived: boolean } {
    const id = this.#project(b.projectId);
    if (typeof b.archived !== "boolean") throw bad("archived must be true or false");
    if (b.archived) {
      const open = this.#engine.listAssignments(id);
      if (open.some((a) => this.inFlight.has(keyOf(id, a.id)))) throw new NexusError("RUN_IN_FLIGHT", "a run is in flight; pause the project or wait for it first");
      if (open.some((a) => this.#engine.approvals.openRequest(id, a.id) !== null)) throw new NexusError("DECISIONS_PENDING", "this project has decisions waiting; answer them before archiving");
    }
    setArchived(this.#db, id, b.archived);
    this.#scheduler.forget(id);
    return { archived: b.archived };
  }

  /**
   * Why an assignment that has not been started may not be, or null. Operational use: it says what it requires, and no role is without a provider
   * connection (in every mode: or has one that was removed). Asked before anything changes, so that the owner is told and not shown a step that stopped.
   */
  #startRefusal(projectId: string, assignmentId: string): NexusError | null {
    const found = this.#engine.get(projectId, assignmentId);
    if (found && isOperational(this.#db) && !this.#engine.registry.getSnapshot(projectId, found.snapshotId)?.requirements.some(isAssignmentRequirement)) {
      return new NexusError("REQUIREMENTS_REQUIRED", "say what this assignment requires before starting it: open View / edit assignment in the Assignment menu");
    }
    const refusal = this.#providers?.startRefusal(projectId) ?? null;
    return refusal === null ? null : new NexusError("ROLE_NOT_CONFIGURED", refusal);
  }

  /** The one way the application starts an assignment: one at a time or as part of its project. */
  #startAssignment(projectId: string, assignmentId: string) {
    const refusal = this.#startRefusal(projectId, assignmentId);
    if (refusal) throw refusal;
    return this.#engine.start(projectId, assignmentId).state;
  }

  /** Starts whatever in the project is ready, without waiting for it. The engine's limits and holds still apply. */
  #continue(projectId: string): { started: string[]; notStarted?: Array<{ assignmentId: string; reason: string }> } {
    const e = this.#engine;
    this.#assertNotArchived(projectId);
    if (e.isHalted()) throw new NexusError("HALTED", "execution is halted; clear the halt first");
    if (e.projectHaltInfo(projectId)) throw new NexusError("PROJECT_HALTED", "the project is halted; clear its halt first");
    if (e.projectPauseInfo(projectId)) throw new NexusError("PROJECT_PAUSED", "the project is paused; resume it first");
    const started: string[] = [];
    const refused: Array<{ assignmentId: string; error: NexusError }> = [];
    const held: Array<{ assignmentId: string; reason: string }> = [];
    for (const a of e.listAssignments(projectId)) {
      if (this.inFlight.has(keyOf(projectId, a.id))) continue;
      // One that may not start is left as it is and said; the others go on. One already under way is continued as it stands.
      const error = a.state === "ASSIGNED" ? this.#startRefusal(projectId, a.id) : null;
      if (error) { refused.push({ assignmentId: a.id, error }); continue; }
      const state = a.state === "ASSIGNED" ? this.#startAssignment(projectId, a.id) : a.state;
      if (!isAgentStep(state)) continue;
      const reason = e.heldReason(projectId, a.id)?.reason;
      this.#scheduler.kick(projectId, a.id);
      if (reason === undefined) started.push(a.id);
      else held.push({ assignmentId: a.id, reason });
    }
    if (started.length === 0 && held.length === 0 && refused.length > 0) throw refused[0]!.error;
    if (started.length === 0 && held.length === 0) throw new NexusError("NOTHING_TO_CONTINUE", "nothing is ready to run here: the work is waiting for a decision, finished or already running");
    const notStarted = [...refused.map((x) => ({ assignmentId: x.assignmentId, reason: x.error.message })), ...held];
    return { started, ...(notStarted.length > 0 ? { notStarted } : {}) };
  }

  /**
   * An authorisation taken back from one connection ends the requests to run of the projects that depend on it: those with
   * any role on it, since a later step of theirs would need it. Other projects are not touched.
   */
  #supersedeUsing(connectionId: string): void {
    // All the projects that depend on it, or none.
    withTransaction(this.#db, () => {
      for (const p of this.#engine.registry.listProjects()) {
        if (ROLES.some((role) => providerRole(this.#db, p.id, role) === connectionId)) this.#engine.supersedeExecution(p.id);
      }
    });
  }

  #binding(b: Body) {
    return {
      requestId: text(b, "requestId"), projectId: text(b, "projectId"), assignmentId: text(b, "assignmentId"),
      requirementsDigest: text(b, "requirementsDigest"), candidateId: nullableText(b, "candidateId"), requestedDecision: text(b, "requestedDecision"),
    };
  }

  /**
   * What the owner has just authorised goes to the next role by itself (to the next decision). The scheduler starts no second run beside one under
   * way, and a halt or a pause stops it as it stops any run. Where the step is not admitted, the request is remembered and the reason is shown.
   */
  #progress(projectId: string, assignmentId: string): void {
    const a = this.#engine.get(projectId, assignmentId);
    if (a && isAgentStep(a.state)) this.#scheduler.kick(projectId, assignmentId);
  }

  /** Starts a run without waiting for it, refusing now what the engine would refuse, and saying why a step is not admitted. */
  #launch(b: Body, single: boolean): { started: boolean; waiting?: string } {
    const projectId = this.#project(b.projectId);
    const id = text(b, "assignmentId");
    const e = this.#engine;
    this.#assertNotArchived(projectId);
    if (e.isHalted()) throw new NexusError("HALTED", "execution is halted; clear the halt first");
    if (e.projectHaltInfo(projectId)) throw new NexusError("PROJECT_HALTED", "the project is halted; clear its halt first");
    if (e.projectPauseInfo(projectId)) throw new NexusError("PROJECT_PAUSED", "the project is paused; resume it first");
    const a = e.get(projectId, id);
    if (!a) throw new NexusError("ASSIGNMENT_NOT_FOUND", `assignment ${id} not found`);
    if (!isAgentStep(a.state)) throw new NexusError("ILLEGAL_TRANSITION", `nothing runs in state ${a.state}`);
    if (this.inFlight.has(keyOf(projectId, id))) throw new NexusError("RUN_IN_FLIGHT", "a run is already in flight for this assignment");
    const held = e.heldReason(projectId, id);
    // Asked for all the same: it is remembered, and goes on when the reason is removed.
    this.#scheduler.kick(projectId, id, single);
    return held === null ? { started: true } : { started: false, waiting: held.reason };
  }

  async #drive(b: Body, untilWait: boolean): Promise<unknown> {
    const projectId = text(b, "projectId");
    const id = text(b, "assignmentId");
    const r = await this.#scheduler.drive(projectId, id, !untilWait);
    const waiting = r.waiting === undefined ? {} : { waiting: r.waiting };
    return untilWait ? { state: r.state, ...waiting } : { ran: r.ran, discarded: r.discarded, state: r.state, ...waiting };
  }
}
