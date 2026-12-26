/**
 * The JSON contract between the operational UI server and the browser script. Types only, and self-contained:
 * the browser script (ui/public/*.js) imports these through JSDoc typedefs, so both sides are checked against one definition.
 * Every string here may originate from an agent and is untrusted: the browser must render it as text only.
 */
export type Role = "architect" | "implementer" | "reviewer";

export interface GateView { ok: boolean; reasons: string[] }
export interface HaltView { reason: string; by: string; at: string }
import type { Fix } from "../fix.ts";
import type { DeliveryInstructions } from "../documents.ts";

/** What is handed over with finished work (ui/delivery.ts). Everything but `folder`, `files[].there` and `application` is what agents recorded. */
export interface DeliveryView {
  /** The owner has accepted it; false while the owner is being asked. */
  final: boolean; acceptedAt: string | null;
  folder: string; folderThere: boolean;
  instructions: DeliveryInstructions | null;
  /** Who stands behind the instructions, or why there are none. */
  note: string;
  /** `changedBy`: the latest other assignment that recorded a change to the file after this work was checked. */
  files: Array<{ path: string; description: string; there: boolean; changedBy: string | null }>;
  /** When the work the instructions and verification speak of was checked; the folder may have moved on since. */
  asOf: string | null;
  /** Other assignments of the project that recorded changes after that. */
  changedSince: string[];
  /** A recorded address that is no usable address of this computer: said, never offered. */
  unusableAddress: string | null;
  verification: Array<{ requirementId: string; text: string; result: string }>;
  review: string | null;
  limitations: string[];
  /** The .html entry file that can be opened now; null otherwise. */
  application: string | null;
}

/** One reason an assignment is not going on, and what the owner can do about it. */
export interface StopView { what: string; next: string; at: string | null }
/** Finished work of a run that was cut off. `cannot` says why it cannot be taken now; null when it can. */
export interface FinishedWorkView { runId: string; role: Role; step: string; at: string; turns: number | null; usable: boolean; cannot: string | null; refused?: string;
  /** Why the step cannot be allowed to run again from where the assignment stands; null when it can. */
  cannotRunAgain?: string | null }
export interface StepTimeView { ms: number; text: string; setBy: "role" | "project" | "installation"; requestedMs: number }
export interface TimeLimitsView {
  maxMs: number; maxText: string; projectMs: number;
  /** What the owner set, in milliseconds; a name that is absent is not set. */
  set: Partial<Record<"project" | Role, number>>;
  roles: Record<Role, StepTimeView>;
}
export interface RoleConfigView {
  providerId: string; providerName: string; connectionId: string; connectionName: string; modelId: string; modelName: string;
  effort: string | null; effortLabel: string | null; billing: string; note: string | null;
  /** Why the configuration cannot be used, or null. */
  problem: string | null;
  /** For a model that could cost something: that it does, and whose decision chose it. */
  cost?: string | null;
  /** The role runs through a provider connection that starts a vendor's own program: a model is called for it. */
  live?: boolean;
  /** Operational use with providers: no connection is chosen for the role, and nothing runs for it until one is. */
  unconfigured?: boolean;
}
/** What a particular run started with. */
export interface RunConfigView { providerName: string; connectionName: string; modelName: string; effortLabel: string | null }
export interface AgentView {
  role: Role; agentId: string; kind: string;
  /** The configured model, or the role's name where no project is in view. Display only. */
  displayName: string;
  /** displayName / adapter kind, e.g. "Claude Sonnet / simulated". The kind is the real registered adapter kind. */
  label: string;
  config: RoleConfigView | null;
}
export interface RequirementView { id: string; text: string }
export interface AssignmentRequirements {
  title: string; state: string;
  /** Accepted, rejected or failed: nothing of it can change. */
  final: boolean;
  /** Why the requirements cannot be changed now; null when they can. */
  refusal: string | null;
  requirements: string;
  projectRequirements: RequirementView[];
  revisions: Array<{ number: number; snapshotId: string; frozenAt: string; current: boolean; requirements: string }>;
  work: { runs: number; candidates: number };
}
export interface SnapshotView { id: string; version: number; digest: string; frozenAt: string; requirements: RequirementView[] }
export interface EvidenceView { kind: string; ref: string }

export interface AssignmentSummary {
  id: string; title: string; state: string; blockReason: string | null; runCount: number; updatedAt: string;
  pendingDecision: string | null; pendingStatus: string | null;
  running: boolean;
  correctionCycle: number; maxCorrectionCycles: number | null;
  /** The role whose run is in flight, or null. */
  activeRole: Role | null;
  /** Time agents spent on this assignment's recorded runs, including a run in flight, in milliseconds. */
  executedMs: number;
  /** Runs whose duration is not known (interrupted), and therefore not in executedMs. */
  unmeasuredRuns: number;
  lastActivityAt: string;
  /** Why a requested run has not started yet, or null. */
  waiting: string | null;
}
export type ProjectStatus = "running" | "waiting" | "reviewing" | "paused" | "halted" | "completed" | "idle";
export interface ProjectSettingsView { agentSlots: number; maxRuns: number | null; budgetUnits: number; budgetUsd?: number }
/** NEXUS-10. A decision is what was to be sent to a program; no program reports a reasoning setting back. */
export interface EffortChoiceView {
  runId: string; assignmentId: string; role: Role; step: string; modelId: string; at: string;
  mode: "auto" | "fixed" | "local-exempt"; status: "chosen" | "unsupported" | "exempt" | "refused";
  wanted: string | null; applied: string | null; awaitingApproval: string | null; rationale: string[];
  via: "simulated" | "program";
  /** What the program reported for the run; null where nothing is known. */
  usage: { inputTokens: number; outputTokens: number; costUsdEstimate: number | null; cachedInputTokens?: number; cachedPartial?: boolean } | null;
}
export interface EffortView {
  settings: { economy: boolean; ceiling: string | null; roleCeilings: Partial<Record<Role, string>>; approvalAbove: string };
  grants: Array<{ assignmentId: string; level: string }>;
  /** The latest, newest first. */
  history: EffortChoiceView[];
}
export interface ProjectSummary {
  id: string; name: string; workspaceRoot: string; assignments: AssignmentSummary[];
  /** The folder of requirement and blueprint documents the owner chose for the project, and why it cannot be read now, if it cannot. */
  blueprint?: {
    path: string; problem: string | null;
    /** What of the folder would be handed to the Architect and the Reviewer now, in numbers; null when it cannot be read. Never "complete" when anything is left out. */
    delivery?: { included: number; omitted: number; complete: boolean; enumerationComplete: boolean; statement: string } | null;
  } | null;
  status: ProjectStatus; running: number; pending: number; archived: boolean;
  halt: HaltView | null; paused: { at: string; scope: "project" | "global" } | null;
  team: Record<Role, RoleConfigView>; presetName: string | null; settings: ProjectSettingsView; timeLimits: TimeLimitsView;
  /** The execution limits in force, and which of them the owner has set (policy.ts). Null: no limit. */
  executionLimits: { limits: Record<string, number | null>; set: Record<string, number | null> };
  artifactFolders: string[];
  runs: number; units: number; note: string | null;
  effort: EffortView;
  /**
   * With providers: how the project's recorded provider runs were made, read from the record of each run and its connection, never from what
   * is offered now. "unresolved": at least one run cannot be told. Absent without providers.
   */
  execution?: {
    classification: "none" | "real" | "synthetic" | "mixed" | "unresolved"; real: number; synthetic: number; unresolved: number;
    /** Of the `real` runs, what the record shows of each: being on a real provider's connection does not show that its program ran. */
    shown: { modelCalled: number; startedOnly: number; startRefused: number; unconfirmed: number; notRequested: number };
  };
}
export interface PendingSummary {
  projectId: string; assignmentId: string; assignmentTitle: string; requestId: string; kind: string; requestedDecision: string;
  highImpact: boolean; status: string; summary: string; createdAt: string;
  projectName: string; role: Role; impact: string;
}
export interface LimitsView { maxActiveProjects: number; maxAgentSlots: number; providerSlots: number; maxRunsTotal: number | null; budgetUnits: number }
export interface UsageView { running: number; queued: number; runs: number; units: number }
/** A provider's own permission prompt that waits for the owner (Standard Mode, a mode that asks). */
export interface ProviderPromptView { id: string; runId: string; connectionId: string; projectId: string; assignmentId: string; role: string; tool: string; detail: string; cut: boolean; askedAt: string; expiresAt: string }
export interface Overview {
  /** Present only while a provider's program waits for the owner's answer. */
  providerPrompts?: ProviderPromptView[];
  /** Present when provider connections are on. `operational`: the Providers screen manages them, and the demonstration catalogue is not shown. */
  providerSetup?: { operational: boolean };
  /** Whether this computer is kept from sleeping while work runs, and what that does not cover. */
  keepAwake?: { enabled: boolean; state: string; detail: string; limits: string };
  product: string;
  mode: { simulatedAgentsOnly: true; syntheticOwner: boolean; label: string; notice: string };
  gate: GateView;
  halted: HaltView | null;
  agents: AgentView[];
  projects: ProjectSummary[];
  pending: PendingSummary[];
  limits: LimitsView;
  /** The longest time limit any step can be given, in milliseconds. */
  maxStepMs: number;
  usage: UsageView;
}

export interface FieldView { id: "endpoint" | "deployment" | "modelName"; label: string; placeholder: string; required: boolean }
export interface MethodView { id: string; label: string; explanation: string; fields: FieldView[]; verified: false }
export interface ModelView { id: string; name: string; identifier: string; capabilities: string[]; billing: string; note: string | null; efforts: Array<{ id: string; label: string }> }
export interface ProviderView { id: string; name: string; kind: string; methods: MethodView[]; models: ModelView[] }
export interface ConnectionView {
  id: string; providerId: string; name: string; method: string; fields: { endpoint?: string; deployment?: string; modelName?: string };
  status: "connected" | "failed" | "untested"; statusDetail: string; models: string[];
  standIn?: boolean;
  /** How each model is billed on this connection: what pays decides, not the model alone. */
  billing: Record<string, string>;
}
export interface AgentChoice { providerId: string; connectionId: string; modelId: string; effort: string | null }
export interface PresetView { id: string; name: string; team: Record<Role, AgentChoice>; problems: string[] }
export interface ConfigPayload { providers: ProviderView[]; connections: ConnectionView[]; presets: PresetView[]; limits: LimitsView }

export interface BindingView {
  requestId: string; projectId: string; assignmentId: string; requirementsDigest: string; candidateId: string | null; requestedDecision: string;
}
export interface ApprovalView {
  requestId: string; kind: string; requestedDecision: string; highImpact: boolean; status: string; summary: string;
  evidence: EvidenceView[]; createdAt: string; candidateDigest: string | null; binding: BindingView;
  /** "decision": waiting for approve or reject. "confirmation": the high-impact approval awaits its second, explicit step. */
  stage: "decision" | "confirmation";
  /** The server still holds the confirmation step for this request (it is lost if the server restarts between the two steps). */
  confirmable: boolean;
  recovery: boolean;
}
export interface RunView {
  id: string; sessionId: string; role: Role; step: string; attempt: number; cycle: number; config: RunConfigView | null; status: string;
  turns: number | null; error: string | null; output: unknown; outputClipped: boolean; startedAt: string;
  /** What a run was asked to decide, or to continue with (NXR-2). */
  asked?: string[];
 endedAt: string | null;
}
export interface SessionView { id: string; role: Role; agentId: string; adapter: string; status: string; createdAt: string }
export interface CandidateView {
  id: string; ordinal: number; digest: string; runId: string; createdAt: string; current: boolean;
  summary: string | null; changes: Array<{ path: string; description: string }>;
}
export interface FindingView { candidateId: string; findingId: string; severity: string; requirementIds: string[]; description: string }
export interface VerdictView { runId: string; candidateId: string; verdict: string; findingCount: number; at: string }
export interface VerificationView {
  runId: string; candidateId: string; overall: string; results: Array<{ requirementId: string; result: string; evidence: Array<{ kind: string; ref: string }> }>; at: string;
  delivery: { result: string; evidence: Array<{ kind: string; ref: string }> } | null;
  /** What the Architect said the owner has to decide; null where nothing. */
  ownerDecision: string | null;
}
export interface TransitionView { seq: number; from: string; to: string; event: string; actor: string; reason: string | null; at: string }
export interface RequestView {
  id: string; kind: string; requestedDecision: string; status: string; highImpact: boolean; summary: string; createdAt: string; resolvedAt: string | null;
}
export interface DecisionView {
  seq: number; requestId: string | null; phase: string; verdict: string | null; assurance: string; outcome: string;
  rejectCode: string | null; rejectDetail: string | null; principalId: string | null; at: string;
}
export interface SecurityEventView { type: string; detail: unknown; at: string }
export interface ActivityItem { at: string; source: "transition" | "request" | "run" | "decision" | "security"; text: string }

export interface Controls {
  start: boolean; step: boolean; run: boolean; pause: boolean; resume: boolean; halt: boolean; clearHalt: boolean; recover: boolean;
  approve: boolean; reject: boolean; confirm: boolean;
  /** An unfinished assignment that nothing is asked about can be ended. */
  abandon: boolean;
  /** Hints only. The engine and the approval broker remain the authority and refuse anything illegal. */
  notes: string[];
}

export interface AssignmentCore {
  id: string; projectId: string; title: string; state: string; suspendedFrom: string | null; pausedBeforeHalt: boolean;
  interruptedRunId: string | null; retryState: string | null; blockReason: string | null;
  correctionCycle: number; maxCorrectionCycles: number | null; runCount: number; currentCandidateId: string | null;
  agents: { architect: string; implementer: string; reviewer: string }; createdAt: string; updatedAt: string;
  /** A run is in flight in this server process right now. */
  running: boolean;
  /** A run row is still marked running (for example after a crash) and recovery has not been performed. */
  unrecoveredRun: boolean;
  /** Why the step it is at is not being run, or null. `retryable`: it is waiting for room and needs nothing of the owner. */
  held: { reason: string; retryable: boolean; fix: Fix | null } | null;
}
export interface PlanView {
  summary: string; tasks: Array<{ id: string; description: string; requirementIds: string[] }>; workspace: { root: string; allowedPaths: string[] };
}

export interface ArchitectPanel {
  agent: AgentView | null;
  /** The architect's instructions to the implementer, once a plan exists. */
  instructions: PlanView | null;
  requirements: SnapshotView;
  sessions: SessionView[];
  runs: RunView[];
}
export interface ImplementerPanel { agent: AgentView | null; sessions: SessionView[]; runs: RunView[]; candidates: CandidateView[] }
export interface ReviewerPanel {
  agent: AgentView | null; sessions: SessionView[]; runs: RunView[];
  findings: FindingView[]; verdicts: VerdictView[]; verification: VerificationView[]; candidates: CandidateView[];
}
export interface ControlPanel {
  assignment: AssignmentCore;
  halted: HaltView | null;
  controls: Controls;
  approval: ApprovalView | null;
  finishedWork: FinishedWorkView[];
  /** A blocked assessment's findings can be sent to the Implementer (NXR-5). */
  correctable: boolean;
  /** An execution limit ended the assignment, and the owner may reopen it. */
  recoverable: boolean;
  /** Files the runs made outside the plan that are still there, which the owner may have removed. */
  leftovers: Array<{ path: string; sha256: string }>;
  /** Where the Implementer's provider asks for permission: whether the owner is away, and what was refused meanwhile (NXR-1). */
  unattended?: { on: boolean; refused: number };
  /** What the owner may delegate, or has, and every permission request with what became of it (NXR-1, NXR-2). */
  delegation?: {
    offered: boolean; on: boolean; disclosure: { lines: string[]; digest: string };
    forms: Array<{ id: string; name: string; granted: boolean; judged: boolean }>; commands: string[];
    requests: Array<{ at: string; command: string; disposition: string; why: string }>;
    /** Commands put to the owner that they can allow here; `refused` ones were refused by the Architect. */
    allowable: Array<{ digest: string; command: string; script: string | null; refused: boolean }>;
  };
  stops: StopView[];
  delivery: DeliveryView | null;
  snapshot: { id: string; version: number; digest: string; frozenAt: string; requirementCount: number };
  transitions: TransitionView[];
  requests: RequestView[];
  decisions: DecisionView[];
  securityEvents: SecurityEventView[];
  activity: ActivityItem[];
}
export interface AssignmentModel {
  project: { id: string; name: string; workspaceRoot: string; config: { maxCorrectionCycles: number | null; maxAgentRuns: number | null; maxTurnsPerRun: number | null; maxStepAttempts: number | null; runTimeoutMs: number | null } };
  gate: GateView;
  panels: { architect: ArchitectPanel; implementer: ImplementerPanel; reviewer: ReviewerPanel; control: ControlPanel };
}

export type PanelName = Role | "control";
/** Presentation only: the interface mode, the panel layout and whether the project list is shown. */
export interface Preferences {
  mode: "normal" | "expert";
  /** Width of the left column and height of the top row, in percent. */
  col: number; row: number;
  /** The maximized panel, or null for the four-panel layout. */
  max: PanelName | null;
  sidebar: "open" | "closed";
  /** "local" (the browser's zone, also when absent), "UTC" or an IANA zone name. */
  timeZone?: string;
  setupDismissed?: boolean;
  /** The first-run setup wizard: whether it opens by itself ("open"), and where it was. Set only for a new installation or by the owner. */
  onboarding?: { status: "open" | "later" | "done"; stage: number; skipped: number[] };
  /** The connection each role of a new project is offered. A wish only: setting a role goes through the same checks as ever. */
  defaultTeam?: { architect?: string; implementer?: string; reviewer?: string };
  /** Where the owner left each kind of dialog window, in CSS pixels. Presentation only. */
  windows?: Record<string, { x?: number; y?: number; w?: number; h?: number; max?: boolean }>;
}
export interface PreferencesModel { preferences: Preferences }

export interface ApiError { ok: false; error: { code: string; message: string } }
export interface ApiOk<T> { ok: true; result: T }
