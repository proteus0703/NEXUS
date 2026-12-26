/**
 * What the provider screen is sent (NEXUS-07). Types only, and self-contained, as src/ui/model.ts is: the browser script
 * imports them through JSDoc, and what src/runner/service.ts answers with has to fit them.
 * Reasons and subjects can carry words a provider chose: the browser renders every string as text only.
 */
import type { RunActivity } from "../providers/activity.ts";

export type ProviderRoleName = "architect" | "implementer" | "reviewer";
/** What made a recorded run, from what is on record of the run and of its connection. Never from what is offered now. */
export type RunOrigin = "real" | "synthetic" | "unresolved";
/** How a set of recorded runs was made, taken together. "unresolved": at least one run cannot be told, so nothing is said of the whole. */
/**
 * What is on record of the runs made on a real provider connection (`real` of them), by the classes the evidence record already keeps
 * (names.ts classifyLiveRun). That a run was on a real provider's connection says whose it was, not that the program ran:
 * `modelCalled`: the program reported a turn, a tool use or token usage; `startedOnly`: the program started and no model call is shown;
 * `startRefused`: requested, and the program was not started; `unconfirmed`: requested, and nothing the program reported is on record;
 * `notRequested`: refused before the provider was asked. They add up to `real`.
 */
export interface ShownExecution { modelCalled: number; startedOnly: number; startRefused: number; unconfirmed: number; notRequested: number }
export interface ExecutionSummary { classification: "none" | "real" | "synthetic" | "mixed" | "unresolved"; real: number; synthetic: number; unresolved: number; shown: ShownExecution }
export type SupportStateName = "supported" | "documented" | "experimentally-verified" | "simulated" | "unavailable" | "unauthorized";

export interface ConnectionValues {
  id: string; adapterId: string; transport: string; model: string; runtime: string; effort?: string; tools: readonly string[];
  billingAllowed: readonly string[]; programs: string; isolationBackend: string | null; providerEgress: string;
  limits?: { maxInputTokens?: number; maxOutputTokens?: number; maxCostUsdEstimate?: number; maxTotalCostUsdEstimate?: number };
  /** Standard Mode (NEXUS-13): the provider's own tools act under the provider's own prompts. */
  execution?: "mediated" | "native"; nativeTools?: readonly string[]; riskDisclosure?: string; permissionMode?: string;
}
/** What Standard Mode says before the owner accepts it, and the sentence that accepts it. */
export interface StandardModeView {
  digest: string; title: string; limitations: readonly string[]; recommendations: readonly string[]; outOfScope: readonly string[]; phrase: string;
}
export interface ReadinessStep { gate: string; title: string; passed: boolean; detail: string; next: string | null; who: "owner" | "nexus" | "nobody" | null }
export interface Readiness { connectionId: string; configuration: string; ready: boolean; status: string; summary: string; steps: ReadinessStep[] }
export interface ApprovalView { id: string; configuration: string; assurance: string; approvedAt: string; expiresAt: string; revoked: boolean }
export interface DecisionRow { action: string; outcome: string; code: string; at: string }
export interface ConnectionModel {
  id: string; name: string; about: string; synthetic: boolean; configuration: string; values: ConnectionValues; readiness: Readiness;
  /** The approval of exactly this configuration that holds now. */
  approval: ApprovalView | null;
  approvals: ApprovalView[];
  /**
   * Standard Mode: whether the owner has typed the acceptance of the CURRENT disclosure for this exact configuration.
   * "accepted" only while an approval of exactly this configuration holds; "awaiting-confirmation" after the typed sentence, before the second step.
   */
  acknowledgement: { status: "not-applicable" | "not-accepted" | "awaiting-confirmation" | "accepted" | "out-of-date"; text: string };
  /** The owner's consent to live runs on it, as kept: how many are left until when, and whether it holds for the connection as it is now. Null: none, or not a live connection. */
  consent: { runsLeft: number | null; expiresAt: string; holds: boolean } | null;
  /** How many operations, runs and checks, are in flight on it now. While there is one, the consent can be taken back to stop it, also when no run is left of it. */
  inFlight: number;
  /** Asked for and waiting to be confirmed. */
  pending: { configuration: string; expiresAt: string } | null;
  decisions: DecisionRow[];
  usedBy: Array<{ projectId: string; project: string; role: ProviderRoleName }>;
  /** What can still be done, in words, given its readiness. */
  usable: string[];
  /** True for one the owner made: it can be changed and removed. Those that come with NEXUS cannot. */
  editable: boolean;
  /** For each role, at most what it could use of this connection. */
  compatibility: Array<{ role: ProviderRoleName; usable: boolean; tools: string[]; problems: string[]; notes: string[] }>;
  /** Over every project. */
  usage: UsageRow & { runs: number; unreported?: number; reportedCostUsd: number; unknownCost?: number };
}
export interface CatalogueView {
  providers: ReadonlyArray<{
    id: string; name: string; adapterId: string; transport: string; signIn: string; unavailable: string | null;
    /** What the shared Standard Mode text does not say of this provider. */
    standardNote: readonly string[];
    /** "listed": the provider is asked for its models. "none-documented": it cannot be; its built-in names are suggestions. null: the stand-in. */
    modelListing: "listed" | "none-documented" | null;
    /** "native": the vendor's own program with its own tools (Standard Mode). "mediated": a model given NEXUS's tools. "standin": NEXUS's own. */
    kind: "native" | "mediated" | "standin";
    /** Any model name may be typed for it (Expert mode); such a model takes these reasoning settings. */
    anyModel: boolean; efforts: readonly string[];
    permissionModes: readonly string[] | null;
    /** What the last look on this computer found; null: NEXUS has not looked yet. */
    found: { at: string; installed: boolean; version: string | null; note: string } | null;
    /** A provider that is a program of its own: where the owner said it is, or null when NEXUS looks for it. null: not such a provider. */
    program: { location: string | null } | null;
    /** How it stands on this computer now, and why, in the owner's words. The stand-in is always available: it is NEXUS's own. */
    state: "available" | "disconnected" | "unavailable"; stateDetail: string;
  }>;
  /** Providers NEXUS is committed to and has not built. None can be connected or selected. */
  notImplemented: readonly string[];
  /** `source`: "discovered" (the provider listed it on this computer), "documented" (a suggestion from the vendor's documentation), "manual". */
  models: ReadonlyArray<{ providerId: string; id: string; name: string; efforts: readonly string[]; billing: string; chargeable: boolean; source: string }>;
  tools: readonly string[];
  /** What a connection is given when the owner says what it is for, by provider. */
  uses: Readonly<Record<string, Readonly<Record<"reads" | "builds", { tools: readonly string[]; nativeTools?: readonly string[]; permissionMode?: string; says: string }>>>>;
}

export interface UsageRow { reports: number; inputTokens: number; outputTokens: number; costUsdEstimate: number | null; cachedInputTokens?: number }
export interface RunRow {
  runId: string; projectId: string; assignmentId: string; sessionId: string; role: ProviderRoleName; step: string; connectionId: string;
  configuration: string; status: string; code: string; reason: string; turns: number; usage: UsageRow | null; workspaceDigest: string | null;
  startedAt: string; endedAt: string | null;
}
export interface CallRow { runId: string; seq: number; tool: string; subject: string; inputSha256: string; outcome: string; code: string; at: string }
export interface TokenEventRow { type: string; reason: string; at: string }
/** What a run's provider program was inside, beyond its own permission flags. "none": the operating system held nothing. */
export interface BoundaryView { os: "windows-job" | "none"; detail: string; checked?: string[] }
export interface RunEffortView {
  mode: string; status: string; wanted: string | null; applied: string | null; awaitingApproval: string | null; rationale: string[];
  via: string;
  /** Always null: no program or provider reports a reasoning setting back. */
  observed: null;
}
export interface RunDetail {
  run: RunRow; calls: CallRow[]; tokenEvents: TokenEventRow[]; boundary: BoundaryView | null;
  /** How the run's reasoning setting was chosen (NEXUS-10); null for a run from before that was recorded. */
  effort: RunEffortView | null;
  /** Every file this run asked the owner about: those a retry of the step keeps as they are. */
  unsettled: string[];
  /** What was kept of the run's tools and of generated files removed after it; null for a run of an earlier version. */
  activity?: RunActivity | null;
  /** Whether the run continued its role's provider conversation; null where the program kept none or it is not on record. */
  continued?: boolean | null;
}

export interface ProviderProjectModel {
  id: string; name: string; workspace: boolean; roles: Record<ProviderRoleName, string | null>;
  /** Roles whose chosen connection is not there any more (removed), with what was chosen. In `roles` such a role is null: it is unconfigured. */
  lostRoles: Partial<Record<ProviderRoleName, string>>;
  /** Of those, the roles still set to one of NEXUS's scripted stand-ins, which the application does not run: nobody removed it. */
  standInRoles?: ProviderRoleName[];
  /** Each listed run with what made it, read from the record (`origin`); the stored run is otherwise as it was. */
  usage: UsageRow & { runs: number; unreported?: number }; runs: Array<RunRow & { origin: RunOrigin }>;
  /** How all of the project's recorded runs were made, taken together. */
  execution: ExecutionSummary;
  /** Runs before those listed. */
  earlierRuns: number;
}
export interface MatrixEntryView { state: SupportStateName; note: string; sources: readonly string[] }
export interface ProvidersModel {
  enabled: true; note: string; example: { name: string; requirements: readonly string[] };
  standardMode: StandardModeView;
  states: Array<{ state: SupportStateName; meaning: string }>;
  matrix: Array<{ provider: string; program: string; capabilities: Record<string, MatrixEntryView> }>;
  parts: ReadonlyArray<MatrixEntryView & { part: string }>;
  connections: ConnectionModel[];
  /** Ended runs and checks whose cost was never reported in full and is not settled. */
  unsettledCosts: Array<{ kind: "run" | "check"; ref: string; connectionId: string; projectId: string | null; at: string; reportedUsd: number | null }>;
  /** Those the owner has settled, to which a further amount can be added. */
  settledCosts: Array<{ kind: "run" | "check"; ref: string; connectionId: string; projectId: string | null; at: string; settledUsd: number }>;
  /** What a connection can be made of. */
  catalogue: CatalogueView;
  /** Operational use: Providers is where connections, models, consent and roles are managed, and a role without a connection runs nothing. */
  operational: boolean;
  project: ProviderProjectModel | null;
}
