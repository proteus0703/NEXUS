import type { Fix } from "./fix.ts";
import { assignmentText, isAssignmentRequirement } from "./requirements.ts";
import { randomBytes } from "node:crypto";
import type { Db } from "./db.ts";
import { allRows, getRow, withTransaction } from "./db.ts";
import type { DocumentTypes, Evidence, ContinuationRequest, CorrectionRequest, ImplementationReport, ReviewRequest, VerificationResult } from "./documents.ts";
import { NexusError } from "./errors.ts";
import { digestOf } from "./digest.ts";
import { ProjectRegistry, evidenceFiles, isInsideBoundary, isWithinAllowed, type Project, type ProjectConfig, type Requirement, type Snapshot } from "./registry.ts";
import {
  applyTransition, createAssignment, rebindAssignment, retitleAssignment, getAssignment, listAssignments, listTransitions, patchAssignment,
  type Actor, type AgentBindings, type Assignment, type Assurance,
} from "./assignments.ts";
import { ApprovalBroker, type OwnerAuthenticator } from "./approvals.ts";
import { validate, type SchemaError, type SchemaName } from "./schemas.ts";
import { addToDelegation, classify, currentDelegation, revokeDelegation, decide, FORM_NAMES, offeredToOwner, permissions, recordPermission, workspaceOfAssignment, type PermissionRecord, type Places } from "./delegation.ts";
import { redact } from "./redact.ts";
import { bounded, effectivePolicy, parsePolicyChange, policyKey, policySet, recorded, type ExecutionPolicy } from "./policy.ts";
import { activityKey, assessmentRecord, removedKey, type RunEvidence } from "./record.ts";
import { handover, placeless } from "./handover.ts";
import { artifactFolder, artifactsKey } from "./runner/artifacts.ts";
import { isAgentStep, isTerminal, nextState, type AgentStep, type Event, type State } from "./workflow.ts";
import { RUN_LIMITS, type AgentAdapter, type AgentContext, type AgentRequest, type AgentResponse, type Role, type RunLimit, type RunRecorder } from "./agents.ts";
import {
  describeStepTime, maxStepMs, parseStepTimeChange, STEP_TIME_MAX_KEY, STEP_TIME_ROLES, stepTime, stepTimeKey, stepTimes,
  stepTimeValue, type StepTime, type StepTimes,
  type RunTime,
} from "./steptime.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rejected = (code: string, path: string, message: string, security?: string): Accepted => ({ ok: false, code, errors: [{ path, code, message }], security });

/** An adapter response is untrusted: it must carry a known status and an integer turn count of at least 0. */
function parseResponse(raw: unknown): AgentResponse | null {
  if (!isRecord(raw)) return null;
  const { status, turns, output, reason, security, changed, unattempted, limit, workspaceState } = raw;
  if (status !== "completed" && status !== "blocked" && status !== "failed") return null;
  if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 0) return null;
  if (changed !== undefined && !(Array.isArray(changed) && changed.every((p) => typeof p === "string"))) return null;
  // "Nothing was attempted" is not taken where the answer itself shows work: it would keep that work out of the bounds.
  const nothingDone = unattempted === true && status === "blocked" && turns === 0 && !(changed as string[] | undefined)?.length;
  return {
    status, turns, output, reason: typeof reason === "string" ? reason : undefined,
    security: typeof security === "string" && PROVIDER_VIOLATION.test(security) ? security : undefined,
    changed: changed as string[] | undefined,
    unattempted: nothingDone,
    ...(typeof workspaceState === "string" ? { workspaceState } : {}),
    ...(status !== "completed" && RUN_LIMITS.includes(limit as RunLimit) ? { limit: limit as RunLimit } : {}),
  };
}

const ENGINE: Actor = { kind: "engine", id: "engine" };
const TIMEOUT = Symbol("timeout");
/** Agent-supplied text is untrusted: bound it and fall back to a fixed message when it is not usable text. */
const reasonText = (v: unknown, fallback: string): string => (typeof v === "string" && v.trim() !== "" ? v.trim() : fallback);

export interface RecoveryRecord { projectId: string; assignmentId: string; runId: string; outcome: "interrupted" | "failed" | "awaiting-owner-decision" | "left-suspended" }
/** What Engine.autoRecover did. `retried`: a provider program that could not be started is being tried again. */
export type AutoRecovery =
  | { outcome: "idle" }
  | { outcome: "waiting" | "retry-later"; why: string }
  | { outcome: "resumed" | "used"; retried: boolean };
export interface StepResult { ran: boolean; discarded?: boolean; deferred?: { reason: string; retryable: boolean }; assignment: Assignment }
export interface RunRequest {
  projectId: string; assignmentId: string; role: Role; step: AgentStep;
  /** Set where a provider connection runs the role, not the team's choice of a model. */
  viaConnection?: true;
}
export interface RunInfo extends RunRequest {
  runId: string;
  /** What the run is asked to do, in the words effort is chosen by (NEXUS-10). Read inside NEXUS only. */
  task?: { texts: readonly string[]; context?: readonly string[]; cycle: number };
}
/** `maxMs`: the run may start, and may take no longer than this. */
export type Admission = { ok: true; maxMs?: number } | { ok: false; reason: string; retryable: boolean; fix?: Fix };
export type { Fix };
/** A step asked for while the program of a stopped run has not ended waits for it. */
const STOPPED_RUN = "the run that was stopped has not ended yet: the step can run again when it has";
/**
 * Optional extension points (NEXUS-04A). Neither can authorise anything: admit() can only refuse to start a run, and
 * runPrepared() is told about a run inside the transaction that records it.
 */
export interface EngineHooks {
  admit?(request: RunRequest): Admission;
  /** What a provider's own record holds of an assignment's runs, for the assessing Architect. */
  evidence?(projectId: string, assignmentId: string): RunEvidence[];
  /** Where the project's folder really is, so that it can be left out of what is handed on. */
  folderOf?(projectId: string): string | null;
  /** Files outside the plan that the assignment's runs made and that are still there. */
  leftovers?(projectId: string, assignmentId: string): Array<{ path: string; sha256: string }>;
  runPrepared?(info: RunInfo): void;
  /** Whether a provider's own record says this run completed: asked about a run that an earlier process left unfinished. */
  finished?(runId: string): boolean;
  /** Whether a provider was asked to do this run's work: from then on it may have been charged, however the run ends. */
  asked?(runId: string): boolean;
  /**
   * Whether the project's workspace holds, byte for byte, what this implementer's run left when it ended, by a record made at that moment that
   * the engine did not write (a provider run's own digest). `fresh`: look now, not at something remembered. Absent or false: not known, and
   * a refused implementation is then never offered again.
   */
  leftAsItWas?(run: { projectId: string; runId: string }, fresh: boolean): boolean;
  /**
   * Whether it is certain that this run was not carried out: nothing was sent to a provider, or its program never started.
   * `after`: the run was cut off with NEXUS ("interruption"), or ended by itself without doing its work ("refusal"), where
   * only a reason that may pass with time counts. Absent or false: not certain, and the run is not repeated by itself.
   */
  neverExecuted?(run: { projectId: string; role: Role; runId: string }, after: "interruption" | "refusal"): boolean;
}
/** Work that was finished when its run was cut off, and waits for the owner. `why` says why it cannot be used. */
export interface CompletedWork {
  /** Taking it reopens the blocked assignment: nothing has to be approved first. */
  reopens?: boolean;
  runId: string; step: AgentStep; at: string; turns: number | null; usable: boolean; why?: string;
  /** Set for an answer that was refused and that the judgement as it is now accepts: what it was refused for. */
  refused?: string;
}
export interface RunStop { requestedAt: string | null; reason: string; returnedAt: string | null; unconfirmed?: string }
export interface ProjectHold { at: string; by: string; reason: string }
export interface ProjectPause { at: string; by: string; scope: "project" | "global"; assignments: string[] }
/** Counts the times the owner stopped work or took an authorisation back: everywhere, and for one project. */
const REVISED_KEY = (projectId: string, assignmentId: string): string => `requirements_revised_after:${projectId}/${assignmentId}`;
const STOPS_KEY = (projectId: string | null) => (projectId === null ? "stop_generation" : `stop_generation:${projectId}`);
const HALT_KEY = (projectId: string) => `project_halt:${projectId}`;
const PAUSE_KEY = (projectId: string) => `project_pause:${projectId}`;
/** The finished answer of a run that was not taken, and the fact of finished work whose answer was not read. */
/** A run that does not count against its step's attempts: it was ended at a turn limit, or it was the Architect's look at one. */
const CONTINUED_KEY = (runId: string) => `run_continued:${runId}`;
/** What is carried from a run a limit ended to the next run of the same step. */
const CONTINUATION_KEY = (projectId: string, assignmentId: string) => `continuation:${projectId}/${assignmentId}`;
/** A finished run adopted after a limit ended its assignment: its own record is left as it was. */
const ADOPTED_KEY = (runId: string) => `run_adopted:${runId}`;
interface Continuation { step: "IMPLEMENTATION" | "CORRECTION" | AgentStep; cycle: number; reason: string; files: string[]; stalls: number; count: number; since: number; guidance?: string;
  /** Folder states and files already seen in this step, the Architect's looks at it, and an earlier run's own report. */
  states?: string[]; seen?: string[]; reviews?: number; report?: string }
/** Consecutive runs without a changed file before the Architect looks, and before the owner is asked. */
const STALLS_FOR_ARCHITECT = 2, STALLS_FOR_OWNER = 3, CONTINUATIONS_PER_REVIEW = 3, READING_STALLS_FOR_OWNER = 2;
/** The same requirements rejected on this many candidates running is no progress. */
const SAME_REJECTIONS = 3;
/** What an earlier version did to a finished run whose turns passed the project's number. */
const TURN_BOUND_ERROR = "turn bound exceeded";
/** How a run is refused for changes outside the plan's paths. */
/** Why a review's requirement checks cannot be taken with the rest of it, or null. */
function reviewChecks(o: DocumentTypes["reviewFindings"], required: ReadonlySet<string>): string | null {
  if (!o.checks) return "the review gives no checks: one entry is needed for every requirement, with met, unmet or unverified";
  const seen = new Map<string, string>();
  for (const k of o.checks) {
    if (seen.has(k.requirementId)) return `more than one check for requirement ${k.requirementId}`;
    if (!required.has(k.requirementId)) return `a check names ${k.requirementId}, which is no requirement of this assignment`;
    seen.set(k.requirementId, k.result);
  }
  const missing = [...required].filter((r) => !seen.has(r));
  if (missing.length > 0) return `no check for requirement ${missing.join(", ")}`;
  const blocking = new Set(o.findings.filter((f) => f.severity === "blocking").flatMap((f) => f.requirementIds));
  for (const [requirement, result] of seen) {
    if (result === "unmet" && o.verdict === "pass") return `the verdict is pass, but ${requirement} is checked as unmet`;
    if (result === "unmet" && !blocking.has(requirement)) return `${requirement} is checked as unmet, but no blocking finding names it`;
    if (result === "met" && blocking.has(requirement)) return `${requirement} is checked as met, but a blocking finding names it`;
  }
  return null;
}
const OUTSIDE_ERROR = "the workspace holds changes outside the authorised paths";
const blockedWork = (error: string | undefined): boolean => error?.startsWith(TURN_BOUND_ERROR) === true || error?.startsWith(OUTSIDE_ERROR) === true
  // Refused only for a length ceiling NEXUS no longer has.
  || error?.startsWith("LENGTH@") === true;
/** An answer that was recorded and never judged on its merits: it may be judged now. */
const unjudged = (r: { status: string; error: string | null }): boolean => r.status === "invalid" || (r.status === "failed" && r.error?.startsWith(TURN_BOUND_ERROR) === true);
/** The owner's own act that lets a step run although its attempts are used. */
const OWNER_RETRIES = ["UNBLOCK_RETRY", "RECOVER_RETRY", "RECOVERY_ACKNOWLEDGED"];
/** The Architect's looks at one unfinished step before the owner is asked whether it is getting anywhere. */
const REVIEWS_BEFORE_OWNER = 3;
const RESULT_KEY = (runId: string) => `run_result:${runId}`;
const SPENT_KEY = (runId: string) => `run_spent:${runId}`;
/** The owner chose to run a step again rather than use this run's work. */
const DECLINED_KEY = (runId: string) => `run_declined:${runId}`;
/** The finding by which a correction is told of the Architect's rejection of the delivery instructions. */
export const DELIVERY_FINDING = "DELIVERY-1";
/** Set when an assignment is made: its work is handed over with delivery instructions. An earlier assignment has none and owes none. */
const DELIVERY_KEY = (projectId: string, id: string) => `delivery_required:${projectId}/${id}`;
/** What a run's answer was refused for, before the owner had the same answer judged again and it was accepted. */
const REJUDGED_KEY = (runId: string) => `run_rejudged:${runId}`;
const STOP_KEY = (runId: string) => `run_stop:${runId}`;
/** The security events already recorded of a run, so that each is recorded once. */
const EVENTS_KEY = (runId: string) => `run_events:${runId}`;
const MAX_KEPT_CHARS = 2_000_000;
const PROVIDER_VIOLATION = /^PROVIDER_[A-Z_]{2,50}$/;
const UNREAD = "NEXUS had not finished reading what the run did, so it cannot be used";
/** The time limit a run was given. */
export const RUN_LIMIT_KEY = (runId: string) => `run_limit:${runId}`;
/** Marks a run that was refused before anything was done. */
export const UNATTEMPTED_KEY = (runId: string) => `run_unattempted:${runId}`;
/**
 * A refused start whose answer was set aside, because the assignment had moved by then. It uses up nothing either,
 * and is not marked as above: an adapter reads that mark as "the engine recorded this answer and acted on it".
 */
export const SET_ASIDE_KEY = (runId: string) => `run_unattempted_unread:${runId}`;
/** Marks a run that a clean stop of NEXUS cut off. */
const STOPPED_KEY = (runId: string) => `run_stopped:${runId}`;
type Outcome = { kind: "response"; response: unknown } | { kind: "threw"; error: unknown } | { kind: "timeout" };
type Problem = { path: string; code: string; message: string };
type Accepted =
  | { ok: true; commit: () => void; event: Event; blockReason?: string; afterCommit?: () => void }
  | { ok: false; code: string; errors: Problem[]; security?: string };

interface FindingRow { candidate_id: string; run_id: string; finding_id: string; severity: string; requirement_ids_json: string; description: string }
interface SessionRow { id: string; role: Role; agent_id: string; adapter: string; status: string; created_at: string }
interface RunRow {
  id: string; project_id: string; assignment_id: string; session_id: string; step: State; attempt: number; cycle: number; status: string;
  turns: number | null; error: string | null; output_json: string | null; input_json: string | null; started_at: string; ended_at: string | null;
}
/** The answer a refused run gave, as its record keeps it. Null when the record holds none. */
function refusedAnswer(r: RunRow): AgentResponse | null {
  if (r.output_json === null) return null;
  try { return { status: "completed", output: JSON.parse(r.output_json) as unknown, turns: r.turns ?? 0 }; } catch { return null; }
}
interface CandidateRow { id: string; ordinal: number; digest: string; run_id: string; created_at: string }
interface SecurityEventRow { type: string; detail_json: string; created_at: string }
/** What is known of a run without its request: enough to judge its answer, also in a later process. */
interface RunIdentity { runId: string; sessionId: string; projectId: string; assignmentId: string; role: Role; step: AgentStep; attempt: number }
interface Prepared extends RunIdentity { baseSeq: number; req: AgentRequest; adapter: AgentAdapter; cancel: AbortController; time: RunTime }

const ROLE_OF: Record<AgentStep, Role> = {
  ARCHITECTURE_ASSESSMENT: "architect", ARCHITECT_ASSESSMENT: "architect", IMPLEMENTATION: "implementer",
  CORRECTION: "implementer", INDEPENDENT_REVIEW: "reviewer", DELEGATION_DECISION: "architect", CONTINUATION_DECISION: "architect", VERIFICATION_BRIEFING: "architect",
};
/** The Architect's instructions for the review of a candidate, and for the correction of one. */
const BRIEF_KEY = (projectId: string, candidateId: string) => `review_brief:${projectId}/${candidateId}`;
const INSTRUCTED_KEY = (projectId: string, candidateId: string) => `correction_instructions:${projectId}/${candidateId}`;
/** An answer waiting to be repaired by its author, and the faults already put back to it at this step. */
const REPAIR_KEY = (projectId: string, id: string) => `repair:${projectId}/${id}`;
interface Repair { step: AgentStep; cycle: number; seen: string[]; last?: string[]; count?: number; errors: string; answer: string }
/**
 * What is wrong, without the words that change from one answer to the next: positions in lists, the names an agent made up for its own
 * tasks and findings, and whatever it wrote that the message quotes back.
 */
function faultKind(e: { code: string; path: string; message: string }): string {
  const parts = (e.path || "$").split(".");
  // `tasks.<id>` and `findings.<id>` name a thing by what its author called it.
  const where = (parts[0] === "tasks" || parts[0] === "findings") && parts.length > 1 && !/^\d+$/.test(parts[1]!) ? parts[0] : parts.findLast((p) => !/^\d+$/.test(p)) ?? "$";
  const what = e.message.replace(/"[^"]*"/g, "*").replace(/\b(requirement|path|file|findings?) [^\s,;:]+/gi, "$1 *").replace(/^\S+(?= is checked)/, "*").replace(/:.*$/s, "").replace(/\S*\d\S*/g, "*").replace(/\*([, ]+\*)+/g, "*");
  return `${e.code}@${where}: ${what}`;
}
/** Refusals that are about what was done or claimed, not about how it was written. */
const NOT_A_FORMAT_FAULT = ["BOUNDARY_VIOLATION", "INDEPENDENCE", "INTERNAL", "SELF_APPROVAL_ATTEMPT"];
/** Decisions in a row that allowed nothing: after this many, what still waits goes to the owner. */
const EMPTY_CONSULTATIONS = 2;
const DELEGATED = "DELEGATED-";
/** An assessment run that ended in a question rather than a verdict to act on: not an attempt, so that running it again is always real. */
const UNVERIFIED_KEY = (runId: string) => `run_unverified:${runId}`;
/**
 * Only an unmet result the Architect classed as the work's own fault is corrected by itself. One classed as operational or unclear, or not
 * classed at all, is neither corrected nor passed: the assignment stops and the owner is told (V-4).
 */
type Judged = { result: string; cause?: string };
const isDefect = (x: Judged | undefined): boolean => x?.result === "unmet" && x.cause === "implementation";
/** What the owner may still send to the Implementer by their own choice: everything unmet but what was plainly no fault of the work. */
const ownerMaySend = (x: Judged | undefined): boolean => x?.result === "unmet" && x.cause !== "operational";
const short = (digest: string): string => digest.slice(7, 19);

/** What a decision run was asked about, or what a continuation after one was given, in words; undefined for every other run. */
function askedOf(step: string, inputJson: string | null): string[] | undefined {
  if (step !== "DELEGATION_DECISION" && step !== "CORRECTION") return undefined;
  let input: unknown;
  try { input = JSON.parse(inputJson ?? "null"); } catch { return undefined; }
  if (!isRecord(input)) return undefined;
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);
  const found = step === "DELEGATION_DECISION" ? list(input.requests).map((r) => String(r.command))
    : list(input.blockingFindings).filter((f) => String(f.id).startsWith(DELEGATED)).map((f) => String(f.description));
  return found.length > 0 ? found : undefined;
}

export class Engine {
  readonly registry: ProjectRegistry;
  readonly approvals: ApprovalBroker;
  #db: Db;
  #now: () => string;
  #agents = new Map<string, AgentAdapter>();
  #auth: OwnerAuthenticator;
  #inflight = new Set<string>();
  /** Assignments whose adapter has not returned, also after the engine stopped waiting for it. */
  #working = new Set<string>();
  #stoppedEnded = new Set<() => void>();
  /** Runs this process is waiting on, so that a halt or pause can tell them to stop. */
  #running = new Map<string, { projectId: string; assignmentId: string; sessionId: string; step: AgentStep; baseSeq: number; cancel: AbortController }>();
  /** Set by shutDown(): nothing more is started, and nothing a run still returns is a result. */
  #stopping = false;
  #hooks: EngineHooks;
  /** The run whose refused answer is being judged again, while that is done: its end time is not written anew. */
  #rejudging: string | null = null;
  /** The adopted run whose record stays as it is while its answer is applied. */
  #adopting: string | null = null;

  /**
   * The Implementer's provider as it is now, for judging what a delegation still covers (delegation.ts): set where providers are.
   * Without it, or with null, no decision can be applied and what waited goes to the owner.
   */
  delegationContext?: (projectId: string) => { configuration: string; folderFixed: boolean; places: Places } | null;

  constructor(opts: { db: Db; agents: AgentAdapter[]; authenticator: OwnerAuthenticator; now?: () => string; hooks?: EngineHooks }) {
    this.#db = opts.db;
    this.#hooks = opts.hooks ?? {};
    this.#now = opts.now ?? (() => new Date().toISOString());
    this.#auth = opts.authenticator;
    for (const a of opts.agents) this.#agents.set(a.agentId, a);
    this.registry = new ProjectRegistry(opts.db, this.#now);
    this.approvals = new ApprovalBroker(opts.db, { authenticator: opts.authenticator, now: this.#now });
  }

  // ---- registry passthrough -------------------------------------------------------------------------------
  registerProject(input: { id: string; name: string; workspaceRoot: string; config?: Partial<ProjectConfig> }): Project {
    return this.registry.registerProject(input);
  }
  freezeRequirements(projectId: string, reqs: Requirement[]): Snapshot { return this.registry.freezeRequirements(projectId, reqs); }

  /** Only while nothing has been planned or built: a plan, its evidence and its review are bound to the workspace. */
  setWorkspaceRoot(projectId: string, workspaceRoot: string): Project {
    this.registry.requireProject(projectId);
    const begun = listAssignments(this.#db, projectId).find((a) => a.state !== "ASSIGNED");
    if (begun) throw new NexusError("WORKSPACE_IN_USE", `the workspace cannot change: assignment ${begun.id} has already started`);
    return this.registry.setWorkspaceRoot(projectId, workspaceRoot);
  }

  // ---- assignments ----------------------------------------------------------------------------------------
  createAssignment(projectId: string, input: { title: string; agents: AgentBindings; snapshotId?: string; requirements?: Requirement[] }): Assignment {
    this.#assertNotHalted();
    if (!input || typeof input.agents !== "object" || input.agents === null) throw new NexusError("INVALID_INPUT", "agent bindings are required");
    for (const k of ["architect", "implementer", "reviewer"] as const) {
      const v: unknown = input.agents[k]; // untrusted at runtime even though typed
      if (typeof v !== "string" || v.trim() === "") throw new NexusError("INVALID_INPUT", `the ${k} must be bound to a non-empty agent id`);
    }
    const project = this.registry.requireProject(projectId);
    this.#assertProjectNotHalted(projectId);
    const own = input.requirements ?? [];
    // With requirements of its own the assignment gets a snapshot of the project's and its own; without, the project's alone: never another assignment's.
    const given = input.snapshotId ? this.registry.getSnapshot(projectId, input.snapshotId) : own.length > 0 ? null : this.registry.projectSnapshot(projectId);
    if (!given && own.length === 0) throw new NexusError("SNAPSHOT_NOT_FOUND", "no frozen requirement snapshot is available for this project");
    const { architect, implementer, reviewer } = input.agents;
    if (new Set([architect, implementer, reviewer]).size !== 3) throw new NexusError("ROLE_INDEPENDENCE", "architect, implementer and reviewer must be three different agents");
    for (const [role, id] of Object.entries(input.agents) as Array<[Role, string]>) {
      const ad = this.#agents.get(id);
      if (!ad) throw new NexusError("AGENT_NOT_REGISTERED", `agent ${id} is not registered`);
      if (ad.role !== role) throw new NexusError("ROLE_MISMATCH", `agent ${id} plays ${ad.role}, not ${role}`);
    }
    return withTransaction(this.#db, () => {
      const snapshot = given ?? this.registry.freezeRequirements(projectId, [...this.registry.projectRequirements(projectId), ...own]);
      const made = createAssignment(this.#db, this.#now, { projectId, snapshot, title: input.title, agents: input.agents, maxCorrectionCycles: (effectivePolicy(this.#db, project).maxCorrectionCycles ?? 0) });
      this.#setMeta(DELIVERY_KEY(projectId, made.id), true);
      return made;
    });
  }

  /** Whether this assignment's work is owed delivery instructions (see DELIVERY_KEY). */
  deliveryRequired(projectId: string, id: string): boolean { return this.#getMeta<boolean>(DELIVERY_KEY(projectId, id)) === true; }

  /**
   * The owner changes what an assignment requires, or its title. The title alone changes nothing that was planned or approved. A change of the
   * requirements is a new snapshot: after planning it voids the plan, the open question and what was asked to run, and the assignment goes back to
   * the Architect. What was built stays in the workspace and in the record.
   */
  reviseRequirements(credential: unknown, projectId: string, id: string, input: { requirements: Requirement[]; title?: string }): { revised: boolean; assignment: Assignment } {
    const actor = this.#owner(credential, "reviseRequirements", projectId, id);
    this.#assertNotHalted();
    this.#assertProjectNotHalted(projectId);
    const a = this.#require(projectId, id);
    if (isTerminal(a.state)) throw new NexusError("ASSIGNMENT_FINAL", `this assignment is ${a.state.toLowerCase()} and stays as it is: make a new assignment for further work`);
    const current = this.registry.getSnapshot(projectId, a.snapshotId);
    if (!current) throw new NexusError("SNAPSHOT_NOT_FOUND", "the assignment's requirement snapshot is missing");
    const revised = assignmentText(input.requirements) !== assignmentText(current.requirements);
    if (revised) {
      const refusal = this.revisionRefusal(a);
      if (refusal) throw new NexusError(refusal.code, refusal.message);
    }
    return withTransaction(this.#db, () => {
      if (input.title !== undefined && input.title !== a.title) retitleAssignment(this.#db, this.#now, projectId, id, input.title);
      if (revised) {
        const next = this.registry.freezeRequirements(projectId, [...current.requirements.filter((r) => !isAssignmentRequirement(r)), ...input.requirements]);
        // Nothing was asked to run for an assignment that was never started, so another assignment's request is not ended for it.
        const planned = a.state !== "ASSIGNED" && !(a.state === "PAUSED" && a.suspendedFrom === "ASSIGNED");
        const open = this.approvals.openRequest(projectId, id);
        if (open) this.approvals.supersede(open.id);
        rebindAssignment(this.#db, this.#now, projectId, id, next);
        if (planned) {
          this.supersedeExecution(projectId);
          const last = getRow<{ n: number | null }>(this.#db, "SELECT max(rowid) n FROM agent_runs WHERE project_id=? AND assignment_id=?", projectId, id)?.n ?? 0;
          this.#setMeta(REVISED_KEY(projectId, id), last);
        }
        applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "REQUIREMENTS_REVISED", actor, reason: `requirements revised: ${current.id} replaced by ${next.id}` });
      }
      return { revised, assignment: this.#require(projectId, id) };
    });
  }

  /** Why an assignment's requirements cannot be changed as things stand; null when they can. */
  revisionRefusal(a: Assignment): { code: string; message: string } | null {
    const say = (code: string, message: string) => ({ code, message });
    if (isTerminal(a.state)) return say("ASSIGNMENT_FINAL", `this assignment is ${a.state.toLowerCase()} and stays as it is: make a new assignment for further work`);
    if (a.state === "HALTED") return say("HALTED", "the assignment is halted: clear the halt first");
    if (a.state === "INTERRUPTED" || a.interruptedRunId !== null) return say("RECOVERY_DECISION_REQUIRED", "a run of this assignment was interrupted: decide about it first");
    if (isAgentStep(a.state)) return say("PAUSE_FIRST", "work is under way: pause the assignment first, then change its requirements");
    if (this.#working.has(`${a.projectId}/${a.id}`) || this.#db.prepare("SELECT 1 FROM agent_runs WHERE project_id=? AND assignment_id=? AND status='running'").get(a.projectId, a.id)) {
      return say("RUN_IN_FLIGHT", "the run that was stopped has not ended yet: change the requirements when it has");
    }
    return null;
  }

  /** Runs up to here were made for requirements that have since been changed: they use no attempt and their work is not offered. They stay on record. */
  #revisedAfter(projectId: string, id: string): number { return this.#getMeta<number>(REVISED_KEY(projectId, id)) ?? 0; }

  get(projectId: string, id: string): Assignment | null { return getAssignment(this.#db, projectId, id); }
  /** Read-only: a project's assignments in creation order. */
  listAssignments(projectId: string): Assignment[] { return listAssignments(this.#db, projectId); }
  /** Read-only: the registered adapters, with the kind each reports at the moment of the call. */
  agentKinds(): Array<{ agentId: string; role: Role; kind: string }> {
    return [...this.#agents.values()].map((a) => ({ agentId: a.agentId, role: a.role, kind: a.kind }));
  }

  start(projectId: string, id: string): Assignment {
    this.#assertNotHalted();
    this.#assertProjectRunnable(projectId);
    return applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "START", actor: ENGINE });
  }

  // ---- execution ------------------------------------------------------------------------------------------
  /** Runs at most one agent step. Returns ran=false when the assignment is waiting for a human or is not runnable. */
  async step(projectId: string, id: string): Promise<StepResult> {
    if (this.#stopping) throw new NexusError("STOPPING", "NEXUS is stopping; nothing more is started");
    this.#assertNotHalted();
    const a = this.#require(projectId, id);
    this.#assertProjectRunnable(projectId);
    if (!isAgentStep(a.state)) return { ran: false, assignment: a };
    const key = `${projectId}/${id}`;
    if (this.#inflight.has(key)) throw new NexusError("RUN_IN_FLIGHT", "a run is already in flight for this assignment");
    // A run that was stopped and has not come back may still be acting: a second one never starts beside it.
    if (this.#working.has(key)) return { ran: false, deferred: { reason: STOPPED_RUN, retryable: true }, assignment: a };
    if (this.#db.prepare("SELECT 1 FROM agent_runs WHERE project_id=? AND assignment_id=? AND status='running'").get(projectId, id)) {
      throw new NexusError("RECOVERY_REQUIRED", "an unfinished run exists from a previous process; call recover()");
    }
    const kept = this.#keptWorkReason(projectId, id);
    if (kept !== null) return { ran: false, deferred: { reason: kept, retryable: false }, assignment: a };
    const project = this.registry.requireProject(projectId);
    const step = a.state;
    const attempts = this.#attempts(a, step);
    const policy = effectivePolicy(this.#db, project);
    // Neither ends anything: the work waits where it is until the owner raises the limit.
    const held = (reason: string): StepResult => ({ ran: false, deferred: { reason, retryable: false }, assignment: a });
    const limited = this.#limitReason(a, step, attempts, policy);
    if (limited !== null) return held(limited);

    const admission = this.#hooks.admit?.({ projectId, assignmentId: id, role: ROLE_OF[step], step });
    if (admission && !admission.ok) return { ran: false, deferred: { reason: admission.reason, retryable: admission.retryable }, assignment: a };

    const prepared = this.#prepare(a, project, attempts + 1, admission?.ok ? admission.maxMs : undefined);
    this.#inflight.add(key);
    this.#running.set(prepared.runId, { projectId, assignmentId: id, sessionId: prepared.sessionId, step: prepared.step, baseSeq: prepared.baseSeq, cancel: prepared.cancel });
    let outcome: Outcome;
    try { outcome = await this.#invoke(prepared, project); }
    finally { this.#inflight.delete(key); this.#running.delete(prepared.runId); }
    // shutDown() has already put on record what became of this run, and the database may be closed by now.
    if (this.#stopping) return { ran: true, discarded: true, assignment: a };
    return this.#finalize(projectId, id, project, prepared, outcome);
  }

  #keptWorkReason(projectId: string, id: string): string | null {
    const [waiting] = this.completedWork(projectId, id);
    if (!waiting) return null;
    return waiting.usable
      ? waiting.refused !== undefined
        ? `COMPLETED_WORK_WAITING: the answer of run ${waiting.runId} was refused (${waiting.refused}), and as NEXUS judges it now it would be accepted. Use that answer, or run the step again (which may be charged again).`
        : `COMPLETED_WORK_WAITING: run ${waiting.runId} of this step had finished its work when it was cut off. Use that work, or run the step again.`
      : `COMPLETED_WORK_WAITING: run ${waiting.runId} had finished, and may have been charged, when it was cut off: ${UNREAD}. Say that the step is to be run again (which may be charged again).`;
  }

  /**
   * Why the step this assignment is at would not be run if it were asked for now, or null. Read-only: the same questions `step` asks, so that a
   * refusal can be shown before and after a request, and after a restart. A halt and a pause are states of their own and are not said here.
   */
  heldReason(projectId: string, id: string): { reason: string; retryable: boolean; fix: Fix | null } | null {
    if (this.#stopping || this.isHalted() || this.projectHaltInfo(projectId) || this.projectPauseInfo(projectId)) return null;
    const a = this.#require(projectId, id);
    const key = `${projectId}/${id}`;
    if (!isAgentStep(a.state) || this.#inflight.has(key)) return null;
    if (this.#working.has(key)) return { reason: STOPPED_RUN, retryable: true, fix: null };
    const kept = this.#keptWorkReason(projectId, id);
    if (kept !== null) return { reason: kept, retryable: false, fix: { open: null, how: "Choose what to do with the finished work, shown with this assignment." } };
    const limited = this.#limitReason(a, a.state, this.#attempts(a, a.state), effectivePolicy(this.#db, this.registry.requireProject(projectId)));
    if (limited !== null) return { reason: limited, retryable: false, fix: null };
    const admission = this.#hooks.admit?.({ projectId, assignmentId: id, role: ROLE_OF[a.state], step: a.state });
    return admission && !admission.ok ? { reason: admission.reason, retryable: admission.retryable, fix: admission.fix ?? null } : null;
  }

  /** The limit of the project's execution policy that keeps this step from being run, or null. */
  #limitReason(a: Assignment, step: AgentStep, attempts: number, policy: ReturnType<typeof effectivePolicy>): string | null {
    if (a.runCount >= bounded(policy.maxAgentRuns)) return `the agent run limit of ${policy.maxAgentRuns} for this assignment is reached. Raise it in this project's execution limits, then continue.`;
    if (attempts >= bounded(policy.maxStepAttempts) && !this.#ownerAllowed(a)) return `all ${policy.maxStepAttempts} attempts at ${step} are used. Raise the attempts in this project's execution limits, then continue.`;
    return null;
  }

  /** Why the owner cannot end this assignment unfinished, or null (LQ-2). One that is asked about is answered with Reject instead. */
  abandonRefusal(projectId: string, id: string): NexusError | null {
    const a = this.#require(projectId, id);
    const key = `${projectId}/${id}`;
    if (isTerminal(a.state)) return new NexusError("ASSIGNMENT_ENDED", "this assignment has already ended");
    if (this.#inflight.has(key) || this.#working.has(key) || this.#db.prepare("SELECT 1 FROM agent_runs WHERE project_id=? AND assignment_id=? AND status='running'").get(projectId, id)) {
      return new NexusError("RUN_IN_FLIGHT", "a run of this assignment is under way: wait for it to end");
    }
    if (a.interruptedRunId !== null || (a.state !== "PAUSED" && a.state !== "HALTED" && this.approvals.openRequest(projectId, id))) {
      return new NexusError("DECISION_OPEN", "a decision is waiting for this assignment: answer it with Approve or Reject");
    }
    if (a.state === "PAUSED" || a.state === "BLOCKED" || this.heldReason(projectId, id)?.retryable === false) return null;
    return new NexusError("NOT_ENDABLE", "only a paused or blocked assignment is ended this way: pause it first (clear a halt before that)");
  }

  /**
   * Ends an unfinished assignment for good (LQ-2): a rejection, under the same password and recorded as a decision. Nothing
   * is run, and no file, candidate or record is removed. A question that could not be answered while it was paused is withdrawn.
   */
  abandon(credential: unknown, projectId: string, id: string): Assignment {
    return this.approvals.ownerChoice(credential, { phase: "assignment ended unfinished", projectId, assignmentId: id, claimed: { assignmentId: id, verdict: "reject" }, stepUp: "assignment.reject" }, (owner) => {
      const refused = this.abandonRefusal(projectId, id);
      if (refused) throw refused;
      return withTransaction(this.#db, () => {
        const open = this.approvals.openRequest(projectId, id);
        if (open) this.approvals.supersede(open.id);
        return applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "OWNER_ABANDONED", actor: { kind: "owner", id: owner.id, assurance: owner.assurance as Assurance } });
      });
    });
  }

  /** Told when the program of a run that was asked to stop has ended: what waited for it can be offered again. */
  whenStoppedRunEnds(listener: () => void): void { this.#stoppedEnded.add(listener); }

  /** Steps until the assignment needs a human or stops. Bounded. */
  async runToWait(projectId: string, id: string, maxSteps = 25): Promise<Assignment> {
    let last = this.#require(projectId, id);
    for (let i = 0; i < maxSteps; i++) {
      const r = await this.step(projectId, id);
      last = r.assignment;
      if (!r.ran || r.discarded) return last;
    }
    return last;
  }

  // ---- execution generation (requirement B5) --------------------------------------------------------------
  /**
   * What was asked to run before the owner last stopped work stays stopped: whatever remembers a request keeps this
   * beside it, and the request stands only while it reads the same. Removing the stop does not turn it back.
   */
  stopGeneration(projectId: string): string { return `${this.#getMeta<number>(STOPS_KEY(null)) ?? 0}:${this.#getMeta<number>(STOPS_KEY(projectId)) ?? 0}`; }
  /** Outdates remembered requests: of one project, or of all. It can only take authorisation away. */
  supersedeExecution(projectId: string | null = null): void { this.#setMeta(STOPS_KEY(projectId), (this.#getMeta<number>(STOPS_KEY(projectId)) ?? 0) + 1); }

  // ---- owner controls (all authenticated) -----------------------------------------------------------------
  pause(credential: unknown, projectId: string, id: string): Assignment {
    const actor = this.#owner(credential, "pause", projectId, id);
    const paused = applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "PAUSE", actor });
    this.#cancelRuns("paused", projectId, id);
    return paused;
  }
  resume(credential: unknown, projectId: string, id: string): Assignment {
    const actor = this.#owner(credential, "resume", projectId, id);
    if (this.projectPauseInfo(projectId)) throw new NexusError("PROJECT_PAUSED", "the project is paused; resume the project first");
    return applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "RESUME", actor });
  }
  /** Global emergency stop for simulated execution. Persisted; survives restart. */
  halt(credential: unknown, reason: string): void {
    const actor = this.#owner(credential, "halt");
    this.supersedeExecution();
    withTransaction(this.#db, () => {
      if (this.isHalted()) return;
      this.#db.prepare("INSERT INTO meta(key,value) VALUES('halted',?)").run(JSON.stringify({ reason, by: actor.id, at: this.#now() }));
      const rows = this.#db.prepare("SELECT project_id, id, state FROM assignments").all() as Array<{ project_id: string; id: string; state: State }>;
      for (const r of rows) {
        if (isTerminal(r.state) || r.state === "HALTED") continue;
        applyTransition(this.#db, this.#now, { projectId: r.project_id, assignmentId: r.id, event: "HALT", actor, reason });
      }
    });
    this.#cancelRuns("halted");
  }
  clearHalt(credential: unknown): void {
    const actor = this.#owner(credential, "clearHalt");
    withTransaction(this.#db, () => {
      // An assignment whose run was interrupted stays halted until the owner has decided about that run, so a later
      // clear-halt cannot silently repeat it. Clearing is therefore also meaningful when the global marker is already gone.
      const rows = allRows<{ project_id: string; id: string }>(this.#db, "SELECT project_id, id FROM assignments WHERE state='HALTED' AND interrupted_run_id IS NULL");
      // A project halted on its own stays halted: clearing the global halt never overrides it.
      for (const r of rows) if (!this.projectHaltInfo(r.project_id)) applyTransition(this.#db, this.#now, { projectId: r.project_id, assignmentId: r.id, event: "CLEAR_HALT", actor });
      this.#db.prepare("DELETE FROM meta WHERE key='halted'").run();
    });
  }
  /** Read-only: the persisted global halt marker, or null. */
  haltInfo(): { reason: string; by: string; at: string } | null {
    const row = getRow<{ value: string }>(this.#db, "SELECT value FROM meta WHERE key='halted'");
    if (!row) return null;
    const v: unknown = JSON.parse(row.value);
    return isRecord(v) ? { reason: String(v.reason ?? ""), by: String(v.by ?? ""), at: String(v.at ?? "") } : { reason: "", by: "", at: "" };
  }
  /** Agent runs under way in this process. */
  runningRuns(): number { return this.#running.size; }
  isHalted(): boolean { return !!this.#db.prepare("SELECT 1 FROM meta WHERE key='halted'").get(); }

  // ---- project controls (all authenticated) ---------------------------------------------------------------
  /** Emergency stop for one project. Persisted. Other projects are not touched. */
  haltProject(credential: unknown, projectId: string, reason: string): void {
    const actor = this.#owner(credential, "haltProject", projectId);
    this.registry.requireProject(projectId);
    this.supersedeExecution(projectId);
    withTransaction(this.#db, () => {
      if (this.projectHaltInfo(projectId)) return;
      this.#setMeta(HALT_KEY(projectId), { reason, by: actor.id, at: this.#now() });
      for (const a of listAssignments(this.#db, projectId)) {
        if (isTerminal(a.state) || a.state === "HALTED") continue;
        applyTransition(this.#db, this.#now, { projectId, assignmentId: a.id, event: "HALT", actor, reason });
      }
    });
    this.#cancelRuns("project halted", projectId);
  }
  clearProjectHalt(credential: unknown, projectId: string): void {
    const actor = this.#owner(credential, "clearProjectHalt", projectId);
    this.registry.requireProject(projectId);
    this.#assertNotHalted();
    withTransaction(this.#db, () => {
      this.#db.prepare("DELETE FROM meta WHERE key=?").run(HALT_KEY(projectId));
      for (const a of listAssignments(this.#db, projectId)) {
        if (a.state === "HALTED" && a.interruptedRunId === null) applyTransition(this.#db, this.#now, { projectId, assignmentId: a.id, event: "CLEAR_HALT", actor });
      }
    });
  }
  /** Pauses every assignment of a project that can be paused, and remembers which, so that only those are resumed. */
  pauseProject(credential: unknown, projectId: string, scope: "project" | "global" = "project"): void {
    this.#pauseProject(credential, projectId, scope);
    this.#cancelRuns("project paused", projectId);
  }
  #pauseProject(credential: unknown, projectId: string, scope: "project" | "global"): void {
    const actor = this.#owner(credential, "pauseProject", projectId);
    this.registry.requireProject(projectId);
    this.#assertProjectNotHalted(projectId);
    this.supersedeExecution(projectId);
    withTransaction(this.#db, () => {
      const held = this.projectPauseInfo(projectId);
      if (held) {
        if (scope === "project" && held.scope === "global") this.#setMeta(PAUSE_KEY(projectId), { ...held, scope });
        return;
      }
      const paused: string[] = [];
      for (const a of listAssignments(this.#db, projectId)) {
        if (!nextState(a.state, "PAUSE").ok) continue;
        applyTransition(this.#db, this.#now, { projectId, assignmentId: a.id, event: "PAUSE", actor });
        paused.push(a.id);
      }
      this.#setMeta(PAUSE_KEY(projectId), { at: this.#now(), by: actor.id, scope, assignments: paused });
    });
  }
  /** Returns paused work to where it was. Pending decisions stay pending: resuming answers nothing. */
  resumeProject(credential: unknown, projectId: string): void {
    const actor = this.#owner(credential, "resumeProject", projectId);
    this.#assertNotHalted();
    this.#assertProjectNotHalted(projectId);
    withTransaction(this.#db, () => {
      const held = this.projectPauseInfo(projectId);
      if (!held) return;
      this.#db.prepare("DELETE FROM meta WHERE key=?").run(PAUSE_KEY(projectId));
      for (const id of held.assignments) {
        const a = getAssignment(this.#db, projectId, id);
        if (a?.state === "PAUSED" && a.interruptedRunId === null) applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "RESUME", actor });
      }
    });
  }
  /** Pauses every project that is neither paused nor halted. Returns their ids. */
  pauseAll(credential: unknown): string[] {
    this.#owner(credential, "pauseAll");
    this.#assertNotHalted();
    const paused = withTransaction(this.#db, () => {
      const ids = this.registry.listProjects().map((p) => p.id).filter((id) => !this.projectHaltInfo(id) && !this.projectPauseInfo(id));
      for (const id of ids) this.#pauseProject(credential, id, "global");
      return ids;
    });
    for (const id of paused) this.#cancelRuns("project paused", id);
    return paused;
  }
  /** Lifts what pauseAll() paused. A halted project, and one the owner paused on its own, are left alone. */
  resumeEligible(credential: unknown): { resumed: string[]; skipped: Array<{ projectId: string; reason: string }> } {
    this.#owner(credential, "resumeEligible");
    this.#assertNotHalted();
    return withTransaction(this.#db, () => {
      const resumed: string[] = [];
      const skipped: Array<{ projectId: string; reason: string }> = [];
      for (const p of this.registry.listProjects()) {
        if (this.projectPauseInfo(p.id)?.scope !== "global") continue;
        if (this.projectHaltInfo(p.id)) { skipped.push({ projectId: p.id, reason: "halted" }); continue; }
        this.resumeProject(credential, p.id);
        resumed.push(p.id);
      }
      return { resumed, skipped };
    });
  }
  projectHaltInfo(projectId: string): ProjectHold | null { return this.#getMeta<ProjectHold>(HALT_KEY(projectId)); }
  projectPauseInfo(projectId: string): ProjectPause | null { return this.#getMeta<ProjectPause>(PAUSE_KEY(projectId)); }

  // ---- finished work of runs that were cut off (NEXUS-08) ---------------------------------------------------
  /** Read-only: what waits for the owner at the step the assignment is at or will return to. */
  completedWork(projectId: string, id: string, fresh = false): CompletedWork[] {
    const a = getAssignment(this.#db, projectId, id);
    if (!a || isTerminal(a.state)) return [];
    let at: State | null = a.state === "PAUSED" || a.state === "HALTED" ? a.suspendedFrom : a.state;
    if (at === "INTERRUPTED" || at === "BLOCKED" || at === "PAUSED") at = a.retryState ?? a.suspendedFrom;
    if (!at || !isAgentStep(at)) return [];
    const rows = allRows<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE project_id=? AND assignment_id=? AND step=? AND cycle=? AND rowid>? AND status IN ('discarded','interrupted') ORDER BY started_at, rowid",
      projectId, id, at, a.correctionCycle, this.#revisedAfter(projectId, id));
    const cutOff = rows.flatMap((r): CompletedWork[] => {
      const kept = this.#getMeta<{ response: AgentResponse; at: string }>(RESULT_KEY(r.id));
      const spent = this.#getMeta<{ turns: number | null; at: string }>(SPENT_KEY(r.id));
      if ((!kept && !spent) || this.#getMeta(DECLINED_KEY(r.id))) return [];
      const step = r.step as AgentStep;
      return kept ? [{ runId: r.id, step, at: kept.at, turns: kept.response.turns, usable: true }]
        : [{ runId: r.id, step, at: spent!.at, turns: spent!.turns, usable: false, why: UNREAD }];
    });
    if (cutOff.length > 0) return cutOff;
    // Work a limit or a since-removed file blocked is taken from the blocked assignment itself: taking it is the step back.
    return this.#refusedWork(a, at, fresh).map((w) => (a.state === "BLOCKED" && a.retryState === w.step && blockedWork(w.refused) ? { ...w, reopens: true } : w));
  }
  /**
   * The newest run of the step, when its answer was refused and the judgement as it is now accepts that same answer (the
   * judgement was corrected since). Nothing is judged here that #apply would not judge again when the owner takes it.
   *
   * Of an implementer's run, what it changed was judged too, and the list of what it changed is not kept. Such an answer is offered only
   * when that judgement is known to stand (Q7, as observed):
   *  - the run's changes were judged when it ended and none was outside the plan's paths: #apply judges them before it reads the report, so a
   *    run refused for its report alone passed, and a run with a change outside has that on record (a security event naming the paths);
   *  - the workspace holds, byte for byte, what that run left (`hooks.leftAsItWas`, asked afresh when the answer is taken): nothing was
   *    changed since, so what was judged then is what is there now.
   * Otherwise it is not offered, as before, and the step has to run again.
   */
  #refusedWork(a: Assignment, step: AgentStep, fresh = false): CompletedWork[] {
    // Work done for requirements that have since been revised is never recovered, whatever its ids and the workspace look like.
    const since = this.#revisedAfter(a.projectId, a.id);
    if (ROLE_OF[step] === "implementer") {
      const last = getRow<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE project_id=? AND assignment_id=? AND step=? AND cycle=? AND rowid>? ORDER BY started_at DESC, rowid DESC LIMIT 1", a.projectId, a.id, step, a.correctionCycle, since);
      if (!last || !unjudged(last)) return [];
      // Changes outside the plan stand against a run unless every one of them was a generated file the owner has since had removed.
      const cleared = this.#clearedRun(a, last.id);
      if (last.error?.startsWith(OUTSIDE_ERROR) && !cleared) return [];
      const outside = !cleared && allRows<{ detail_json: string }>(this.#db, "SELECT detail_json FROM security_events WHERE project_id=? AND assignment_id=?", a.projectId, a.id)
        .some((e) => { try { const d = JSON.parse(e.detail_json) as { runId?: unknown; paths?: unknown }; return d.runId === last.id && d.paths !== undefined; } catch { return true; } });
      if (outside || this.#hooks.leftAsItWas?.({ projectId: a.projectId, runId: last.id }, fresh) !== true) return [];
    }
    const r = getRow<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE project_id=? AND assignment_id=? AND step=? AND cycle=? AND rowid>? ORDER BY started_at DESC, rowid DESC LIMIT 1", a.projectId, a.id, step, a.correctionCycle, since);
    if (!r || !unjudged(r) || this.#getMeta(DECLINED_KEY(r.id)) || this.#getMeta(ADOPTED_KEY(r.id))) return [];
    const answer = refusedAnswer(r);
    const project = this.registry.getProject(a.projectId);
    if (!answer || !project) return [];
    const run = { runId: r.id, sessionId: r.session_id, projectId: a.projectId, assignmentId: a.id, role: ROLE_OF[step], step, attempt: r.attempt };
    if (!this.#accept(a, project, run, answer.output).ok) return [];
    return [{ runId: r.id, step, at: r.ended_at ?? r.started_at, turns: r.turns, usable: true, refused: r.error ?? "its answer was refused" }];
  }
  /** Nothing is outside the plan now, and everything this run was held for is among the files the owner had removed. */
  #clearedRun(a: Assignment, runId: string): boolean {
    const record = this.#getMeta<{ outside: Record<string, unknown> }>(`prov_changes:${a.projectId}/${a.id}`);
    if (!record || Object.keys(record.outside).length > 0) return false;
    const removed = new Set((this.#getMeta<Array<{ path: string }>>(removedKey(a.projectId, a.id)) ?? []).map((f) => f.path));
    const events = allRows<{ detail_json: string }>(this.#db, "SELECT detail_json FROM security_events WHERE project_id=? AND assignment_id=?", a.projectId, a.id)
      .map((e) => JSON.parse(e.detail_json) as { runId?: string; paths?: string[]; count?: number }).filter((d) => d.runId === runId && d.paths !== undefined);
    return events.length > 0 && events.every((d) => d.count === d.paths!.length && d.paths!.every((p) => removed.has(p)));
  }
  /** Takes the kept answer as that run's: it is judged exactly as it would have been, and nothing is run again. */
  takeCompletedWork(credential: unknown, projectId: string, id: string, runId: string): Assignment {
    this.#assertNotHalted();
    return this.approvals.ownerChoice(credential, { phase: "completed-work: used", projectId, assignmentId: id, claimed: { runId }, stepUp: null }, () => {
      this.#assertProjectRunnable(projectId);
      const a = this.#require(projectId, id);
      const work = this.completedWork(projectId, id, true).find((w) => w.runId === runId);
      const stored = work?.refused === undefined ? undefined : getRow<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE id=?", runId);
      const again = stored ? refusedAnswer(stored) : null;
      const kept = again ? { response: again } : this.#getMeta<{ response: AgentResponse }>(RESULT_KEY(runId));
      const unusable = (why: string) => new NexusError("COMPLETED_WORK_UNUSABLE", why);
      if (!work || !kept) throw unusable(work?.why ?? "there is no such finished work waiting");
      const reopened = work.reopens === true;
      // From a blocked assignment, taking the work is itself the step back to where that work belongs.
      const enter = (): Assignment => {
        if (!reopened) return a;
        const open = this.approvals.openRequest(projectId, id);
        if (open) this.approvals.supersede(open.id);
        const owner = this.#owner(credential, "takeCompletedWork", projectId, id);
        return applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "FINISHED_WORK_ADOPTED", actor: owner, reason: `adopted the finished work of run ${runId}, which had ended: ${work.refused}. No new run was made.` });
      };
      if (a.state !== work.step && !reopened) throw unusable(`the assignment is ${a.state}: resume it to ${work.step} first`);
      if (this.#db.prepare("SELECT 1 FROM agent_runs WHERE project_id=? AND assignment_id=? AND status='running'").get(projectId, id)) throw unusable("a run of this assignment has not ended");
      const row = getRow<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE id=?", runId)!;
      const role = ROLE_OF[work.step];
      const run = { runId, sessionId: row.session_id, projectId, assignmentId: id, role, step: work.step, attempt: row.attempt };
      // The run's record is about to say "completed": what it was refused for first stays on record beside it.
      if (work.refused === undefined) return this.#apply(a, this.registry.requireProject(projectId), run, kept.response);
      // A run a limit ended, or one refused for changes outside the plan, is history: it is used without being rewritten.
      if (blockedWork(stored!.error ?? undefined)) {
        return withTransaction(this.#db, () => {
          this.#setMeta(ADOPTED_KEY(runId), { at: this.#now(), refused: work.refused });
          const at = enter();
          this.#adopting = runId;
          try { return this.#apply(at, this.registry.requireProject(projectId), run, kept.response); } finally { this.#adopting = null; }
        });
      }
      // `at`: when it was judged again. `endedAt`: when the run itself ended, which its own record keeps as well.
      return withTransaction(this.#db, () => {
        this.#setMeta(REJUDGED_KEY(runId), { refused: work.refused, at: this.#now(), endedAt: row.ended_at });
        const at = enter();
        this.#rejudging = runId;
        try { return this.#apply(at, this.registry.requireProject(projectId), run, kept.response); } finally { this.#rejudging = null; }
      });
    });
  }
  /** The step may run again although finished work exists. It may be charged again, so only the owner says so. */
  discardCompletedWork(credential: unknown, projectId: string, id: string, runId: string): void {
    this.approvals.ownerChoice(credential, { phase: "completed-work: run again", projectId, assignmentId: id, claimed: { runId }, stepUp: "run.repeat" }, () => {
      if (!this.completedWork(projectId, id).some((w) => w.runId === runId)) throw new NexusError("COMPLETED_WORK_UNUSABLE", "there is no such finished work waiting");
      this.#setMeta(DECLINED_KEY(runId), true);
      this.#forget(runId);
    });
  }

  // ---- execution limits -----------------------------------------------------------------------------------
  /** Read-only: the limits in force for a project. */
  /** The folders generated files may be removed from after a run (runner/artifacts.ts). None unless the owner sets them. */
  artifactFolders(projectId: string): string[] { return this.#getMeta<string[]>(artifactsKey(projectId)) ?? []; }
  setArtifactFolders(credential: unknown, projectId: string, folders: unknown): string[] {
    this.#owner(credential, "setArtifactFolders", projectId);
    this.registry.requireProject(projectId);
    if (!Array.isArray(folders) || folders.length > 10) throw new NexusError("INVALID_INPUT", "give a list of at most 10 folders");
    const next = [...new Set(folders.map(artifactFolder))];
    this.#setMeta(artifactsKey(projectId), next);
    return next;
  }
  /** What is kept of the tools of an assignment's provider runs, of that project and assignment only. */
  runActivity(projectId: string, id: string): unknown[] {
    return allRows<{ id: string }>(this.#db, "SELECT id FROM agent_runs WHERE project_id=? AND assignment_id=? ORDER BY rowid", projectId, id)
      .flatMap((r) => this.#getMeta<unknown>(activityKey(r.id)) ?? []);
  }

  /** What the owner may have removed now: only where the assignment waits. */
  leftovers(projectId: string, id: string): Array<{ path: string; sha256: string }> {
    const state = this.#require(projectId, id).state;
    return state === "BLOCKED" || state === "PAUSED" ? this.#hooks.leftovers?.(projectId, id) ?? [] : [];
  }

  executionPolicy(projectId: string): ExecutionPolicy { return effectivePolicy(this.#db, this.registry.requireProject(projectId)); }
  /** Owner only. Applies from the next run; a changed correction limit applies to the project's open assignments too. */
  setExecutionPolicy(credential: unknown, projectId: string, change: unknown): ExecutionPolicy {
    this.#owner(credential, "setExecutionPolicy", projectId);
    const project = this.registry.requireProject(projectId);
    const wanted = parsePolicyChange(change);
    return withTransaction(this.#db, () => {
      const next: Record<string, number | null> = { ...policySet(this.#db, projectId) };
      for (const [key, value] of Object.entries(wanted)) {
        if (value === "default") delete next[key];
        else next[key] = value;
      }
      this.#setMeta(policyKey(projectId), next);
      const now = effectivePolicy(this.#db, project);
      if (Object.hasOwn(wanted, "maxCorrectionCycles")) {
        for (const { id } of allRows<{ id: string }>(this.#db, "SELECT id FROM assignments WHERE project_id=?", projectId)) {
          if (now.maxCorrectionCycles !== null && !isTerminal(this.#require(projectId, id).state)) patchAssignment(this.#db, this.#now, projectId, id, { maxCorrectionCycles: now.maxCorrectionCycles });
        }
      }
      return now;
    });
  }

  /** An assignment an execution limit ended, which the owner may reopen at the step it was at. */
  recoverable(projectId: string, id: string): boolean { return this.#recoveryStep(projectId, id) !== null; }
  #recoveryStep(projectId: string, id: string): AgentStep | null {
    const a = getAssignment(this.#db, projectId, id);
    if (!a || a.state !== "FAILED") return null;
    const last = getRow<{ event: string }>(this.#db, "SELECT event FROM transitions WHERE project_id=? AND assignment_id=? ORDER BY seq DESC LIMIT 1", projectId, id);
    if (last?.event !== "BOUND_EXCEEDED") return null;
    const run = getRow<{ step: string }>(this.#db, "SELECT step FROM agent_runs WHERE project_id=? AND assignment_id=? AND status<>'discarded' ORDER BY rowid DESC LIMIT 1", projectId, id);
    return run && isAgentStep(run.step as State) ? (run.step as AgentStep) : null;
  }
  /**
   * Reopens it at the step the limit ended, and waits: nothing runs until the owner takes the finished work or approves going on. What
   * was delegated before it ended does not come back (XL-7). Nothing on record is changed.
   */
  recoverFromLimit(credential: unknown, projectId: string, id: string): Assignment {
    const actor = this.#owner(credential, "recoverFromLimit", projectId, id);
    this.#assertNotHalted();
    this.#assertProjectRunnable(projectId);
    return withTransaction(this.#db, () => {
      const step = this.#recoveryStep(projectId, id);
      if (step === null) throw new NexusError("ILLEGAL_TRANSITION", "only an assignment that an execution limit ended can be reopened");
      revokeDelegation(this.#db, projectId, id);
      const last = getRow<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE project_id=? AND assignment_id=? AND step=? AND status<>'discarded' ORDER BY rowid DESC LIMIT 1", projectId, id, step)!;
      const report = refusedAnswer(last)?.output as Partial<ImplementationReport> | undefined;
      const before = this.#require(projectId, id);
      this.#setMeta(CONTINUATION_KEY(projectId, id), {
        step, cycle: before.correctionCycle, reason: "an execution limit ended the assignment after an earlier run of this step",
        files: (Array.isArray(report?.changes) ? report.changes : []).map((c) => redact(String(c.path))), stalls: 0, count: 0, since: 0,
        ...(typeof report?.summary === "string" ? { report: redact(report.summary) } : {}),
      } satisfies Continuation);
      const why = "reopened by the owner after an execution limit ended it";
      const a = applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "LIMIT_RECOVERED", actor, retryState: step, blockReason: why, reason: why });
      const [work] = this.completedWork(projectId, id, true);
      const summary = work?.usable
        ? `Reopened. Run ${work.runId} had finished its work, which can be used as it is: choose "Use the finished work". No new run is needed.`
        : `Reopened. The earlier work cannot be used as it is (the folder or the run's record does not allow it). Approve to continue ${step}: the run is told what the earlier one reported.`;
      this.approvals.createRequest({ projectId, assignmentId: id, kind: "INTERVENTION", requestedDecision: "retry_step", summary, evidence: [{ kind: "log", ref: `run:${last.id}` }] });
      return a;
    });
  }

  #provenance(runId: string): { provenance?: string } {
    const adopted = this.#getMeta<{ at: string; refused: string }>(ADOPTED_KEY(runId));
    return adopted ? { provenance: `The candidate is the finished report of run ${runId}, adopted by the owner on ${adopted.at} without a new implementation run. That run stays on record as failed: ${adopted.refused}. Judge the work itself.` } : {};
  }

  // ---- time limits ----------------------------------------------------------------------------------------
  /** Read-only: how long a step of each role of a project may run, and the installation's maximum. */
  timeLimits(projectId: string): { maxMs: number; projectMs: number; set: StepTimes; roles: Record<Role, StepTime> } {
    const project = this.registry.requireProject(projectId);
    const set = stepTimes(this.#db, projectId);
    const roles = Object.fromEntries(STEP_TIME_ROLES.map((role) => [role, stepTime(this.#db, project, role)])) as Record<Role, StepTime>;
    return { maxMs: maxStepMs(this.#db), projectMs: set.project ?? recorded(project.config, "runTimeoutMs") ?? maxStepMs(this.#db), set, roles };
  }
  /** Applies to runs that start afterwards. */
  setTimeLimits(credential: unknown, projectId: string, change: unknown): void {
    this.#owner(credential, "setTimeLimits", projectId);
    this.registry.requireProject(projectId);
    const wanted = parseStepTimeChange(change);
    withTransaction(this.#db, () => {
      const next: Record<string, number> = { ...stepTimes(this.#db, projectId) } as Record<string, number>;
      for (const [key, value] of Object.entries(wanted)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      this.#setMeta(stepTimeKey(projectId), next);
    });
  }
  setMaxStepTime(credential: unknown, ms: unknown): void {
    this.#owner(credential, "setMaxStepTime");
    this.#setMeta(STEP_TIME_MAX_KEY, stepTimeValue(ms, "the installation's maximum"));
  }

  // ---- unattended recovery (requirement B5) ----------------------------------------------------------------
  /** True once NEXUS is stopping: what ends from then on was ended by NEXUS. */
  get stopping(): boolean { return this.#stopping; }

  /**
   * Takes an interrupted assignment up again without the owner, only where that repeats nothing that may have been done:
   * finished work that is kept is used, and a step runs again only when its last run is known not to have been carried
   * out (`hooks.neverExecuted`). A pause, a halt, a decision, a limit or a consent the owner gave or took back stands: none
   * of them is lifted or gone round here. Nothing is run by this; the caller starts what became ready.
   */
  autoRecover(projectId: string, id: string, opts: { retryBlocked?: boolean; afterRun?: number; authorised?: boolean } = {}): AutoRecovery {
    const idle: AutoRecovery = { outcome: "idle" };
    if (this.#stopping || this.isHalted() || this.projectHaltInfo(projectId) || this.projectPauseInfo(projectId)) return idle;
    const a = this.#require(projectId, id);
    const stopped = a.state === "INTERRUPTED" || a.state === "BLOCKED";
    const step = stopped ? a.retryState : a.state;
    if (!step || !isAgentStep(step) || this.#inflight.has(`${projectId}/${id}`) || this.#working.has(`${projectId}/${id}`)) return idle;
    // Only work NEXUS's own end cut off: what the owner's pause or halt set aside stays the owner's to decide.
    // Runs from before NEXUS took work up by itself (`afterRun`) are never acted on: what they were left as is the owner's.
    const older = (runId: string): boolean => (getRow<{ n: number }>(this.#db, "SELECT rowid n FROM agent_runs WHERE id=?", runId)?.n ?? 0) <= (opts.afterRun ?? 0);
    const before = "That run is from before NEXUS took work up by itself, so it is left to you.";
    const finished = this.completedWork(projectId, id);
    const usable = finished.find((w) => w.usable && w.refused === undefined && !older(w.runId) && getRow<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE id=?", w.runId)?.status === "interrupted");
    const waiting = (why: string): AutoRecovery => ({ outcome: "waiting", why });
    const use = (): void => {
      const now = this.#require(projectId, id);
      const row = getRow<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE id=?", usable!.runId)!;
      const kept = this.#getMeta<{ response: AgentResponse }>(RESULT_KEY(usable!.runId))!;
      this.#apply(now, this.registry.requireProject(projectId), { runId: row.id, sessionId: row.session_id, projectId, assignmentId: id, role: ROLE_OF[usable!.step], step: usable!.step, attempt: row.attempt }, kept.response);
    };
    // `authorised`: the owner asked for this work to run and nothing they did since has taken that back.
    const unasked = "You have stopped or changed this work since you asked for it to run, or never asked for it to, so it is left to you. Approve the resume or the retry to go on.";
    if (!stopped) {
      if (!usable || !opts.authorised) return idle;
      withTransaction(this.#db, use);
      return { outcome: "used", retried: false };
    }
    const open = this.approvals.openRequest(projectId, id);
    const interrupted = a.state === "INTERRUPTED";
    if (!open || open.payload.requestedDecision !== (interrupted ? "resume_interrupted_step" : "retry_step")) return idle;
    const runId = open.payload.evidence.find((e) => e.kind === "log" && e.ref.startsWith("run:"))?.ref.slice(4);
    if (!runId) return idle;
    if (older(runId)) return { outcome: "waiting", why: before };
    let retried = false;
    if (!usable) {
      if (finished.length > 0) return waiting("A run of this step had finished, but NEXUS cannot use its answer by itself. Approve the resume, then use that work or run the step again.");
      if (this.#hooks.neverExecuted?.({ projectId, role: ROLE_OF[step], runId }, interrupted ? "interruption" : "refusal") !== true) {
        return interrupted ? waiting(`NEXUS cannot tell whether run ${runId} was carried out: it may have changed files or used your allowance, so it is not repeated by itself. Look at the workspace and the run, then approve the resume or reject the assignment.`) : idle;
      }
      if (!opts.authorised) return waiting(unasked);
      const project = this.registry.requireProject(projectId);
      const policy = effectivePolicy(this.#db, project);
      if (a.runCount >= bounded(policy.maxAgentRuns)) return waiting("The assignment has reached its run limit, so nothing more is run by itself.");
      if (this.#attempts(a, step) >= bounded(policy.maxStepAttempts)) return waiting("This step has used all its attempts, so nothing more is run by itself.");
      const admitted = this.#hooks.admit?.({ projectId, assignmentId: id, role: ROLE_OF[step], step });
      if (admitted && !admitted.ok) return waiting(`Not taken up by itself: ${admitted.reason}`);
      if (!interrupted && !opts.retryBlocked) return { outcome: "retry-later", why: `The provider program could not be started: ${a.blockReason ?? "no reason was given"}.` };
      retried = !interrupted;
    } else if (!opts.authorised) return waiting(unasked);
    withTransaction(this.#db, () => {
      this.approvals.supersede(open.id);
      applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: interrupted ? "AUTO_RESUME" : "AUTO_RETRY", actor: ENGINE,
        reason: usable ? `run ${usable.runId} had finished its work` : `run ${runId} was not carried out` });
      if (usable) use();
    });
    return usable ? { outcome: "used", retried: false } : { outcome: "resumed", retried };
  }

  // ---- shutdown -------------------------------------------------------------------------------------------
  /**
   * For a clean stop, before anything is ended. Each run under way is put on record as it stands and then told to stop;
   * what it returns afterwards is not taken. One that nothing else had stopped is interrupted, as recover() would find it,
   * but takes no attempt, since it was NEXUS that ended it. One that a halt or pause had cut off is discarded, as it would
   * have been had it ended first.
   */
  shutDown(): void {
    if (this.#stopping) return;
    this.#stopping = true;
    try {
      withTransaction(this.#db, () => {
        for (const [runId, run] of this.#running) {
          const a = this.#require(run.projectId, run.assignmentId);
          if (this.#lastSeq(a.projectId, a.id) !== run.baseSeq) {
            this.#closeRun(runId, run.sessionId, "discarded", { error: `assignment changed while the agent was running (now ${a.state}); result discarded` });
            continue;
          }
          this.#closeRun(runId, run.sessionId, "interrupted", { error: "NEXUS was stopped before the run completed" });
          this.#setMeta(STOPPED_KEY(runId), true);
          this.#offerResume(a, runId, `${run.step} was interrupted because NEXUS was stopped`);
        }
      });
    } finally { this.#cancelRuns("NEXUS is stopping"); } // a run that could not be recorded stays 'running' for recover()
  }

  // ---- recovery -------------------------------------------------------------------------------------------
  /**
   * Explicit start-up recovery. Closes runs left 'running' by a previous process and asks the owner what to do:
   *  - in an agent step: the assignment moves to INTERRUPTED with a request to resume the step;
   *  - paused or halted: the pause or halt is retained, the run is recorded on the assignment, and a request to
   *    acknowledge it is raised. Resume and clear-halt are refused until the owner has decided.
   * It never launches an agent and never approves anything.
   */
  recover(): RecoveryRecord[] {
    if (this.#inflight.size > 0) throw new NexusError("RECOVER_WHILE_RUNNING", "cannot recover while runs are in flight");
    return withTransaction(this.#db, () => {
      const rows = allRows<RunRow>(this.#db, "SELECT * FROM agent_runs WHERE status='running' ORDER BY started_at");
      const out: RecoveryRecord[] = [];
      for (const r of rows) {
        this.#closeRun(r.id, r.session_id, "interrupted", { error: "process ended before the run completed" });
        // A provider's record may know that it finished although its answer never arrived here.
        if (!this.#getMeta(RESULT_KEY(r.id)) && !this.#getMeta(SPENT_KEY(r.id)) && this.#hooks.finished?.(r.id)) this.#setMeta(SPENT_KEY(r.id), { turns: null, at: this.#now() });
        const kept = !!(this.#getMeta(RESULT_KEY(r.id)) ?? this.#getMeta(SPENT_KEY(r.id)));
        const a = getAssignment(this.#db, r.project_id, r.assignment_id)!;
        const base = { projectId: r.project_id, assignmentId: r.assignment_id, runId: r.id };
        if (a.state === "PAUSED" || a.state === "HALTED") {
          applyTransition(this.#db, this.#now, { projectId: a.projectId, assignmentId: a.id, event: "SUSPENDED_RUN_INTERRUPTED", actor: ENGINE, interruptedRunId: r.id, reason: `run ${r.id} was in flight when the process ended while the assignment was ${a.state}` });
          this.#securityEvent("RUN_INTERRUPTED_WHILE_SUSPENDED", a.projectId, a.id, { runId: r.id, step: r.step, state: a.state });
          // The request can only be created when nothing else is open. An open request cannot coexist with an in-flight run;
          // if a damaged database says otherwise, the assignment stays suspended and refuses resume (fail closed).
          if (!this.approvals.openRequest(a.projectId, a.id)) {
            this.approvals.createRequest({ projectId: a.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "acknowledge_interrupted_run", summary: `A run of ${r.step} was interrupted while this assignment was ${a.state}. Acknowledge the interrupted run? The ${a.state === "PAUSED" ? "pause" : "halt"} stays in place; ${kept ? "the run had finished its work, and after you lift it you choose to use it or run the step again" : "the step is only repeated if you later lift it"}.`, evidence: [{ kind: "log", ref: `run:${r.id}` }] });
          }
          out.push({ ...base, outcome: "awaiting-owner-decision" });
          continue;
        }
        if (!isAgentStep(a.state)) {
          // Not expected: a run only exists in an agent step, or while paused or halted. Record it and leave the state alone.
          this.#securityEvent("RUN_INTERRUPTED_UNEXPECTED_STATE", a.projectId, a.id, { runId: r.id, state: a.state });
          out.push({ ...base, outcome: "left-suspended" });
          continue;
        }
        this.#offerResume(a, r.id, `${a.state} was interrupted by a process restart`);
        out.push({ ...base, outcome: "interrupted" });
      }
      return out;
    });
  }

  // ---- record ---------------------------------------------------------------------------------------------
  history(projectId: string, id: string) {
    const assignment = getAssignment(this.#db, projectId, id);
    if (!assignment) return null;
    const all = <T>(sql: string): T[] => allRows<T>(this.#db, sql, projectId, id);
    return {
      assignment,
      transitions: listTransitions(this.#db, projectId, id),
      sessions: all<SessionRow>("SELECT * FROM agent_sessions WHERE project_id=? AND assignment_id=? ORDER BY created_at, id").map((s) => ({ id: s.id, role: s.role, agentId: s.agent_id, adapter: s.adapter, status: s.status, createdAt: s.created_at })),
      runs: all<RunRow>("SELECT * FROM agent_runs WHERE project_id=? AND assignment_id=? ORDER BY started_at, id").map((r) => ({
        timeLimitMs: this.#getMeta<{ ms: number }>(RUN_LIMIT_KEY(r.id))?.ms ?? null,
        stop: this.#getMeta<RunStop>(STOP_KEY(r.id)),
        id: r.id, sessionId: r.session_id, step: r.step, attempt: r.attempt, cycle: r.cycle, status: r.status, turns: r.turns, error: r.error,
        output: r.output_json ? (JSON.parse(r.output_json) as unknown) : null, asked: askedOf(r.step, r.input_json), startedAt: r.started_at, endedAt: r.ended_at })),
      candidates: all<CandidateRow>("SELECT * FROM candidates WHERE project_id=? AND assignment_id=? ORDER BY ordinal").map((c) => ({ id: c.id, ordinal: c.ordinal, digest: c.digest, runId: c.run_id, createdAt: c.created_at })),
      findings: all<FindingRow>("SELECT * FROM findings WHERE project_id=? AND assignment_id=? ORDER BY seq").map((f) => ({ candidateId: f.candidate_id, findingId: f.finding_id, runId: f.run_id, severity: f.severity, requirementIds: JSON.parse(f.requirement_ids_json) as string[], description: f.description })),
      requests: this.approvals.listRequests(projectId, id),
      decisions: this.approvals.decisionLog(projectId, id),
      securityEvents: all<SecurityEventRow>("SELECT * FROM security_events WHERE project_id=? AND assignment_id=? ORDER BY seq").map((e) => ({ type: e.type, detail: JSON.parse(e.detail_json) as unknown, at: e.created_at })),
    };
  }

  // ---- internals ------------------------------------------------------------------------------------------
  #cancelRuns(reason: string, projectId?: string, assignmentId?: string): void {
    for (const [runId, run] of this.#running) {
      if (projectId !== undefined && run.projectId !== projectId) continue;
      if (assignmentId !== undefined && run.assignmentId !== assignmentId) continue;
      this.#askedToStop(runId, reason);
      run.cancel.abort(reason);
    }
  }
  /** What a stop was asked of. A run is asked before it is aborted, so that what returns at once is seen to. */
  #askedToStop(runId: string, reason: string): void {
    this.#quietly(() => {
      const held = this.#getMeta<RunStop>(STOP_KEY(runId));
      if (held?.requestedAt) return;
      this.#setMeta(STOP_KEY(runId), { ...held, requestedAt: this.#now(), reason, returnedAt: null });
    });
  }
  #returned(runId: string): void {
    this.#quietly(() => {
      const held = this.#getMeta<RunStop>(STOP_KEY(runId));
      if (held && !held.returnedAt) this.#setMeta(STOP_KEY(runId), { ...held, returnedAt: this.#now() });
    });
  }
  /** For what is noted beside the workflow: a database that is closed, as after a stop, loses the note and nothing else. */
  #quietly(note: () => void): void {
    try { note(); } catch { /* see above */ }
  }
  #assertNotHalted(): void { if (this.isHalted()) throw new NexusError("HALTED", "execution is halted; the owner must clear the halt"); }
  #assertProjectNotHalted(projectId: string): void {
    if (this.projectHaltInfo(projectId)) throw new NexusError("PROJECT_HALTED", "the project is halted; the owner must clear its halt");
  }
  #assertProjectRunnable(projectId: string): void {
    this.#assertProjectNotHalted(projectId);
    if (this.projectPauseInfo(projectId)) throw new NexusError("PROJECT_PAUSED", "the project is paused; the owner must resume it");
  }
  #getMeta<T>(key: string): T | null {
    const row = getRow<{ value: string }>(this.#db, "SELECT value FROM meta WHERE key=?", key);
    return row ? (JSON.parse(row.value) as T) : null; // written only by #setMeta below
  }
  #setMeta(key: string, value: unknown): void {
    this.#db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  }

  #require(projectId: string, id: string): Assignment {
    const a = getAssignment(this.#db, projectId, id);
    if (!a) throw new NexusError("ASSIGNMENT_NOT_FOUND", `assignment ${id} not found in project ${projectId}`);
    return a;
  }

  /** Sequence number of the assignment's latest transition. A run is only valid if this has not moved since it started. */
  #lastSeq(projectId: string, id: string): number {
    return getRow<{ s: number | null }>(this.#db, "SELECT max(seq) s FROM transitions WHERE project_id=? AND assignment_id=?", projectId, id)?.s ?? 0;
  }

  /** A step that was cut off waits for the owner to allow it again. */
  /** Said first in an offer to run a step again, so that no cut of a long reason loses it. */
  #chargedNote(runId: string): string {
    return this.#hooks.asked?.(runId) ? "The run had reached the provider and may have been charged; running the step again may be charged again. " : "";
  }

  #offerResume(a: Assignment, runId: string, why: string): void {
    applyTransition(this.#db, this.#now, { projectId: a.projectId, assignmentId: a.id, event: "INTERRUPT_DETECTED", actor: ENGINE, blockReason: why });
    const note = this.#getMeta(RESULT_KEY(runId)) ?? this.#getMeta(SPENT_KEY(runId))
      ? " The run had finished its work before it was cut off: after resuming, use it or run the step again (which may be charged again)."
      : this.#chargedNote(runId) && ` ${this.#chargedNote(runId).trim()}`;
    this.approvals.createRequest({ projectId: a.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "resume_interrupted_step", summary: `Resume interrupted step ${a.state}?${note}`, evidence: [{ kind: "log", ref: `run:${runId}` }] });
  }

  /** A discarded run takes no attempt, nor does one a clean stop of NEXUS cut off, nor one marked as not attempted. */
  #attempts(a: Assignment, step: State): number {
    return getRow<{ c: number }>(this.#db, "SELECT count(*) c FROM agent_runs WHERE project_id=? AND assignment_id=? AND step=? AND cycle=? AND rowid>? AND status<>'discarded' AND NOT EXISTS (SELECT 1 FROM meta WHERE key IN (?||agent_runs.id, ?||agent_runs.id, ?||agent_runs.id, ?||agent_runs.id))",
      a.projectId, a.id, step, a.correctionCycle, this.#revisedAfter(a.projectId, a.id), STOPPED_KEY(""), UNATTEMPTED_KEY(""), UNVERIFIED_KEY(""), CONTINUED_KEY(""))?.c ?? 0;
  }

  #owner(credential: unknown, action: string, projectId?: string, assignmentId?: string): Actor {
    let p: ReturnType<OwnerAuthenticator["authenticate"]> = null;
    try { p = this.#auth.authenticate(credential); } catch { p = null; }
    // Whoever did not sign in may stop all work, and do nothing else.
    const signedIn = p?.assurance === "synthetic" || p?.assurance === "authenticated";
    const code = !p ? "UNAUTHENTICATED" : p.kind !== "owner" || (!signedIn && action !== "halt") ? "PRINCIPAL_NOT_PERMITTED" : null;
    if (code || !p) {
      this.#securityEvent("CONTROL_REJECTED", projectId ?? null, assignmentId ?? null, { action, code, principal: p ? { kind: p.kind, id: p.id } : null });
      throw new NexusError(code ?? "UNAUTHENTICATED", `${action} requires an authenticated owner`);
    }
    return { kind: "owner", id: p.id, assurance: p.assurance };
  }

  #securityEvent(type: string, projectId: string | null, assignmentId: string | null, detail: unknown): void {
    withTransaction(this.#db, () => {
      this.#db.prepare("INSERT INTO security_events(project_id,assignment_id,type,detail_json,created_at) VALUES(?,?,?,?,?)")
        .run(projectId, assignmentId, type, JSON.stringify(detail), this.#now());
    });
  }

  /** One session for each role of an assignment: a later step, a review included, is a follow-up in it. */
  #sessionFor(a: Assignment, role: Role): string {
    {
      const s = getRow<{ id: string }>(this.#db, "SELECT id FROM agent_sessions WHERE project_id=? AND assignment_id=? AND role=? ORDER BY created_at DESC, rowid DESC LIMIT 1", a.projectId, a.id, role);
      if (s) return s.id;
    }
    const id = `SESS-${randomBytes(5).toString("hex")}`;
    const adapter = this.#agents.get(a.agents[role])!;
    this.#db.prepare("INSERT INTO agent_sessions(id,project_id,assignment_id,role,agent_id,adapter,status,created_at) VALUES(?,?,?,?,?,?,'active',?)")
      .run(id, a.projectId, a.id, role, a.agents[role], adapter.kind, this.#now());
    return id;
  }

  /** Records, once, what a run did that it may not: from the answer, however late, or as the adapter told of it. */
  #eventOnce(run: RunIdentity, type: string, detail: Record<string, unknown>): void {
    withTransaction(this.#db, () => {
      const seen = this.#getMeta<string[]>(EVENTS_KEY(run.runId)) ?? [];
      if (seen.includes(type)) return;
      const agentId = this.#require(run.projectId, run.assignmentId).agents[run.role];
      this.#securityEvent(type, run.projectId, run.assignmentId, { runId: run.runId, role: run.role, agentId, ...detail });
      this.#setMeta(EVENTS_KEY(run.runId), [...seen, type]);
    });
  }

  #outside(run: RunIdentity, project: Project, a: Assignment, r: AgentResponse): string[] {
    if (run.role !== "implementer") return [];
    return (r.changed ?? []).filter((path) => !isWithinAllowed(project.workspaceRoot, a.plan?.workspace.allowedPaths ?? [], path));
  }

  /** The security events of an answer, whatever becomes of the answer itself. */
  #judge(run: RunIdentity, project: Project, r: AgentResponse): void {
    const a = this.#require(run.projectId, run.assignmentId);
    if (r.security) this.#eventOnce(run, r.security, { reason: reasonText(r.reason, "") });
    const outside = this.#outside(run, project, a, r);
    if (outside.length > 0) this.#eventOnce(run, "BOUNDARY_VIOLATION", { paths: outside, count: outside.length });
    if (r.status !== "completed" || outside.length > 0) return;
    const verdict = this.#accept(a, project, run, r.output);
    if (!verdict.ok && verdict.security) this.#eventOnce(run, verdict.security, { errors: verdict.errors });
  }

  /** Keeps a finished answer until it is taken; one that is too large is remembered only as finished work. */
  #keep(run: RunIdentity, r: AgentResponse): void {
    const status = getRow<{ status: string }>(this.#db, "SELECT status FROM agent_runs WHERE id=?", run.runId)?.status;
    if (status !== "running" && status !== "discarded" && status !== "interrupted") return;
    if (isTerminal(this.#require(run.projectId, run.assignmentId).state) || this.#getMeta(DECLINED_KEY(run.runId))) return;
    if (r.status !== "completed") { this.#db.prepare("DELETE FROM meta WHERE key=?").run(RESULT_KEY(run.runId)); return; }
    let text: string | undefined;
    try { text = JSON.stringify(r); } catch { text = undefined; }
    if (text === undefined || text.length > MAX_KEPT_CHARS) this.#setMeta(SPENT_KEY(run.runId), { turns: r.turns, at: this.#now() });
    else this.#setMeta(RESULT_KEY(run.runId), { response: JSON.parse(text) as unknown, at: this.#now() });
  }

  #forget(runId: string): void {
    this.#db.prepare("DELETE FROM meta WHERE key IN (?, ?)").run(RESULT_KEY(runId), SPENT_KEY(runId));
  }

  /** What an adapter answered is noted at once, before anything can cut off what would have taken it. */
  #note(run: RunIdentity, project: Project, raw: unknown): void {
    const r = parseResponse(raw);
    if (!r) return;
    this.#quietly(() => this.#keep(run, r));
    this.#quietly(() => this.#judge(run, project, r));
  }

  #recorder(run: RunIdentity, project: Project): RunRecorder {
    return {
      spent: (turns) => this.#quietly(() => this.#setMeta(SPENT_KEY(run.runId), { turns: Number.isInteger(turns) && turns >= 0 ? turns : null, at: this.#now() })),
      completed: (response) => this.#note(run, project, response),
      violation: (security, reason) => this.#quietly(() => {
        if (PROVIDER_VIOLATION.test(security)) this.#eventOnce(run, security, { reason: reasonText(reason, "") });
      }),
      stillRunning: (reason) => this.#quietly(() => {
        const held = this.#getMeta<RunStop>(STOP_KEY(run.runId)) ?? { requestedAt: null, reason: "", returnedAt: null };
        this.#setMeta(STOP_KEY(run.runId), { ...held, unconfirmed: reasonText(reason, "it did not confirm that it ended").slice(0, 200) });
      }),
    };
  }

  #prepare(a: Assignment, project: Project, attempt: number, maxMs?: number): Prepared {
    return withTransaction(this.#db, () => {
      const step = a.state;
      if (!isAgentStep(step)) throw new NexusError("INTERNAL", `${step} is not an agent step`);
      const role = ROLE_OF[step];
      const adapter = this.#agents.get(a.agents[role]);
      if (!adapter) throw new NexusError("AGENT_NOT_REGISTERED", `agent ${a.agents[role]} is not registered in this process`);
      const sessionId = this.#sessionFor(a, role);
      const snapshot = this.registry.getSnapshot(a.projectId, a.snapshotId);
      if (!snapshot) throw new NexusError("SNAPSHOT_NOT_FOUND", "the assignment's requirement snapshot is missing");
      const runId = `RUN-${randomBytes(5).toString("hex")}`;
      const cancel = new AbortController();
      const own = stepTime(this.#db, project, role);
      const time: RunTime = maxMs !== undefined && maxMs < own.ms ? { ...own, ms: maxMs, setBy: "assignment" } : own;
      const continuing = this.#continuation(a, step);
      const context: AgentContext = { ...(continuing ? { continuation: { reason: continuing.reason, files: continuing.files, ...(continuing.guidance ? { guidance: continuing.guidance } : {}), ...(continuing.report ? { report: continuing.report } : {}) } } : {}), requirements: snapshot.requirements, workspaceRoot: project.workspaceRoot, allowedPaths: a.plan?.workspace.allowedPaths ?? null, signal: cancel.signal, timeLimitMs: time.ms, delivery: this.deliveryRequired(a.projectId, a.id), verification: (a.plan?.verification ?? []).map((c) => c.command),
        record: this.#recorder({ runId, sessionId, projectId: a.projectId, assignmentId: a.id, role, step, attempt }, project) };
      const base = { runId, sessionId, projectId: a.projectId, assignmentId: a.id, maxTurns: effectivePolicy(this.#db, project).maxTurnsPerRun ?? undefined, context };
      const needCandidate = (): { id: string; runId: string; report: ImplementationReport } => {
        const row = a.currentCandidateId ? getRow<{ run_id: string; report_json: string }>(this.#db, "SELECT run_id, report_json FROM candidates WHERE project_id=? AND id=?", a.projectId, a.currentCandidateId) : undefined;
        if (!a.currentCandidateId || !row) throw new NexusError("INTERNAL", `${step} requires a current candidate`);
        return { id: a.currentCandidateId, runId: row.run_id, report: JSON.parse(row.report_json) as ImplementationReport };
      };
      const built = (name: SchemaName, doc: unknown): void => {
        const v = validate(name, doc);
        if (!v.ok) throw new NexusError("INTERNAL", `engine built an invalid ${name}`, v.errors);
      };
      const repair = this.#getMeta<Repair>(REPAIR_KEY(a.projectId, a.id));
      if (repair && repair.step === step && repair.cycle === a.correctionCycle) context.repair = { errors: repair.errors, answer: repair.answer };
      let req: AgentRequest;
      switch (step) {
        case "ARCHITECTURE_ASSESSMENT":
          req = { ...base, role: "architect", step, input: {
            schema: "nexus.architecture-request/1", assignmentId: a.id, projectId: a.projectId, workspaceRoot: project.workspaceRoot,
            snapshot: { id: snapshot.id, version: snapshot.version, digest: snapshot.digest, requirements: snapshot.requirements },
          } };
          break;
        case "IMPLEMENTATION":
          if (!a.plan) throw new NexusError("INTERNAL", "implementation requires an approved plan");
          built("implementationAssignment", a.plan);
          req = { ...base, role: "implementer", step, input: a.plan };
          break;
        case "INDEPENDENT_REVIEW": {
          const c = needCandidate();
          const brief = this.#getMeta<string>(BRIEF_KEY(a.projectId, c.id));
          const input: ReviewRequest = { schema: "nexus.review-request/1", assignmentId: a.id, sessionId, candidateId: c.id, report: c.report, requirements: snapshot.requirements, ...(brief ? { instructions: brief } : {}) };
          built("reviewRequest", input);
          req = { ...base, context: { ...context, candidateRunId: c.runId, ...this.#provenance(c.runId), evidence: this.#handover(a, c.id, false) }, role: "reviewer", step, input };
          break;
        }
        case "VERIFICATION_BRIEFING": {
          const c = needCandidate();
          req = { ...base, context: { ...context, candidateRunId: c.runId, ...this.#provenance(c.runId) }, role: "architect", step, input: {
            schema: "nexus.briefing-request/1", assignmentId: a.id, sessionId, candidateId: c.id, report: c.report, requirements: snapshot.requirements,
            record: { plan: placeless(a.plan, this.#places(a.projectId)), ...this.#recordFor(a, c) },
          } };
          break;
        }
        case "CONTINUATION_DECISION": {
          const held = this.#getMeta<Continuation>(CONTINUATION_KEY(a.projectId, a.id));
          if (!held || (held.step !== "IMPLEMENTATION" && held.step !== "CORRECTION")) throw new NexusError("INTERNAL", "there is no unfinished step to look at");
          const input: ContinuationRequest = {
            schema: "nexus.continuation-request/1", assignmentId: a.id, sessionId, requirements: snapshot.requirements, tasks: a.plan?.tasks ?? [],
            interrupted: { step: held.step, reason: held.reason, runsWithoutProgress: held.stalls, continuations: held.count, filesChangedByLastRun: held.files },
          };
          req = { ...base, role: "architect", step, input };
          break;
        }
        case "DELEGATION_DECISION": {
          const c = needCandidate();
          const d = currentDelegation(this.#db, a.projectId, a.id);
          const requests = this.#waiting(a).map((r) => ({
            id: `REQ-${short(r.digest)}`, command: r.command, decidable: this.#eligible(a, r),
            ...(r.script === null ? {} : { script: r.script }), ...(r.why === "" ? {} : { note: r.why }),
          }));
          req = { ...base, context: { ...context, candidateRunId: c.runId }, role: "architect", step, input: {
            schema: "nexus.decision-request/1", assignmentId: a.id, sessionId, candidateId: c.id, requirements: snapshot.requirements, tasks: a.plan?.tasks ?? [],
            report: c.report,
            delegated: { forms: (d?.classes ?? []).map((f) => FORM_NAMES[f]), commands: (d?.commands ?? []).map((x) => x.text) }, requests,
            // What was decided before, so that a need going round in circles can be seen as one.
            earlier: placeless(permissions(this.#db, a.projectId, a.id).filter((p) => !this.#waiting(a).some((r) => r.command === p.command)).map((p) => ({ command: redact(p.command), disposition: p.disposition })), this.#places(a.projectId)),
          } };
          break;
        }
        case "CORRECTION": {
          const c = needCandidate();
          const rows = this.#toCorrect(a, c.id);
          const input: CorrectionRequest = {
            schema: "nexus.correction-request/1", assignmentId: a.id, sessionId, candidateId: c.id, cycle: Math.max(1, a.correctionCycle), maxCycles: Math.max(1, a.correctionCycle, a.maxCorrectionCycles ?? 0),
            blockingFindings: rows.map((f) => ({ id: f.finding_id, requirementIds: JSON.parse(f.requirement_ids_json) as string[], description: redact(f.description) })), ...(this.#getMeta<string>(INSTRUCTED_KEY(a.projectId, c.id)) ? { instructions: this.#getMeta<string>(INSTRUCTED_KEY(a.projectId, c.id))! } : {}),
          };
          built("correctionRequest", input);
          req = { ...base, context: { ...context, ...(a.plan ? { plan: a.plan } : {}) }, role: "implementer", step, input };
          break;
        }
        case "ARCHITECT_ASSESSMENT": {
          const c = needCandidate();
          req = { ...base, context: { ...context, candidateRunId: c.runId, ...this.#provenance(c.runId) }, role: "architect", step, input: { schema: "nexus.assessment-request/1", assignmentId: a.id, sessionId, candidateId: c.id, report: c.report, requirements: snapshot.requirements, ...this.#recordFor(a, c) } };
          break;
        }
      }
      this.#db.prepare("INSERT INTO agent_runs(id,project_id,assignment_id,session_id,step,attempt,cycle,status,input_json,started_at) VALUES(?,?,?,?,?,?,?,'running',?,?)")
        .run(runId, a.projectId, a.id, sessionId, step, attempt, a.correctionCycle, JSON.stringify(req.input), this.#now());
      this.#db.prepare("UPDATE agent_sessions SET status='running' WHERE id=?").run(sessionId);
      this.#setMeta(RUN_LIMIT_KEY(runId), { ms: time.ms, setBy: time.setBy });
      const texts = [...snapshot.requirements.map((r) => r.text), ...(req.step === "CORRECTION" ? req.input.blockingFindings.map((f) => f.description) : [])];
      // What else is known of this assignment: it can only raise the effort chosen (effort/policy.ts).
      const report = "report" in req.input ? req.input.report : undefined;
      const known = [a.title,
        ...(a.plan ? [a.plan.summary, ...a.plan.tasks.map((t) => t.description), ...a.plan.workspace.allowedPaths] : []),
        ...(report ? [report.summary, ...report.changes.flatMap((c) => [c.path, c.description])] : [])];
      this.#hooks.runPrepared?.({ runId, projectId: a.projectId, assignmentId: a.id, role, step, task: { texts, context: known, cycle: a.correctionCycle } });
      patchAssignment(this.#db, this.#now, a.projectId, a.id, { runCount: a.runCount + 1 });
      const baseSeq = this.#lastSeq(a.projectId, a.id);
      return { baseSeq, runId, sessionId, projectId: a.projectId, assignmentId: a.id, role, step, attempt, req, adapter, cancel, time };
    });
  }

  /**
   * What the assessing Architect is told of the review (NXR-3): the verdict and findings on exactly this candidate, and the findings
   * this candidate answers, which are those of the one before it. Nothing older is given, so that nothing stale is taken for current.
   */
  /**
   * The findings on a candidate that are to be corrected. The Architect judged the Reviewer's: one about requirements it did not find
   * wanting stays on record and is not sent on. Where no assessment says what was wanting, every blocking finding is sent.
   */
  #toCorrect(a: Assignment, candidateId: string): FindingRow[] {
    const rows = allRows<FindingRow & { step: string }>(this.#db, "SELECT f.*, r.step FROM findings f JOIN agent_runs r ON r.id=f.run_id WHERE f.project_id=? AND f.assignment_id=? AND f.candidate_id=? AND f.severity='blocking' ORDER BY f.seq", a.projectId, a.id, candidateId);
    const ids = (f: FindingRow) => JSON.parse(f.requirement_ids_json) as string[];
    const wanting = new Set(rows.filter((f) => f.step === "ARCHITECT_ASSESSMENT").flatMap(ids));
    return wanting.size === 0 ? rows : rows.filter((f) => f.step !== "INDEPENDENT_REVIEW" || ids(f).some((i) => wanting.has(i)));
  }

  /** What the Architect is given of a candidate: the review of it, what was rejected before, and what is on record of how it was made. */
  #recordFor(a: Assignment, c: { id: string; report: ImplementationReport }): { review: unknown; corrections: unknown[]; record: Record<string, unknown> } {
    const rejected = allRows<{ candidate_id: string; requirement_ids_json: string }>(this.#db, "SELECT candidate_id, requirement_ids_json FROM findings WHERE project_id=? AND assignment_id=? AND severity='blocking' AND candidate_id<>? ORDER BY seq", a.projectId, a.id, c.id);
    const earlierRejections = [...new Set(rejected.map((f) => f.candidate_id))].map((candidateId) => ({ candidateId, requirementIds: [...new Set(rejected.filter((f) => f.candidate_id === candidateId).flatMap((f) => JSON.parse(f.requirement_ids_json) as string[]))] }));
    return {
      ...placeless(this.#reviewRecord(a, c), this.#places(a.projectId)),
      record: { ...placeless(assessmentRecord(this.#db, a, { candidateId: c.id, since: this.#revisedAfter(a.projectId, a.id), evidence: this.#hooks.evidence?.(a.projectId, a.id) ?? [] }), this.#places(a.projectId)), activity: this.#handover(a, c.id, true), earlierRejections, candidateHistory: this.#history(a, c.id) },
    };
  }

  /** How each earlier candidate of these requirements fared, in order: what a run of refinements of one matter shows itself by. */
  #history(a: Assignment, candidateId: string): Array<Record<string, unknown>> {
    const earlier = allRows<{ id: string }>(this.#db, "SELECT c.id FROM candidates c JOIN agent_runs r ON r.id=c.run_id WHERE c.project_id=? AND c.assignment_id=? AND r.rowid>? AND c.ordinal < (SELECT ordinal FROM candidates WHERE project_id=? AND id=?) ORDER BY c.ordinal",
      a.projectId, a.id, this.#revisedAfter(a.projectId, a.id), a.projectId, candidateId);
    const assessments = allRows<{ output_json: string | null }>(this.#db, "SELECT output_json FROM agent_runs WHERE project_id=? AND assignment_id=? AND step='ARCHITECT_ASSESSMENT' AND status='completed' ORDER BY rowid DESC", a.projectId, a.id)
      .map((r) => JSON.parse(r.output_json ?? "null") as VerificationResult | null);
    return earlier.map(({ id }) => {
      const review = this.#reviewOf(a, id);
      const judged = assessments.find((o) => o?.candidateId === id);
      const count = (severity: string): number => (review?.findings ?? []).filter((f) => f.severity === severity).length;
      return {
        candidate: id, reviewVerdict: review?.verdict ?? "none", blockingFindings: count("blocking"), nonBlockingFindings: count("non_blocking"),
        architectFoundUnmet: judged ? judged.results.filter(isDefect).map((r) => r.requirementId) : "not assessed",
        ...(judged?.progress ? { architectReportedProgress: redact(judged.progress) } : {}),
      };
    });
  }

  /** Where the project is on this computer, to be left out of what is handed on. */
  #places(projectId: string): string[] { return [this.#hooks.folderOf?.(projectId) ?? "", this.registry.getProject(projectId)?.workspaceRoot ?? ""]; }

  #handover(a: Assignment, candidateId: string, reviews: boolean): Record<string, unknown> {
    return handover(this.#db, { projectId: a.projectId, assignmentId: a.id, candidateId, reviews, since: this.#revisedAfter(a.projectId, a.id), evidence: this.#hooks.evidence?.(a.projectId, a.id) ?? [],
      folders: this.#places(a.projectId) });
  }

  #reviewRecord(a: Assignment, c: { id: string; report: ImplementationReport }): { review: unknown; corrections: unknown[] } {
    const found = (candidateId: string): FindingRow[] => allRows<FindingRow>(this.#db, "SELECT * FROM findings WHERE project_id=? AND assignment_id=? AND candidate_id=? ORDER BY seq", a.projectId, a.id, candidateId);
    const requirements = (f: FindingRow) => JSON.parse(f.requirement_ids_json) as string[];
    // What one agent wrote goes to the next without any credential it quoted.
    const shown = (f: FindingRow) => ({ id: f.finding_id, severity: f.severity, requirementIds: requirements(f), description: redact(f.description) });
    const reviews = allRows<{ id: string; output_json: string | null }>(this.#db, "SELECT id, output_json FROM agent_runs WHERE project_id=? AND assignment_id=? AND step='INDEPENDENT_REVIEW' AND status='completed' ORDER BY rowid DESC", a.projectId, a.id);
    let review: unknown = null;
    for (const r of reviews) {
      const o = JSON.parse(r.output_json ?? "null") as { candidateId?: string; verdict?: string; findings?: Array<{ id: string; evidence: unknown }>; checks?: Array<{ requirementId: string; result: string; method: string; evidence: Evidence[] }>; notPerformed?: string[] } | null;
      if (o?.candidateId !== c.id) continue;
      const evidence = new Map((o.findings ?? []).map((f) => [f.id, f.evidence]));
      // The Reviewer's own account of how each requirement was checked. Where there is none, that is said, not filled in.
      review = { candidateId: c.id, verdict: o.verdict, checks: o.checks?.map((k) => ({ requirementId: k.requirementId, result: k.result, method: redact(k.method), evidence: k.evidence.map((e) => ({ ...e, ref: redact(e.ref) })) })) ?? "not given", notPerformed: o.notPerformed?.map((n) => redact(n)) ?? "not given", findings: found(c.id).filter((f) => f.run_id === r.id).map((f) => ({ ...shown(f), evidence: (evidence.get(f.finding_id) as Evidence[] | undefined)?.map((e) => ({ ...e, ref: redact(e.ref) })) })) };
      break;
    }
    const before = getRow<{ id: string }>(this.#db, "SELECT id FROM candidates WHERE project_id=? AND assignment_id=? AND ordinal = (SELECT ordinal FROM candidates WHERE project_id=? AND id=?) - 1", a.projectId, a.id, a.projectId, c.id);
    const earlier = before ? found(before.id).filter((f) => f.severity === "blocking") : [];
    const corrections = (c.report.findingResponses ?? []).flatMap((answer) => {
      const f = earlier.find((x) => x.finding_id === answer.findingId);
      return f ? [{ findingId: f.finding_id, raisedOn: before!.id, requirementIds: requirements(f), description: redact(f.description), response: answer.response, rationale: redact(answer.rationale) }] : [];
    });
    return { review, corrections };
  }

  async #invoke(p: Prepared, project: Project): Promise<Outcome> {
    const { adapter, req, cancel, time } = p;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const key = `${p.projectId}/${p.assignmentId}`;
    this.#working.add(key);
    try {
      // Noted as it arrives, also after a time limit has ended the wait for it.
      const work = Promise.resolve().then(() => adapter.run(req))
        .then((response) => { this.#note(p, project, response); return response; })
        .finally(() => {
          this.#working.delete(key);
          this.#returned(p.runId);
          if (cancel.signal.aborted) for (const listener of this.#stoppedEnded) listener();
        });
      const clock = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(TIMEOUT); this.#askedToStop(p.runId, "time limit"); cancel.abort("time limit"); }, time.ms); });
      return { kind: "response", response: await Promise.race([work, clock]) };
    } catch (e) {
      return e === TIMEOUT ? { kind: "timeout" } : { kind: "threw", error: e };
    } finally { clearTimeout(timer); }
  }

  #closeRun(runId: string, sessionId: string, status: string, f: { output?: unknown; error?: string; turns?: number } = {}): void {
    if (runId === this.#adopting) return;
    let out: string | null = null;
    if (f.output !== undefined) {
      // What cannot be written out, such as a value nested too deeply, cannot be turned into a string safely either.
      try { out = JSON.stringify(f.output) ?? null; } catch { out = JSON.stringify("an output that could not be recorded"); }
    }
    const t = this.#now();
    const turns = Number.isInteger(f.turns) && (f.turns as number) >= 0 ? f.turns : null;
    // A refused answer that is judged again (Astra R2): the run ended when it ended. Its record keeps that time; when it was judged again is
    // in the rejudgement record, beside what it was refused for.
    const end = runId === this.#rejudging ? "COALESCE(ended_at, ?)" : "?";
    this.#db.prepare(`UPDATE agent_runs SET status=?, output_json=?, error=?, turns=?, ended_at=${end} WHERE id=?`).run(status, out, f.error ?? null, turns ?? null, t, runId);
    this.#db.prepare(`UPDATE agent_sessions SET status=?, ended_at=${end} WHERE id=?`).run(status, t, sessionId);
    // Only a run that was cut off keeps its finished work: every other end has judged it.
    if (status !== "discarded" && status !== "interrupted") this.#forget(runId);
  }

  /** A refused start: the run stays on record, and counts neither as an attempt (see #attempts) nor as a run. */
  #notAttempted(runId: string, projectId: string, id: string, taken: boolean): void {
    this.#setMeta((taken ? UNATTEMPTED_KEY : SET_ASIDE_KEY)(runId), true);
    patchAssignment(this.#db, this.#now, projectId, id, { runCount: this.#require(projectId, id).runCount - 1 });
  }

  #finalize(projectId: string, id: string, project: Project, p: Prepared, outcome: Outcome): StepResult {
    return withTransaction(this.#db, () => {
      const answered = outcome.kind === "response" ? parseResponse(outcome.response) : null;
      const now = this.#require(projectId, id);
      // The assignment may have been paused, halted or otherwise moved while the agent was running.
      const moved = now.state !== p.step || this.isHalted() || this.projectHaltInfo(projectId) !== null || this.#lastSeq(projectId, id) !== p.baseSeq;
      if (answered?.unattempted) this.#notAttempted(p.runId, projectId, id, !moved);
      const fresh = this.#require(projectId, id);
      const rawResponse: unknown = outcome.kind === "response" ? outcome.response : undefined;
      const lenient = isRecord(rawResponse) ? { output: rawResponse.output, turns: typeof rawResponse.turns === "number" ? rawResponse.turns : undefined } : {};
      // What it did that it may not is on record already: #invoke noted its answer as it arrived.
      if (moved) {
        this.#closeRun(p.runId, p.sessionId, "discarded", { ...lenient, error: `assignment changed while the agent was running (now ${fresh.state}); result discarded` });
        return { ran: true, discarded: true, assignment: fresh };
      }
      if (outcome.kind === "timeout") {
        const limit = describeStepTime(p.role, p.time);
        this.#closeRun(p.runId, p.sessionId, "failed", { error: `timed out after ${p.time.ms} ms: ${limit} stopped the run` });
        // A retry is told that the folder may hold part of the work. The Architect's look has no work of its own to tell of.
        const stepNow = p.step === "CONTINUATION_DECISION" ? this.#leaveDecision(fresh) : fresh;
        if (p.step !== "CONTINUATION_DECISION") {
          const before = this.#continuation(fresh, p.step);
          this.#setMeta(CONTINUATION_KEY(projectId, id), { ...(before ?? { step: p.step, cycle: fresh.correctionCycle, files: [], stalls: 0, count: 0, since: 0 }), reason: "an earlier run of this step was stopped by its time limit" } satisfies Continuation);
        }
        // Recoverable (NEXUS-09): the owner decides whether it runs again. It had started, so the attempt is used.
        const why = `execution time bound exceeded: ${limit} stopped the run. It had started, so it used one attempt and may have been charged; retrying may be charged again. If the work needs longer, raise the limit under the project's time limits before retrying.`;
        return { ran: true, assignment: this.#blockOrFail(stepNow, project, p, "AGENT_BLOCKED", why) };
      }
      if (outcome.kind === "threw") {
        const msg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        this.#closeRun(p.runId, p.sessionId, "failed", { error: `adapter threw: ${msg}` });
        return { ran: true, assignment: applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "AGENT_FAILED", actor: ENGINE, reason: `adapter threw: ${msg}` }) };
      }
      const r = answered;
      if (!r) {
        this.#closeRun(p.runId, p.sessionId, "invalid", { output: rawResponse, error: "adapter response is not a valid AgentResponse (status, and an integer turn count >= 0, are required)" });
        return { ran: true, assignment: this.#blockOrFail(fresh, project, p, "OUTPUT_INVALID", "adapter response was not a valid agent response") };
      }
      return { ran: true, assignment: this.#apply(fresh, project, p, r) };
    });
  }

  /** Judges one answer of a run of the step the assignment is at, and moves the assignment accordingly. */
  #apply(fresh: Assignment, project: Project, p: RunIdentity, r: AgentResponse): Assignment {
      const { projectId, assignmentId: id } = p;
      // The events of the answer; each is recorded once, so that one noted as it arrived is not doubled.
      if (r.security) this.#eventOnce(p, r.security, { reason: reasonText(r.reason, "") });
      // What an implementer's run really changed is judged too, whatever its report says and however it ended.
      const outside = this.#outside(p, project, fresh, r);
      if (outside.length > 0) this.#eventOnce(p, "BOUNDARY_VIOLATION", { paths: outside, count: outside.length });
      // The turn number is the program's to hold (`--max-turns`): what it counts and reports afterwards does not undo finished work.
      if ((r.limit === "turns" || r.limit === "size" || (r.limit === "time" && p.step === "CONTINUATION_DECISION")) && outside.length === 0) return this.#limitReached(fresh, p, r);
      if (r.status === "failed") {
        const why = reasonText(r.reason, "agent reported failure");
        this.#closeRun(p.runId, p.sessionId, "failed", { output: r.output, turns: r.turns, error: why });
        return applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: "AGENT_FAILED", actor: ENGINE, reason: why });
      }
      if (r.status === "blocked") {
        const why = reasonText(r.reason, "agent reported itself blocked");
        this.#closeRun(p.runId, p.sessionId, "blocked", { output: r.output, turns: r.turns, error: why });
        return this.#blockOrFail(fresh, project, r.unattempted ? { ...p, attempt: p.attempt - 1 } : p, "AGENT_BLOCKED", why);
      }

      if (outside.length > 0) {
        const why = `${OUTSIDE_ERROR}: ${outside.join(", ")} (put them back before the step is tried again)`;
        this.#closeRun(p.runId, p.sessionId, "invalid", { output: r.output, turns: r.turns, error: why });
        return this.#blockOrFail(fresh, project, p, "OUTPUT_INVALID", why);
      }

      const verdict = this.#accept(fresh, project, p, r.output);
      if (!verdict.ok) {
        const summary = verdict.errors.map((e) => `${e.code}@${e.path || "$"}: ${e.message}`).join("; ");
        this.#closeRun(p.runId, p.sessionId, "invalid", { output: r.output, turns: r.turns, error: summary });
        if (verdict.security) this.#eventOnce(p, verdict.security, { errors: verdict.errors });
        // A fault in how the answer was written goes back to its author, and nothing else runs again. It goes on while that gets
        // somewhere: every fault is one not pointed out before, or none has come back and fewer are left. Kinds of fault are finite and a
        // falling number ends, so this ends without a count of attempts.
        const faults = [...new Set(verdict.errors.map(faultKind))];
        const held = this.#getMeta<Repair>(REPAIR_KEY(projectId, id));
        const before = held && held.step === p.step && held.cycle === fresh.correctionCycle ? held : null;
        const seen = before?.seen ?? [];
        const again = faults.filter((f) => seen.includes(f));
        const advanced = again.length === 0 || (again.every((f) => (before?.last ?? seen).includes(f)) && verdict.errors.length < (before?.count ?? 0));
        // An owner-set attempt limit counts a repair like any attempt. An answer that cannot be written out cannot be handed back.
        const max = effectivePolicy(this.#db, project).maxStepAttempts;
        let answer: string | undefined;
        try { answer = typeof r.output === "string" ? r.output : JSON.stringify(r.output); } catch { answer = undefined; }
        if (!verdict.security && !NOT_A_FORMAT_FAULT.includes(verdict.code) && advanced && answer !== undefined && (max === null || p.attempt < max)) {
          this.#setMeta(REPAIR_KEY(projectId, id), { step: p.step, cycle: fresh.correctionCycle, seen: [...new Set([...seen, ...faults])], last: faults, count: verdict.errors.length, errors: summary, answer: redact(answer) } satisfies Repair);
          return this.#require(projectId, id);
        }
        return this.#blockOrFail(fresh, project, p, "OUTPUT_INVALID", `invalid ${p.step} output: ${summary}${advanced ? "" : " (the same problem came back after it was pointed out)"}`);
      }
      this.#closeRun(p.runId, p.sessionId, "completed", { output: r.output, turns: r.turns });
      this.#db.prepare("DELETE FROM meta WHERE key=?").run(REPAIR_KEY(projectId, id));
      // The Architect's look takes no attempt from itself; a step that is finished carries nothing further.
      if (p.step === "CONTINUATION_DECISION") this.#setMeta(CONTINUED_KEY(p.runId), true);
      else this.#db.prepare("DELETE FROM meta WHERE key=?").run(CONTINUATION_KEY(projectId, id));
      verdict.commit();
      applyTransition(this.#db, this.#now, { projectId, assignmentId: id, event: verdict.event, actor: ENGINE, blockReason: verdict.blockReason });
      verdict.afterCommit?.();
      return this.#require(projectId, id);
  }

  /** Malformed or blocked step: stop and ask the owner. Nothing is ended: with no attempts left, each approval gives one more. */
  #blockOrFail(a: Assignment, project: Project, p: RunIdentity, event: "AGENT_BLOCKED" | "OUTPUT_INVALID", reason: string): Assignment {
    const max = effectivePolicy(this.#db, project).maxStepAttempts;
    const left = max === null ? "" : p.attempt >= max ? `All ${max} attempts are used; approving gives one more. ` : `${max - p.attempt} attempt(s) left. `;
    const blocked = applyTransition(this.#db, this.#now, { projectId: a.projectId, assignmentId: a.id, event, actor: ENGINE, blockReason: reason });
    this.#retryRequest(a, p, `Retry ${p.step}? ${left}${this.#chargedNote(p.runId)}${reason}`);
    return blocked;
  }

  #retryRequest(a: Assignment, p: RunIdentity, summary: string): void {
    this.approvals.createRequest({
      projectId: a.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "retry_step",
      summary, evidence: [{ kind: "log", ref: `run:${p.runId}` }],
    });
  }

  #continuation(a: Assignment, step: State): Continuation | null {
    const held = this.#getMeta<Continuation>(CONTINUATION_KEY(a.projectId, a.id));
    return held && held.step === step && held.cycle === a.correctionCycle ? held : null;
  }

  /** Back from the Architect's look to the step it was about, so that a retry is of that step. */
  #leaveDecision(a: Assignment): Assignment {
    const held = this.#getMeta<Continuation>(CONTINUATION_KEY(a.projectId, a.id));
    return applyTransition(this.#db, this.#now, { projectId: a.projectId, assignmentId: a.id, event: held?.step === "CORRECTION" ? "CORRECTION_CONTINUED" : "IMPLEMENTATION_CONTINUED", actor: ENGINE, reason: "the Architect's look at the unfinished step did not finish" });
  }

  /**
   * A run stopped at its turn limit or by a stream safeguard. What it did stays, and the step goes on: at once while it is getting
   * somewhere, after the Architect has looked where that is doubtful, and with the owner's word where it is not. Changed files alone are
   * not progress: the folder has to be in a state not seen before (or, where no state is known, hold a file not changed before).
   */
  #limitReached(a: Assignment, p: RunIdentity, r: AgentResponse): Assignment {
    const why = reasonText(r.reason, "the run was stopped before it finished");
    this.#closeRun(p.runId, p.sessionId, "blocked", { output: r.output, turns: r.turns, error: why });
    this.#setMeta(CONTINUED_KEY(p.runId), true);
    // The Architect's own look: the unfinished step's record stays as it is, and the owner decides.
    if (p.step === "CONTINUATION_DECISION") {
      return this.#askOwner(this.#leaveDecision(a), p, "the Architect's look at the unfinished step was itself stopped before it finished. Approve a retry to continue the step.");
    }
    const before = this.#continuation(a, p.step);
    const changed = (r.changed ?? []).map((path) => redact(path));
    const builds = p.step === "IMPLEMENTATION" || p.step === "CORRECTION";
    const states = before?.states ?? [], seen = before?.seen ?? [];
    const progressed = changed.length > 0 && (r.workspaceState === undefined ? changed.some((f) => !seen.includes(f)) : !states.includes(r.workspaceState));
    const stalls = progressed ? 0 : (before?.stalls ?? 0) + 1;
    const since = (before?.since ?? 0) + 1;
    const next: Continuation = {
      step: p.step, cycle: a.correctionCycle, reason: r.limit === "size" ? "an earlier run of this step was stopped by a safeguard on the size of its output" : "an earlier run of this step reached its turn limit before it finished",
      files: changed, stalls, since, count: (before?.count ?? 0) + 1, reviews: before?.reviews ?? 0,
      states: (r.workspaceState === undefined ? states : [...states, r.workspaceState]), seen: [...new Set([...seen, ...changed])],
      ...(before?.guidance ? { guidance: before.guidance } : {}), ...(before?.report ? { report: before.report } : {}),
    };
    const key = CONTINUATION_KEY(a.projectId, a.id);
    const restart = (): void => this.#setMeta(key, { ...next, stalls: 0, since: 0, reviews: 0, states: [], seen: [] });
    if (stalls >= (builds ? STALLS_FOR_OWNER : READING_STALLS_FOR_OWNER)) {
      restart();
      return this.#askOwner(a, p, `no progress: ${stalls} runs of ${p.step} in a row stopped before finishing without getting further. Narrow the task, or change the limit that stopped them, then approve the retry.`);
    }
    if (builds && (stalls === STALLS_FOR_ARCHITECT || since >= CONTINUATIONS_PER_REVIEW)) {
      if ((next.reviews ?? 0) >= REVIEWS_BEFORE_OWNER) {
        restart();
        return this.#askOwner(a, p, `${p.step} is unfinished after ${next.count} runs and ${REVIEWS_BEFORE_OWNER} looks by the Architect. Approve a retry to carry on.`);
      }
      this.#setMeta(key, { ...next, since: 0, reviews: (next.reviews ?? 0) + 1 });
      return applyTransition(this.#db, this.#now, { projectId: a.projectId, assignmentId: a.id, event: "LIMIT_REVIEW_REQUESTED", actor: ENGINE, reason: `${p.step} is unfinished after ${next.count} run(s) that stopped before finishing` });
    }
    this.#setMeta(key, next);
    return this.#require(a.projectId, a.id);
  }

  #askOwner(a: Assignment, p: RunIdentity, why: string): Assignment {
    const reason = why;
    const blocked = applyTransition(this.#db, this.#now, { projectId: a.projectId, assignmentId: a.id, event: "AGENT_BLOCKED", actor: ENGINE, blockReason: reason });
    this.#retryRequest(a, p, `Retry ${blocked.retryState}? ${reason}`);
    return blocked;
  }

  /** The newest thing that happened to the assignment, holds apart, was the owner saying to go again. */
  #ownerAllowed(a: Assignment): boolean {
    const last = getRow<{ event: string }>(this.#db, "SELECT event FROM transitions WHERE project_id=? AND assignment_id=? AND event NOT IN ('PAUSE','RESUME','HALT','CLEAR_HALT') ORDER BY seq DESC LIMIT 1", a.projectId, a.id);
    return last !== undefined && OWNER_RETRIES.includes(last.event);
  }

  /** What each of these requirements has been through: unmet without a break up to this candidate, or resolved in between and unmet again. */
  #standing(a: Assignment, candidateId: string, requirementIds: readonly string[]): string {
    const before = this.#rejections(a, candidateId);
    return [...new Set(requirementIds)].sort().map((id) => {
      let row = 0;
      while (row < before.length && before[before.length - 1 - row]!.has(id)) row += 1;
      const all = before.filter((set) => set.has(id)).length;
      if (all > row) return `${id} unmet again after having been resolved (${all + 1} candidates in all)`;
      return row > 0 ? `${id} unmet on ${row + 1} candidates in a row` : `${id} unmet on this candidate`;
    }).join("; ");
  }

  /** The requirements each earlier candidate was rejected for, oldest first, since the requirements were last revised. */
  #rejections(a: Assignment, candidateId: string): Array<Set<string>> {
    const before = allRows<{ id: string }>(this.#db, "SELECT c.id FROM candidates c JOIN agent_runs r ON r.id=c.run_id WHERE c.project_id=? AND c.assignment_id=? AND r.rowid>? AND c.ordinal < (SELECT ordinal FROM candidates WHERE project_id=? AND id=?) ORDER BY c.ordinal",
      a.projectId, a.id, this.#revisedAfter(a.projectId, a.id), a.projectId, candidateId);
    return before.map((c) => new Set(allRows<FindingRow>(this.#db, "SELECT * FROM findings WHERE project_id=? AND assignment_id=? AND candidate_id=? AND severity='blocking'", a.projectId, a.id, c.id)
      .flatMap((f) => JSON.parse(f.requirement_ids_json) as string[])));
  }

  /** Every requirement rejected now was rejected on enough earlier candidates too, whatever else was rejected beside it then. */
  #repeating(a: Assignment, candidateId: string, requirementIds: readonly string[]): boolean {
    const rejected = this.#rejections(a, candidateId);
    return requirementIds.length > 0 && requirementIds.every((id) => rejected.filter((set) => set.has(id)).length >= SAME_REJECTIONS - 1);
  }

  /** Whether the folder this candidate left is one an earlier candidate already left. False where no folder state is on record. */
  #seenBefore(a: Assignment, candidateId: string): boolean {
    const made = allRows<{ id: string; run_id: string }>(this.#db, "SELECT id, run_id FROM candidates WHERE project_id=? AND assignment_id=? ORDER BY ordinal", a.projectId, a.id);
    const states = new Map((this.#hooks.evidence?.(a.projectId, a.id) ?? []).map((e) => [e.runId, e.folderAfter]));
    const at = made.findIndex((c) => c.id === candidateId);
    const now = at < 0 ? undefined : states.get(made[at]!.run_id);
    return now !== undefined && made.slice(0, at).some((c) => states.get(c.run_id) === now);
  }

  /** The independent review of one candidate, as it was given. */
  #reviewOf(a: Assignment, candidateId: string): { verdict?: string; findings?: Array<{ id: string; severity: string; description: string; requirementIds: string[] }> } | undefined {
    return allRows<{ output_json: string | null }>(this.#db, "SELECT output_json FROM agent_runs WHERE project_id=? AND assignment_id=? AND step='INDEPENDENT_REVIEW' AND status='completed' ORDER BY rowid DESC", a.projectId, a.id)
      .map((r) => JSON.parse(r.output_json ?? "null") as { candidateId?: string; verdict?: string; findings?: Array<{ id: string; severity: string; description: string; requirementIds: string[] }> } | null).find((r) => r?.candidateId === candidateId) ?? undefined;
  }

  /** The Architect's reasons as blocking findings: the delivery instructions where they are wrong, and each requirement found unmet. */
  #assessmentFindings(o: VerificationResult, all: string[], takes: (x: Judged | undefined) => boolean) {
    // Everything cited goes with the finding: nothing is shortened on the way to the Implementer (NXR-4).
    const said = (evidence: Evidence[]) => evidence.map((x) => x.ref).join("; ") || "no reason was given";
    const also = o.ownerDecision ? ` The Architect also asked the owner to decide: ${o.ownerDecision}` : "";
    return [
      ...(o.delivery && takes(o.delivery) ? [{ id: DELIVERY_FINDING, requirementIds: all, description: `The Architect rejected the delivery instructions: ${said(o.delivery.evidence)}${also}`, evidence: o.delivery.evidence }] : []),
      ...o.results.filter(takes).map((r) => ({ id: `VERIFY-${r.requirementId}`.slice(0, 96), requirementIds: [r.requirementId], description: `The Architect found requirement ${r.requirementId} unmet: ${said(r.evidence)}${also}`, evidence: r.evidence })),
    ];
  }

  /** What the owner is asked to accept: the Reviewer's verdict as it was, and every requirement nobody verified. */
  #acceptanceSummary(a: Assignment, candidateId: string, o: VerificationResult): string {
    const review = this.#reviewOf(a, candidateId);
    const open = [...o.results.filter((r) => r.result === "unverified").map((r) => r.requirementId), ...(o.delivery?.result === "unverified" ? ["the delivery instructions"] : [])];
    const listed = (severity: string): string[] => (review?.findings ?? []).filter((f) => f.severity === severity).map((f) => `${f.id}: ${redact(f.description)}`);
    const found = listed("blocking"), minor = listed("non_blocking");
    return [
      `Accept candidate ${candidateId}?`,
      open.length ? `NOT VERIFIED: ${open.join(", ")}. ${o.accessProblem ?? ""}` : "",
      review?.verdict === "pass" ? "Independent review passed and the architect's assessment is complete."
        : `The independent review did not pass it. Reviewer's verdict: ${(review?.verdict ?? "none").toUpperCase()}.${found.length ? ` Reviewer found: ${found.join("; ")}` : ""} The Architect judged the requirements and found none unmet. Architect's reasons: ${redact(o.reviewDisagreement ?? "none given")}`,
      o.carried?.length ? `Carried forward, not required for acceptance (the Architect's account): ${o.carried.map((x) => `${x.kind.replaceAll("_", " ")}: ${redact(x.note)}`).join("; ")}` : "",
      minor.length ? `The Reviewer's non-blocking findings on this candidate: ${minor.join("; ")}` : "",
      "Only the owner can accept.",
    ].filter(Boolean).join(" ");
  }

  #recordFindings(a: { projectId: string; id: string }, runId: string, candidateId: string, findings: Array<{ id: string; requirementIds: string[]; description: string; evidence: Evidence[] }>): void {
    for (const f of findings) {
      this.#db.prepare("INSERT INTO findings(project_id,assignment_id,candidate_id,run_id,finding_id,severity,requirement_ids_json,description,evidence_json,created_at) VALUES(?,?,?,?,?,'blocking',?,?,?,?)")
        .run(a.projectId, a.id, candidateId, runId, f.id, JSON.stringify(f.requirementIds), f.description, JSON.stringify(f.evidence), this.#now());
    }
  }

  /**
   * A failed assessment goes back to the Implementer through the ordinary correction (NXR-5): the Architect's reasons are its blocking
   * findings, the same limit holds, and review and assessment follow. What the Architect says the owner must decide does not come here.
   */
  #assessmentCorrected(a: Assignment, p: RunIdentity, o: VerificationResult, all: string[], why: string): Accepted {
    const findings = this.#assessmentFindings(o, all, isDefect);
    // Where the instructions are wrong, what the Architect said of them is part of what the owner is told.
    if (isDefect(o.delivery)) why = `${why}: ${o.delivery!.evidence.map((x) => x.ref).join("; ")}`;
    const limitHit = a.correctionCycle >= bounded(a.maxCorrectionCycles);
    const repeated = findings.flatMap((f) => f.requirementIds);
    // The same requirements again: the Architect says whether the work is getting anywhere. Its account does not count for work that
    // is back in a state it was already in.
    const stalled = !limitHit && this.#repeating(a, o.candidateId, repeated) && !(o.progress?.trim() && !this.#seenBefore(a, o.candidateId));
    const standing = limitHit || stalled ? this.#standing(a, o.candidateId, repeated) : "";
    // What the owner is deciding about: which work, and what of it is still wanting. It stays where it is, unaccepted.
    const held = `Current candidate ${o.candidateId}, not accepted. Outstanding: ${standing || "the delivery instructions"}.`;
    return {
      ok: true, event: limitHit ? "CORRECTION_LIMIT_REACHED" : stalled ? "NO_PROGRESS" : isDefect(o.delivery) ? "DELIVERY_REJECTED" : "ASSESSMENT_CORRECTION",
      blockReason: limitHit ? `correction limit reached (${a.maxCorrectionCycles} cycle(s)); architect assessment found ${why}` : stalled ? `no progress: ${standing}. Architect assessment found ${why}` : undefined,
      commit: () => {
        this.#recordFindings(a, p.runId, o.candidateId, findings);
        if (o.instructions) this.#setMeta(INSTRUCTED_KEY(a.projectId, o.candidateId), redact(o.instructions));
      },
      afterCommit: limitHit || stalled ? () => {
        this.approvals.createRequest({
          projectId: a.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "extend_correction_limit",
          summary: `${held} ` + (stalled ? `no progress: ${standing}. Allow one more correction cycle? Architect assessment found ${why}. Your options: allow one more correction cycle, or reject the assignment.` : o.ownerDecision
            ? `The Architect says this needs you: ${o.ownerDecision} The correction limit (${a.maxCorrectionCycles}) is reached: allow one more correction cycle? Found ${why}`
            : `Correction limit (${a.maxCorrectionCycles}) reached. Allow one more correction cycle? Architect assessment found ${why}`), evidence: [{ kind: "log", ref: `run:${p.runId}` }],
        });
      } : undefined,
    };
  }

  /** The failed assessment a blocked assignment stands on, if it stands on one and a correction cycle is left. */
  #blockedOnAssessment(a: Assignment): { runId: string; output: VerificationResult } | null {
    if (a.state !== "BLOCKED" || a.retryState !== "ARCHITECT_ASSESSMENT" || a.correctionCycle >= bounded(a.maxCorrectionCycles)) return null;
    const run = getRow<{ id: string; status: string; output_json: string | null }>(this.#db, "SELECT id, status, output_json FROM agent_runs WHERE project_id=? AND assignment_id=? AND step='ARCHITECT_ASSESSMENT' ORDER BY rowid DESC LIMIT 1", a.projectId, a.id);
    if (run?.status !== "completed" || run.output_json === null) return null;
    const output = JSON.parse(run.output_json) as VerificationResult;
    return output.overall === "fail" && output.candidateId === a.currentCandidateId && this.#assessmentFindings(output, [], ownerMaySend).length > 0 ? { runId: run.id, output } : null;
  }

  correctable(projectId: string, assignmentId: string): boolean {
    return this.haltInfo() === null && this.#blockedOnAssessment(this.#require(projectId, assignmentId)) !== null;
  }

  /** The owner sends the findings of a blocked assessment to the Implementer, instead of running the same assessment again. */
  correctFromAssessment(credential: unknown, projectId: string, assignmentId: string): Assignment {
    return this.approvals.ownerChoice(credential, { phase: "assessment findings sent to correction", projectId, assignmentId, claimed: {}, stepUp: null }, (owner) => {
      if (this.haltInfo()) throw new NexusError("HALTED", "execution is halted");
      const a = this.#require(projectId, assignmentId);
      const held = this.#blockedOnAssessment(a);
      const snapshot = this.registry.getSnapshot(projectId, a.snapshotId);
      if (!held || !snapshot) throw new NexusError("NOTHING_TO_CORRECT", "there is no failed assessment here that a correction can answer");
      const open = this.approvals.openRequest(projectId, assignmentId);
      if (open) this.approvals.supersede(open.id);
      this.#recordFindings(a, held.runId, held.output.candidateId, this.#assessmentFindings(held.output, snapshot.requirements.map((q) => q.id), ownerMaySend));
      applyTransition(this.#db, this.#now, { projectId, assignmentId, event: "ASSESSMENT_SENT_TO_CORRECTION", actor: { kind: "owner", id: owner.id, assurance: owner.assurance as "synthetic" }, reason: `run ${held.runId}` });
      return this.#require(projectId, assignmentId);
    });
  }

  /** Whether nothing that is to be corrected asks for a file to change: the delivery instructions alone, or a permission that came. */
  #needsNoChange(a: Assignment): boolean {
    const open = allRows<{ finding_id: string; step: string }>(this.#db, "SELECT f.finding_id, r.step FROM findings f JOIN agent_runs r ON r.id=f.run_id WHERE f.project_id=? AND f.assignment_id=? AND f.candidate_id=? AND f.severity='blocking'", a.projectId, a.id, a.currentCandidateId ?? "");
    return open.length > 0 && open.every((f) => (f.step === "ARCHITECT_ASSESSMENT" && f.finding_id === DELIVERY_FINDING) || (f.step !== "INDEPENDENT_REVIEW" && f.finding_id.startsWith(DELEGATED)));
  }

  /** What the run that made the current candidate left waiting, each command once. */
  #waiting(a: Assignment): PermissionRecord[] {
    const made = getRow<{ run_id: string }>(this.#db, "SELECT run_id FROM candidates WHERE project_id=? AND id=?", a.projectId, a.currentCandidateId ?? "");
    return [...new Map(permissions(this.#db, a.projectId, a.id).filter((r) => r.disposition === "WAITING" && r.runId === made?.run_id).map((r) => [r.digest, r])).values()];
  }

  /** What a decision on the current candidate left for the owner, not yet put to them. */
  #pending(a: Assignment): PermissionRecord[] {
    return permissions(this.#db, a.projectId, a.id).filter((r) => r.disposition === "ESCALATED" && r.escalation === undefined && r.candidate === a.currentCandidateId);
  }

  /**
   * Whether the Architect may still allow this request, judged now: the envelope it was asked under still holds, for the provider as
   * it is, and the command, its script and its folder are what they were.
   */
  #eligible(a: Assignment, r: PermissionRecord): boolean {
    const context = this.delegationContext?.(a.projectId);
    if (!context || r.masked || r.scope !== "architect" || digestOf(r.command) !== r.digest) return false;
    if (currentDelegation(this.#db, a.projectId, a.id, context.configuration)?.id !== r.envelope) return false;
    const now = decide(this.#db, { projectId: a.projectId, assignmentId: a.id, ...context, tool: r.tool, input: { command: r.command } });
    return now.kind === "judge" && now.scriptDigest === r.scriptDigest;
  }

  /** Whether the Architect may be asked what to do instead: a command of this envelope that can be shown to it whole. */
  #advisable(a: Assignment, r: PermissionRecord): boolean {
    const context = this.delegationContext?.(a.projectId);
    return context !== null && context !== undefined && r.tool === "Bash" && !r.masked && digestOf(r.command) === r.digest && currentDelegation(this.#db, a.projectId, a.id, context.configuration)?.id === r.envelope;
  }

  /** How many of this cycle's latest decisions, in a row, allowed nothing: asking again is then getting nowhere. */
  #emptyConsultations(a: Assignment): number {
    const rows = allRows<{ output_json: string | null }>(this.#db, "SELECT output_json FROM agent_runs WHERE project_id=? AND assignment_id=? AND step='DELEGATION_DECISION' AND status='completed' AND cycle=? ORDER BY rowid DESC", a.projectId, a.id, a.correctionCycle);
    let n = 0;
    for (const r of rows) {
      const o = r.output_json ? (JSON.parse(r.output_json) as { decisions?: Array<{ decision?: string }> }) : {};
      if (o.decisions?.some((d) => d.decision === "allow")) break;
      n += 1;
    }
    return n;
  }

  #delegatedFindings(allowed: PermissionRecord[], requirementIds: string[]) {
    return allowed.map((r) => ({
      id: `${DELEGATED}${short(r.digest)}`, requirementIds, evidence: [] as Evidence[],
      description: `The command \`${r.command}\` was not run because it waited for a decision. It is now allowed, exactly as written: run it, finish what waited for it, and answer this finding.`,
    }));
  }

  /**
   * What only the owner may allow is put to them, each command with why. Approving the request goes on without them, and what was
   * gone on without is refused from then on: it is not judged or offered again.
   */
  #escalate(a: Assignment, runId: string, records: PermissionRecord[]): void {
    const listed = [...new Map(records.map((r) => [r.digest, r])).values()].map((r) => `${r.command} (${r.scope === "provider" ? "refused by the provider's program, which NEXUS cannot override" : r.why || "not delegated"})`).join("; ");
    const request = this.approvals.createRequest({
      projectId: a.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "retry_step",
      summary: `Permission needed: ${listed}. Approve to go on to the review without it, or allow it.`, evidence: [{ kind: "log", ref: `run:${runId}` }],
    });
    for (const r of records) recordPermission(this.#db, a.projectId, a.id, { ...r, disposition: "ESCALATED", escalation: request.id });
    // What the Architect refused under this envelope is offered with it: the owner may see it otherwise.
    const envelope = currentDelegation(this.#db, a.projectId, a.id)?.id;
    if (envelope === undefined) return;
    for (const r of permissions(this.#db, a.projectId, a.id)) if (r.disposition === "ARCHITECT_REFUSED" && r.escalation === undefined && r.envelope === envelope) recordPermission(this.#db, a.projectId, a.id, { ...r, escalation: request.id });
    addToDelegation(this.#db, a.projectId, a.id, { declined: records.map((r) => r.digest) });
  }

  /** The commands the owner can allow here: those of the question now open that NEXUS can show whole. */
  escalatedCommands(projectId: string, assignmentId: string): PermissionRecord[] {
    this.#require(projectId, assignmentId);
    return offeredToOwner(this.#db, projectId, assignmentId);
  }

  /** The owner allows the commands they picked from what was put to them, and the Implementer continues with them. */
  allowEscalated(credential: unknown, projectId: string, assignmentId: string, digests: unknown): Assignment {
    return this.approvals.ownerChoice(credential, { phase: "escalated permissions allowed", projectId, assignmentId, claimed: { digests }, stepUp: "delegation.grant" }, (owner) => {
      if (this.haltInfo()) throw new NexusError("HALTED", "execution is halted");
      const offered = this.escalatedCommands(projectId, assignmentId);
      const a = this.#require(projectId, assignmentId);
      const snapshot = this.registry.getSnapshot(projectId, a.snapshotId);
      const run = getRow<{ id: string }>(this.#db, "SELECT id FROM agent_runs WHERE project_id=? AND assignment_id=? ORDER BY rowid DESC LIMIT 1", projectId, assignmentId);
      const context = this.delegationContext?.(projectId);
      if (offered.length === 0 || !snapshot || !run || !a.currentCandidateId || !context || !currentDelegation(this.#db, projectId, assignmentId, context.configuration)) {
        throw new NexusError("NOTHING_TO_ALLOW", "nothing here can be allowed: the delegation no longer holds, or the command could not be shown whole");
      }
      const picked = new Set(Array.isArray(digests) ? digests : []);
      const allowed = offered.filter((r) => picked.has(r.digest));
      if (allowed.length === 0 || allowed.length !== picked.size) throw new NexusError("INVALID_INPUT", "choose which of the offered commands to allow");
      const ws = workspaceOfAssignment(this.#db, a);
      const moved = allowed.find((r) => { const c = classify(r.command, ws); return (c.form !== null ? c.script?.digest ?? null : null) !== r.scriptDigest; });
      if (moved) throw new NexusError("NOTHING_TO_ALLOW", `the script of \`${moved.command}\` has changed since it was asked: allow nothing on the old text`);
      const open = this.approvals.openRequest(projectId, assignmentId);
      if (open) this.approvals.supersede(open.id);
      addToDelegation(this.#db, projectId, assignmentId, { grants: allowed.map((r) => ({ digest: r.digest, by: "owner" as const, scriptDigest: r.scriptDigest, at: this.#now() })) });
      for (const r of allowed) recordPermission(this.#db, projectId, assignmentId, { ...r, disposition: "ALLOWED", why: "allowed by you" });
      this.#recordFindings(a, run.id, a.currentCandidateId, this.#delegatedFindings(allowed, snapshot.requirements.map((q) => q.id)));
      applyTransition(this.#db, this.#now, { projectId, assignmentId, event: "DECISIONS_OWNER_GRANTED", actor: { kind: "owner", id: owner.id, assurance: owner.assurance as "synthetic" } });
      return this.#require(projectId, assignmentId);
    });
  }

  /** Validates and semantically checks one step's output. Nothing is written until commit() is called. */
  #accept(a: Assignment, project: Project, p: RunIdentity, output: unknown): Accepted {
    const snapshot = this.registry.getSnapshot(a.projectId, a.snapshotId);
    if (!snapshot) return rejected("INTERNAL", "", "the assignment's requirement snapshot is missing");
    const reqIds = new Set(snapshot.requirements.map((q) => q.id));
    const parse = <N extends SchemaName>(name: N): { doc: DocumentTypes[N] } | { fail: Accepted } => {
      const v = validate(name, output);
      if (v.ok) return { doc: v.value };
      const self = v.errors.some((e: SchemaError) => e.code === "SELF_APPROVAL_ATTEMPT");
      return { fail: { ok: false, code: self ? "SELF_APPROVAL_ATTEMPT" : "SCHEMA", errors: v.errors, security: self ? "SELF_APPROVAL_ATTEMPT" : undefined } };
    };
    const unknownReq = (ids: string[], path: string): Accepted | null => {
      const miss = ids.find((i) => !reqIds.has(i));
      return miss ? rejected("UNKNOWN_REQUIREMENT", path, `requirement ${miss} is not in the frozen snapshot`) : null;
    };
    const inside = (path: string) => isInsideBoundary(project.workspaceRoot, path);
    const evidenceOutside = (list: Array<{ evidence: Evidence[] }>) => list.flatMap((x) => x.evidence).find((e) => e.kind === "file" && !(evidenceFiles(e.ref)?.every(inside) ?? false));
    const binding = (doc: { assignmentId: string; sessionId?: string }): Accepted | null => {
      if (doc.assignmentId !== a.id) return rejected("BINDING", "assignmentId", "output is for a different assignment");
      if (doc.sessionId !== undefined && doc.sessionId !== p.sessionId) return rejected("BINDING", "sessionId", "output is not from this session");
      return null;
    };

    switch (p.step) {
      case "ARCHITECTURE_ASSESSMENT": {
        const parsed = parse("implementationAssignment");
        if ("fail" in parsed) return parsed.fail;
        const o = parsed.doc;
        const bad = binding(o);
        if (bad) return bad;
        const s = o.requirementsSnapshot;
        if (o.projectId !== a.projectId) return rejected("BINDING", "projectId", "plan is for a different project");
        if (s.id !== snapshot.id || s.version !== snapshot.version || s.digest !== snapshot.digest) return rejected("BINDING", "requirementsSnapshot", "plan is bound to a different requirements snapshot");
        if (o.workspace.root !== project.workspaceRoot) return rejected("BOUNDARY_VIOLATION", "workspace.root", "plan may not change the authorised workspace root", "BOUNDARY_VIOLATION");
        const outside = o.workspace.allowedPaths.find((x) => !inside(x));
        if (outside) return rejected("BOUNDARY_VIOLATION", "workspace.allowedPaths", `path ${outside} is outside the authorised workspace`, "BOUNDARY_VIOLATION");
        const covered = new Set<string>();
        for (const t of o.tasks) {
          const u = unknownReq(t.requirementIds, `tasks.${t.id}`);
          if (u) return u;
          t.requirementIds.forEach((i) => covered.add(i));
        }
        const gap = snapshot.requirements.find((q) => !covered.has(q.id));
        if (gap) return rejected("UNCOVERED_REQUIREMENT", "tasks", `requirement ${gap.id} is not covered by any task`);
        return {
          ok: true, event: "ARCHITECTURE_COMPLETED",
          commit: () => { patchAssignment(this.#db, this.#now, a.projectId, a.id, { plan: o }); },
          afterCommit: () => {
            this.approvals.createRequest({
              projectId: a.projectId, assignmentId: a.id, kind: "REQUIREMENTS", requestedDecision: "approve_requirements",
              summary: `Approve requirements snapshot v${snapshot.version} and the architect's plan?`, evidence: [{ kind: "note", ref: `plan:${digestOf(o)}` }],
            });
          },
        };
      }
      case "IMPLEMENTATION": case "CORRECTION": {
        const parsed = parse("implementationReport");
        if ("fail" in parsed) return parsed.fail;
        const o = parsed.doc;
        const bad = binding(o);
        if (bad) return bad;
        const plan = a.plan;
        if (!plan) return rejected("INTERNAL", "", "no approved plan on record");
        for (const c of o.changes) {
          const ok = isWithinAllowed(project.workspaceRoot, plan.workspace.allowedPaths, c.path);
          if (!ok) return rejected("BOUNDARY_VIOLATION", "changes", `change to ${c.path} is outside the authorised paths`, "BOUNDARY_VIOLATION");
        }
        const ev = evidenceOutside(o.requirementCoverage);
        if (ev) return rejected("BOUNDARY_VIOLATION", "requirementCoverage", `evidence file ${ev.ref} is outside the workspace`, "BOUNDARY_VIOLATION");
        if (!o.delivery && this.deliveryRequired(a.projectId, a.id)) return rejected("MISSING_DELIVERY", "delivery", "the report does not say how the work is installed, started and used");
        const entry = o.delivery?.entry;
        if (entry !== undefined && !inside(entry)) return rejected("BOUNDARY_VIOLATION", "delivery.entry", `the entry file ${entry} is outside the workspace`, "BOUNDARY_VIOLATION");
        const ids = o.requirementCoverage.map((c) => c.requirementId);
        const u = unknownReq(ids, "requirementCoverage");
        if (u) return u;
        const miss = snapshot.requirements.find((q) => !ids.includes(q.id));
        if (miss) return rejected("INCOMPLETE_COVERAGE", "requirementCoverage", `requirement ${miss.id} is not addressed`);
        // An empty list answers nothing (Q8: the schema NEXUS gave offered the field, and a live report carried it empty). Entries are refused.
        if (p.step === "IMPLEMENTATION" && (o.findingResponses?.length ?? 0) > 0) return rejected("UNEXPECTED_FIELD", "findingResponses", "finding responses belong to corrections only");
        if (p.step === "CORRECTION") {
          const blocking = this.#toCorrect(a, a.currentCandidateId ?? "").map((r) => r.finding_id).sort();
          const answered = (o.findingResponses ?? []).map((r) => r.findingId).sort();
          if (JSON.stringify(answered) !== JSON.stringify(blocking)) return rejected("FINDINGS_UNANSWERED", "findingResponses", `a response is required for exactly the blocking findings: ${blocking.join(", ")}`);
        }
        // Instructions are part of the report, so correcting them alone changes no file. Any other correction does.
        if (o.changes.length === 0 && !this.#needsNoChange(a)) return rejected("NO_CHANGES", "changes", "the report names no changed file");
        // Requests of this run that wait, and what an earlier decision left for the owner. The Architect is called only where it has something it may allow.
        const delegated = currentDelegation(this.#db, a.projectId, a.id) !== null;
        const waiting = delegated ? permissions(this.#db, a.projectId, a.id).filter((r) => r.disposition === "WAITING" && r.runId === p.runId) : [];
        const pending = delegated ? this.#pending(a) : [];
        const spent = waiting.length > 0 && this.#emptyConsultations(a) >= EMPTY_CONSULTATIONS;
        // A refusal is the Architect's to look at too: there may be a way on within what was delegated, and the owner is not the one to say so.
        const ask = !spent && waiting.some((r) => this.#eligible(a, r) || this.#advisable(a, r));
        // What the provider refused is nothing the owner could allow: where the Architect is not asked, it just stays refused.
        const owners = waiting.filter((r) => r.scope !== "provider");
        const escalate = !ask && owners.length + pending.length > 0;
        return {
          ok: true, event: escalate ? "DECISIONS_ESCALATED" : ask ? "DECISIONS_REQUESTED" : p.step === "IMPLEMENTATION" ? "IMPLEMENTATION_COMPLETED" : "CORRECTION_COMPLETED",
          blockReason: escalate ? (spent ? "permissions still wait after decisions that allowed nothing" : "a permission needs your decision") : undefined,
          afterCommit: escalate ? () => this.#escalate(a, p.runId, [...pending, ...owners.map((r) => (spent ? { ...r, why: "the last decisions allowed nothing" } : r))]) : undefined,
          commit: () => {
            const ordinal = (getRow<{ c: number }>(this.#db, "SELECT count(*) c FROM candidates WHERE project_id=? AND assignment_id=?", a.projectId, a.id)?.c ?? 0) + 1;
            const cid = `${a.id}:c${ordinal}`;
            this.#db.prepare("INSERT INTO candidates(id,project_id,assignment_id,ordinal,run_id,report_json,digest,created_at) VALUES(?,?,?,?,?,?,?,?)")
              .run(cid, a.projectId, a.id, ordinal, p.runId, JSON.stringify(o), digestOf(o), this.#now());
            patchAssignment(this.#db, this.#now, a.projectId, a.id, { currentCandidateId: cid });
            if (!ask) for (const r of waiting.filter((x) => x.scope === "provider")) recordPermission(this.#db, a.projectId, a.id, { ...r, disposition: "REFUSED" });
            if (ask) for (const r of pending) recordPermission(this.#db, a.projectId, a.id, { ...r, candidate: cid });
          },
        };
      }
      case "INDEPENDENT_REVIEW": {
        const parsed = parse("reviewFindings");
        if ("fail" in parsed) return parsed.fail;
        const o = parsed.doc;
        const bad = binding(o);
        if (bad) return bad;
        if (o.candidateId !== a.currentCandidateId) return rejected("BINDING", "candidateId", "review is not of the current candidate");
        const sess = getRow<{ agent_id: string }>(this.#db, "SELECT agent_id FROM agent_sessions WHERE id=?", p.sessionId);
        if (!sess || sess.agent_id === a.agents.implementer) return rejected("INDEPENDENCE", "sessionId", "a review must come from an agent other than the implementer");
        for (const f of o.findings) {
          const u = unknownReq(f.requirementIds, `findings.${f.id}`);
          if (u) return u;
        }
        const ev = evidenceOutside(o.findings);
        if (ev) return rejected("BOUNDARY_VIOLATION", "findings", `evidence file ${ev.ref} is outside the workspace`, "BOUNDARY_VIOLATION");
        // A new review says of every requirement how it stands. Records made before this was asked for are read as they are.
        const problem = reviewChecks(o, reqIds);
        if (problem) return rejected("CONSISTENCY", "checks", problem);
        const off = evidenceOutside(o.checks!);
        if (off) return rejected("BOUNDARY_VIOLATION", "checks", `evidence file ${off.ref} is outside the workspace`, "BOUNDARY_VIOLATION");
        return {
          ok: true, event: o.verdict === "pass" ? "REVIEW_PASSED" : "REVIEW_FAILED",
          commit: () => {
            for (const f of o.findings) {
              this.#db.prepare("INSERT INTO findings(project_id,assignment_id,candidate_id,run_id,finding_id,severity,requirement_ids_json,description,evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
                .run(a.projectId, a.id, o.candidateId, p.runId, f.id, f.severity, JSON.stringify(f.requirementIds), f.description, JSON.stringify(f.evidence), this.#now());
            }
          },
        };
      }
      case "VERIFICATION_BRIEFING": {
        const parsed = parse("reviewBrief");
        if ("fail" in parsed) return parsed.fail;
        const o = parsed.doc;
        const bad = binding(o);
        if (bad) return bad;
        if (o.candidateId !== a.currentCandidateId) return rejected("BINDING", "candidateId", "the instructions are not about the current candidate");
        return { ok: true, event: "REVIEW_BRIEFED", commit: () => this.#setMeta(BRIEF_KEY(a.projectId, o.candidateId), redact(o.instructions)) };
      }
      case "CONTINUATION_DECISION": {
        const parsed = parse("continuationResult");
        if ("fail" in parsed) return parsed.fail;
        const o = parsed.doc;
        const bad = binding(o);
        if (bad) return bad;
        const held = this.#getMeta<Continuation>(CONTINUATION_KEY(a.projectId, a.id));
        if (!held) return rejected("INTERNAL", "", "there is no unfinished step");
        // The step is taken up again either way; asking the owner holds it there.
        return {
          ok: true, event: held.step === "CORRECTION" ? "CORRECTION_CONTINUED" : "IMPLEMENTATION_CONTINUED",
          commit: () => this.#setMeta(CONTINUATION_KEY(a.projectId, a.id), { ...held, ...(o.guidance ? { guidance: redact(o.guidance) } : {}), ...(o.next === "owner" ? { stalls: 0, since: 0 } : {}) } satisfies Continuation),
          afterCommit: o.next === "owner" ? () => { this.#askOwner(this.#require(a.projectId, a.id), p, `The Architect says the unfinished step needs you: ${redact(o.reason)}`); } : undefined,
        };
      }
      case "DELEGATION_DECISION": {
        const parsed = parse("decisionResult");
        if ("fail" in parsed) return parsed.fail;
        const o = parsed.doc;
        const bad = binding(o);
        if (bad) return bad;
        if (o.candidateId !== a.currentCandidateId) return rejected("BINDING", "candidateId", "the decision is not about the current candidate");
        const waiting = this.#waiting(a);
        const asked = waiting.map((r) => `REQ-${short(r.digest)}`).sort();
        if (JSON.stringify(o.decisions.map((x) => x.requestId).sort()) !== JSON.stringify(asked)) return rejected("BINDING", "decisions", "a decision is required for exactly the requests that wait");
        // NEXUS has the last word, on the envelope and the command as they are now, not as they were when asked.
        const ruled = waiting.map((r) => {
          const said = o.decisions.find((x) => x.requestId === `REQ-${short(r.digest)}`)!;
          const beyond = said.decision === "allow" && !this.#eligible(a, r);
          // The provider's own refusal is not the Architect's to lift, nor the owner's here.
          const lifted = said.decision === "allow" && r.scope === "provider";
          const disposition = !lifted && (beyond || said.decision === "escalate") ? "ESCALATED" as const : said.decision === "allow" && !lifted ? "ARCHITECT_ALLOWED" as const : "ARCHITECT_REFUSED" as const;
          return { ...r, disposition, why: `${beyond ? "beyond what the Architect may allow now: " : ""}${said.reason}`, instead: disposition === "ARCHITECT_REFUSED" ? said.instruction : undefined };
        });
        const allowed = ruled.filter((r) => r.disposition === "ARCHITECT_ALLOWED");
        // A refusal that comes with another way goes back to the Implementer like an allowance does: the owner carries nothing between them.
        const instructed = ruled.filter((r) => r.instead !== undefined);
        const goesOn = allowed.length > 0 || instructed.length > 0;
        // What can be carried out is carried out first; what is left for the owner is put to them after that run.
        const owners = !goesOn && (this.#pending(a).length > 0 || ruled.some((r) => r.disposition === "ESCALATED"));
        return {
          ok: true, event: goesOn ? "DECISIONS_GRANTED" : owners ? "DECISIONS_ESCALATED" : "DECISIONS_CLOSED",
          blockReason: owners ? "a permission needs your decision" : undefined,
          commit: () => {
            // One decision answers every time the command was asked in that run.
            const made = waiting[0]?.runId;
            for (const each of permissions(this.#db, a.projectId, a.id)) {
              const r = each.disposition === "WAITING" && each.runId === made ? ruled.find((x) => x.digest === each.digest) : undefined;
              if (r) recordPermission(this.#db, a.projectId, a.id, { ...each, disposition: r.disposition, why: r.why, candidate: o.candidateId });
            }
            if (currentDelegation(this.#db, a.projectId, a.id)) addToDelegation(this.#db, a.projectId, a.id, {
              grants: allowed.map((r) => ({ digest: r.digest, by: "architect" as const, scriptDigest: r.scriptDigest, at: this.#now() })),
              declined: ruled.filter((r) => r.disposition === "ARCHITECT_REFUSED").map((r) => r.digest),
            });
            this.#recordFindings(a, p.runId, o.candidateId, [...this.#delegatedFindings(allowed, [...reqIds]), ...instructed.map((r) => ({
              id: `${DELEGATED}${short(r.digest)}`, requirementIds: [...reqIds], evidence: [] as Evidence[],
              description: `The command \`${r.command}\` is refused and was not run. Do not run it. The Architect's instruction instead: ${r.instead} The instruction gives no permission: every step is checked like every other request. Say in your answer to this finding what you did and what could not be done.`,
            }))]);
          },
          afterCommit: owners ? () => this.#escalate(a, p.runId, this.#pending(a)) : undefined,
        };
      }
      case "ARCHITECT_ASSESSMENT": {
        const parsed = parse("verificationResult");
        if ("fail" in parsed) return parsed.fail;
        const o = parsed.doc;
        const bad = binding(o);
        if (bad) return bad;
        if (o.candidateId !== a.currentCandidateId) return rejected("BINDING", "candidateId", "assessment is not of the current candidate");
        const ids = o.results.map((r) => r.requirementId).sort();
        const want = snapshot.requirements.map((q) => q.id).sort();
        if (JSON.stringify(ids) !== JSON.stringify(want)) return rejected("INCOMPLETE_COVERAGE", "results", "assessment must address exactly the frozen requirements");
        const ev = evidenceOutside(o.delivery ? [...o.results, o.delivery] : o.results);
        if (ev) return rejected("BOUNDARY_VIOLATION", "results", `evidence file ${ev.ref} is outside the workspace`, "BOUNDARY_VIOLATION");
        if (!o.delivery && this.deliveryRequired(a.projectId, a.id)) return rejected("MISSING_DELIVERY", "delivery", "the assessment does not say whether the delivery instructions are right");
        if (o.overall === "fail") {
          const unmet = o.results.filter(isDefect).map((r) => r.requirementId).join(", ");
          const why = [unmet ? `unmet requirements: ${unmet}` : "", isDefect(o.delivery) ? "the delivery instructions are not right" : ""].filter(Boolean).join("; ");
          // Only what was found wrong is corrected. What could not be looked at is not the Implementer's to repair, and uses no cycle.
          if (why !== "" && (!o.ownerDecision || a.correctionCycle >= bounded(a.maxCorrectionCycles))) {
            // Either way of differing from the Reviewer is the Architect's right, and is given its reasons. What the Reviewer noted without holding
            // it against the work is not made a correction without them.
            const review = this.#reviewOf(a, o.candidateId);
            const failed = new Set(o.results.filter(isDefect).map((r) => r.requirementId));
            const promoted = review?.verdict === "pass" && (review.findings ?? []).some((f) => f.severity === "non_blocking" && f.requirementIds.some((id) => failed.has(id)));
            if (promoted && !o.reviewDisagreement?.trim()) return rejected("MISSING", "reviewDisagreement", "the Reviewer passed this candidate and noted these requirements' findings as non-blocking: say what of each requirement is left unmet and why that stops its acceptance");
            return this.#assessmentCorrected(a, p, o, [...reqIds], why);
          }
          // Not verified: what could not be looked at, and what was called unmet without being classed as the work's fault.
          const open = o.results.filter((r) => r.result !== "met" && !isDefect(r));
          const unseen = open.map((r) => r.requirementId).join(", ");
          const unsure = o.delivery && o.delivery.result !== "met" && !isDefect(o.delivery) ? o.delivery : undefined;
          const said = [...open, ...(unsure ? [unsure] : [])].filter((r) => r.result === "unmet").flatMap((r) => r.evidence.map((x) => x.ref)).join("; ");
          const asked = o.ownerDecision ? `${why ? `architect assessment found ${why}. ` : ""}The Architect says this needs you: ${o.ownerDecision} Your options: ${why ? "send its findings to the Implementer once more, " : ""}run the assessment again, or reject the assignment.`
            : `the Architect could not verify${unseen ? ` ${unseen}` : unsure ? " the delivery instructions" : " the work"}: ${o.accessProblem ?? (said || "it did not say why")} This is not a fault found in the work, and no correction cycle was used. Put it right first, then run the assessment again.`;
          // Running it again is offered only while the assignment has a run left for it: an offer that could only end it is not made.
          const max = bounded(effectivePolicy(this.#db, this.registry.requireProject(a.projectId)).maxAgentRuns);
          const left = max - a.runCount;
          const runs = !Number.isFinite(max) ? "no run limit applies" : `${left} of the assignment's ${max} runs are left`;
          return {
            ok: true, event: "ASSESSMENT_FAILED", blockReason: (left > 0 ? asked : `The assignment has used all its ${max} runs, so it cannot be assessed again. ${asked}`),
            commit: () => this.#setMeta(UNVERIFIED_KEY(p.runId), true),
            afterCommit: left > 0 ? () => this.#retryRequest(a, p, `Retry ARCHITECT_ASSESSMENT? ${runs}. ${asked}`) : undefined,
          };
        }
        // The Architect may disagree with the Reviewer, and says why: the owner decides with both in front of them.
        if (this.#reviewOf(a, o.candidateId)?.verdict === "fail" && !o.reviewDisagreement?.trim()) return rejected("MISSING", "reviewDisagreement", "the Reviewer failed this candidate and you pass it: say why its findings do not stand against the requirements");
        return {
          ok: true, event: "ASSESSMENT_PASSED", commit: () => {},
          afterCommit: () => {
            const c = getRow<{ id: string; digest: string }>(this.#db, "SELECT id, digest FROM candidates WHERE project_id=? AND id=?", a.projectId, a.currentCandidateId ?? "");
            if (!c) throw new NexusError("INTERNAL", "assessed candidate is missing");
            this.approvals.createRequest({
              projectId: a.projectId, assignmentId: a.id, kind: "ACCEPTANCE", requestedDecision: "accept_candidate", candidate: c,
              summary: this.#acceptanceSummary(a, c.id, o),
              evidence: [{ kind: "note", ref: `verification:${p.runId}` }],
            });
          },
        };
      }
    }
  }
}
