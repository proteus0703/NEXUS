/**
 * The provider infrastructure as the product uses it (NEXUS-07, wave 2), made only when NEXUS is started for it. The one
 * provider is NEXUS's own SYNTHETIC stand-in. Two connections of it come with NEXUS and the owner can make more; which role
 * of which project uses one is the owner's choice. Readiness, approval, the supervised run and the record are those of the
 * rest of src/runner.
 *
 * Every connection here is synthetic, and the layers below refuse any that is not: nothing here can reach a vendor.
 */
import { artifactsKey, presentFiles, removalRequest, removeArtifacts, type Removal } from "./artifacts.ts";
import { activityKey, continuedKey, conversationKey, leftKey, rebasedKey, refusedKey, removedKey } from "../record.ts";
import type { RunActivity } from "../providers/activity.ts";
import { digestTree } from "../execution/workspace.ts";
import { readBlueprint, readBlueprintDocs } from "./blueprint.ts";
import { standardDisclosureDigest, standardDisclosureView } from "../standard/disclosure.ts";
import { claudeNativeAdapter, type NativeLauncher } from "../adapters/claude-code/native-adapter.ts";
import { askProgram, findProgram, locationProblem, supervisorLauncher, launchInProject } from "./native-launcher.ts";
import { installedPrograms, type Installed } from "../providers/installed.ts";
import { localFiles, ownDrives, type Local } from "../host/local-files.ts";
import { roleChoice, roleDraft, sameChoice } from "./role-config.ts";
import { hostRights, type HostRights } from "../host/elevation.ts";
import { NATIVE_STREAM_LIMITS } from "../adapters/claude-code/policy.ts";
import { effectivePolicy } from "../policy.ts";
import { ProjectRegistry } from "../registry.ts";
import { readProjectSettings } from "../workspace/config.ts";
import { chargeableConnection } from "../workspace/catalogue.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { digestOf } from "../digest.ts";
import { openRunPrompts, PromptDesk, type PendingPrompt, type RunPrompts } from "./prompts.ts";
import { isUnattended, saveUnattended } from "./unattended.ts";
import { getAssignment } from "../assignments.ts";
import { COMMAND_FORMS, currentDelegation, decide, decideVerification, delegable, DELEGATION_DISCLOSURE, delegationDisclosureDigest, FORM_NAMES, grantDelegation, JUDGED_FORMS, movesFolder, offeredToOwner, permissions, endDelegations, planCommands, placesOf, type Places, type Configurations, verificationCommands, verificationDelegation, recordPermission, redactCommand, revokeDelegation, workspaceOfAssignment } from "../delegation.ts";
import { join } from "node:path";
import type { AgentAdapter, AgentRequest } from "../agents.ts";
import type { OwnerAuthenticator } from "../approvals.ts";
import { stillRuns, configurationDigest, nativeAsks, type Connection } from "../capabilities/connection.ts";
import { NEXUS_PARTS, providerMatrix, SUPPORT_STATES, type SupportState } from "../capabilities/matrix.ts";
import { allRows, getRow, withTransaction, type Db } from "../db.ts";
import { FILES_KEY, type RunEvidence } from "../record.ts";
import type { EngineHooks, Fix, RunInfo } from "../engine.ts";
import { effectiveLimits } from "../isolation/limits.ts";
import { NexusError } from "../errors.ts";
import type { ExecutionModel, ExecutionService } from "../execution/service.ts";
import type { Role } from "../execution/types.ts";
import type { ApprovalView, ConnectionModel, ProviderProjectModel, ProvidersModel, RunDetail } from "./model.ts";
import { TOOL_NAMES, type ProviderAdapter } from "../providers/types.ts";
import { CATALOGUE, NOT_IMPLEMENTED_PROVIDERS, USE_DEFAULTS, catalogueWith, providerState, draftConnection, modelOf, modelSource, type Catalogue, type ConnectionDraft, type Drafted, type FoundProvider } from "../providers/catalogue.ts";
import { lookForProviders } from "../providers/discovery.ts";
import { codexAdapter } from "../adapters/codex/adapter.ts";
import { ollamaAdapter, type OllamaHttp } from "../adapters/ollama/adapter.ts";
import { ollamaHttp } from "./ollama-http.ts";
import { codexRulesProblem } from "./codex-rules.ts";
import { NATIVE_BASE_ENV } from "../adapters/claude-code/native-plan.ts";
import { buildChildEnvironment } from "../adapters/claude-code/launch-plan.ts";
import { compatibility } from "../providers/compatibility.ts";
import type { ToolServerEvent } from "../toolserver/server.ts";
import type { Owner } from "../execution/types.ts";
import { UNITS } from "../workspace/catalogue.ts";
import { readJson, writeJson } from "../workspace/config.ts";
import type { AssignmentModel, Overview, RoleConfigView } from "../ui/model.ts";
import type { RunConfig } from "../workspace/types.ts";
import { connectionEffort, effortGrant, effortSettings, recordEffort, runEffort } from "../effort/store.ts";
import { providerAgent } from "./agent.ts";
import { providerBoundary, type AppliedBoundary } from "./boundary.ts";
import type { ChangeRecord } from "./changes.ts";
import { ProviderConnections } from "./connections.ts";
import { classifyLiveRun, liveSentences, liveState, summariseExecution, unresolvedSentence, STANDIN_PROVIDER_ID, STANDIN_PROVIDER_NAME, type ExecutionSummary, type LiveRunKind, type LiveUse, type RunOrigin } from "./names.ts";
import { SYNTHETIC_ADAPTER, SYNTHETIC_MODEL, SYNTHETIC_RUNTIME, syntheticAdapter } from "./process-adapter.ts";
import { ProviderStore, type CheckedFacts, type RunRecord, type SavedConnection, type UsageTotals } from "./store.ts";

/** Said instead once a connection exists that is not the stand-in. */
export { liveState, type LiveUse };
export const REAL_NOTE = "Some connections here start a vendor's own program: a model is called, the vendor is contacted, and a run uses your subscription's allowance or is charged, as the connection says. Connections marked SYNTHETIC are NEXUS's own stand-in: for those no model is called and nothing is charged.";
/** What a record of provider runs says of itself, by what is recorded in it and not by what is set up or was asked for. */
export function recordNote(live: LiveUse): string {
  const unresolved = live.unresolved?.length ? [unresolvedSentence(live.unresolved)] : [];
  // Nothing real is shown. With runs that cannot be classed, the record is not called the stand-in's alone.
  const state = liveState(live);
  if (state === "none") return STANDIN_NOTE;
  if (state === "unresolved") return [...unresolved, "A run here on a connection whose transport is synthetic was made by NEXUS's SYNTHETIC stand-in: no model was called for it and its figures are made up. No run here is shown to be a real provider's."].join(" ");
  return [...liveSentences(live), ...unresolved, "A run here on a connection whose transport is synthetic was made by NEXUS's SYNTHETIC stand-in: no model was called for it and its figures are made up."].join(" ");
}
const isReal = (c: Connection | undefined): c is Connection => c !== undefined && c.transport !== "synthetic";
/** What a provider connection is paid from, in the words the project's limits count in. */
const WORKSPACE_BILLING: Readonly<Record<string, RunConfig["billing"]>> = { local: "local", subscription: "subscription", "api-key": "usage", "usage-credits": "credits", unknown: "unknown" };
const providerNameOf = (c: Connection): string => CATALOGUE.providers.find((p) => p.adapterId === c.adapterId)?.name ?? c.adapterId;
/** Who asks a vendor's program about itself: no run and no project. */
const LOOKING: Owner = { projectId: "nexus", assignmentId: "providers", runId: "LOOK", role: "architect" };
const isFound = (x: unknown): x is FoundProvider => typeof x === "object" && x !== null && typeof (x as FoundProvider).providerId === "string" && Array.isArray((x as FoundProvider).models) && typeof (x as FoundProvider).installed === "boolean";
/** Operational use: what the Providers screen is, in two sentences. */
export const OPERATIONAL_NOTE = "A role calls an AI model only through a connection you made here and consented to. A run starts the provider for real and uses your subscription's allowance, or is charged, as the connection says. A role with no connection is Not configured and runs nothing.";
const ROLE_WORD: Record<Role, string> = { architect: "Architect", implementer: "Implementer", reviewer: "Reviewer" };
/** How a role is given a provider: from its own panel. The internal test environment has no such dialog. */
const howToConfigure = (where: string, what: string): string => (where === "Providers" ? "Configure it with the button on its panel" : `Open ${where} and choose ${what} for it`);
/** What an unconfigured role says, wherever it is said: the page, a refused start, a step that was not started. */
export const roleNotConfigured = (role: Role, lost: string | null = null, where = "Providers"): string => (lost === null
  ? `the ${ROLE_WORD[role]} has no provider connection in this project. ${howToConfigure(where, "one")}. Nothing was started.`
  : `the connection chosen for the ${ROLE_WORD[role]} is not there any more (${lost}: removed, or not known to this version). ${howToConfigure(where, "another")}. Nothing was started.`);
/** A role still set to one of NEXUS's scripted stand-ins, which the application does not run: it is unconfigured, and is told why in its own words. */
export const roleOnStandIn = (role: Role, lost: string, where = "Providers"): string =>
  `the ${ROLE_WORD[role]} was set to a scripted stand-in (${lost}), which NEXUS no longer runs. ${howToConfigure(where, "a provider connection")}. Nothing was started.`;
export const STANDIN_NOTE = "SYNTHETIC: a program of NEXUS's own stands in for a provider. No model is called, no vendor is contacted and nothing is charged.";
/** The stand-in knows one tiny project. These are its requirements; on any other it reports what it cannot know. */
export const STANDIN_EXAMPLE = {
  name: "Stand-in example (SYNTHETIC)",
  requirements: [
    "greet(name) returns a greeting that contains the name.",
    "A blank name, including one of only spaces, is answered with 'Please enter a name.'",
    "The automated tests pass.",
  ],
} as const;

export interface OfferedConnection { name: string; about: string; connection: Connection }
const standIn = (id: string, tools: Connection["tools"]): Connection => ({
  id, adapterId: SYNTHETIC_ADAPTER, transport: "synthetic", model: SYNTHETIC_MODEL, runtime: SYNTHETIC_RUNTIME, tools,
  billingAllowed: ["local"], programs: "synthetic-fixtures", isolationBackend: null, providerEgress: "unrestricted-accepted",
});
const OFFERED: readonly OfferedConnection[] = [
  {
    name: "Stand-in, build and check", about: "For any role. It may read, write and run the tests, as far as the role may.",
    connection: standIn("CONN-standin", ["list_files", "read_file", "write_file", "run_tests"]),
  },
  {
    name: "Stand-in, read and check only", about: "For the Architect or the Reviewer. It cannot change a file, so an Implementer set to it is blocked.",
    connection: standIn("CONN-standin-check", ["list_files", "read_file", "run_tests"]),
  },
];

export const STATE_MEANINGS: Record<SupportState, string> = {
  supported: "Built into NEXUS and verified by this repository's tests. Said of NEXUS's own parts only.",
  documented: "The vendor's documentation says so; NEXUS has not tried it.",
  "experimentally-verified": "Observed on the vendor's own program on the computer NEXUS was developed on, within what was authorised.",
  simulated: "NEXUS has code for it that has only ever been given synthetic input.",
  unavailable: "No code, or no documented way was found.",
  unauthorized: "Needs an authorisation the owner has not given.",
};

const ROLES: readonly Role[] = ["architect", "implementer", "reviewer"];
/** The providers that are a program of the vendor's own on this computer. */
const PROGRAM_OF: Readonly<Record<string, "claude" | "codex">> = { "claude-code": "claude", codex: "codex" };
const locationKey = (program: string): string => `provider_program:${program}`;
const managedKey = (connectionId: string): string => `managed_connection:${connectionId}`;
const ROLE_CHANGE = "rolechange:";
const roleChangeKey = (projectId: string, role: Role): string => `${ROLE_CHANGE}${projectId}:${role}`;
/**
 * A role change that has begun. Its connections are kept in the provider record and the role in NEXUS's own database, which cannot be written as one:
 * this is what lets a change that was cut off be finished, or be dropped with everything as it was.
 */
export interface RoleChange { projectId: string; role: Role; connectionId: string; previous: string | null; consent: { at: string; by: string; assurance: string } | null }
const DAY_MS = 86_400_000;
const newConnectionId = (): string => `CONN-${randomBytes(6).toString("hex")}`;
const CONFIRM_MS = 5 * 60_000;
const RUN_MS = 120_000;
/**
 * A run whose prompts the owner answers waits for a person: it gets this long instead, so that the waiting does not use up
 * the time the work has. Its turns and its cost are limited exactly like every other run's.
 */
const ASKING_RUN_MS = 300_000;
const SHOWN_RUNS = 50;
const SHOWN_CALLS = 200;
const SHOWN_EVENTS = 100;
const SHOWN_HISTORY = 10;

const boundaryKey = (runId: string): string => `run_boundary:${runId}`;
const unsettledKey = (runId: string): string => `unsettled_files:${runId}`;
const roleKey = (projectId: string, role: Role): string => `prov_role:${projectId}:${role}`;
/** Which provider connection a role of a project is set to, or null. */
export const providerRole = (db: Db, projectId: string, role: Role): string | null => readJson<string>(db, roleKey(projectId, role));
/** As the other execution settings, when a project's workspace is taken away. */
const consentKey = (projectId: string, role: Role): string => `provider_chargeable:${projectId}:${role}`;
export function clearProviderRoles(db: Db, projectId: string): void {
  for (const role of ROLES) if (providerRole(db, projectId, role) !== null) { writeJson(db, roleKey(projectId, role), null); endDelegations(db, projectId, role); }
}

/**
 * The engine hooks with provider roles taken into account, installed with or without the providers: a role set to a
 * connection must never fall back to another agent because NEXUS was started without them. A refusal here starts no run
 * and uses up no attempt.
 */
export function providerHooks(db: Db, base: EngineHooks & FinishedRuns, service?: ProviderService, execution?: Pick<ExecutionService, "unready">): EngineHooks & Required<FinishedRuns> {
  return {
    ...base,
    // Asked at start-up: a run the record says completed is never offered for a repeat without saying it may be charged again.
    finished: (runId) => service?.store.run(runId)?.status === "completed" || (base.finished?.(runId) ?? false),
    asked: (runId) => (service?.store.asked(runId) ?? false) || (base.asked?.(runId) ?? false),
    leftAsItWas: (run, fresh) => service?.workspaceAsLeftBy(run.projectId, run.runId, fresh) ?? false,
    // Only a role on a provider connection is judged: the record written before a provider is asked for anything is what makes
    // "never sent" certain. A program that could not be started (START_REFUSED) did not carry the run out either.
    neverExecuted: ({ projectId, role, runId }, after) => {
      if (!service || providerRole(db, projectId, role) === null) return false;
      const code = service.store.run(runId)?.code;
      return code === "START_REFUSED" || (after === "interruption" && !service.store.asked(runId));
    },
    evidence: (projectId, assignmentId) => service?.runEvidence(projectId, assignmentId) ?? [],
    folderOf: (projectId) => service?.folderOf(projectId) ?? null,
    leftovers: (projectId, assignmentId) => service?.leftovers(projectId, assignmentId) ?? [],
    admit: (request) => {
      const chosen = providerRole(db, request.projectId, request.role);
      if (chosen !== null) {
        const why = service ? service.blocker(request.projectId, request.role, chosen)
          : `the ${request.role} is set to a provider connection, and providers are switched off: start NEXUS with --providers`;
        if (why !== null) return { ok: false, reason: why, retryable: false, fix: service?.fixFor(request.projectId, request.role, chosen) ?? { open: null, how: "Start NEXUS with --providers." } };
        if (service!.heldBack(request.projectId, chosen)) return { ok: false, reason: "waiting for the run that holds what is left of a money limit", retryable: true };
        // Two runs writing one workspace at once could not be told apart, and each would be held to the other's plan.
        if (request.role === "implementer" && getRow(db, "SELECT 1 FROM agent_runs WHERE project_id=? AND status='running' AND step IN ('IMPLEMENTATION','CORRECTION')", request.projectId)) {
          return { ok: false, reason: "waiting for the other implementer run in this workspace", retryable: true };
        }
      } else {
        // NEXUS's own agents run this role: what they need must be set up.
        const why = execution?.unready(request.projectId, request.assignmentId, request.role) ?? null;
        if (why !== null) return { ok: false, reason: why, retryable: false, fix: effectiveLimits(db, request).browserInstances === 0 ? { open: "limits", how: "Raise it under Limits." } : { open: null, how: "Set the browser up as the reason says." } };
      }
      return base.admit?.(chosen === null ? request : { ...request, viaConnection: true }) ?? { ok: true };
    },
    runPrepared: (info) => {
      const chosen = providerRole(db, info.projectId, info.role);
      if (chosen === null || !service) base.runPrepared?.(info);
      else service.recordConfiguration(info, chosen);
    },
  };
}

/** What the engine of NEXUS-08 asks of the hooks besides; optional until it does (stream `engine`). */
export interface FinishedRuns { finished?(runId: string): boolean }

export interface ProjectName { id: string; name: string }
/** What an evidence package holds of one project's provider runs. */
export interface ProviderRecords {
  note: string;
  /**
   * Which connections of this record start a vendor's own program, and which recorded runs asked one. A connection can
   * be set up, approved and given to a role without any run having been made through it: the two are told apart.
   */
  live: LiveUse;
  roles: Record<Role, string | null>;
  connections: Array<{
    id: string; name: string; removed: boolean; configuration: string; values: Connection; approvals: Array<ApprovalView & { by: string }>;
    decisions: ConnectionModel["decisions"]; check: CheckedFacts | null;
  }>;
  runs: Array<RunRecord & Pick<RunDetail, "calls" | "tokenEvents" | "boundary" | "unsettled" | "effort" | "activity">>;
  usage: UsageTotals;
}

/** Whether NEXUS starts this connection's program so that each shell command begins in the project folder (claude-code/native-plan.ts). */
const folderFixed = (c: Connection): boolean => c.adapterId === "claude-code" && c.execution === "native";

export interface ProviderServiceOptions {
  db: Db;
  /** The data folder: the provider record and the stand-in's own folders are kept there. */
  dir: string;
  execution: ExecutionService;
  authenticator: OwnerAuthenticator;
  now?: () => string;
  /**
   * Starts the vendor's own program for a live Standard Mode connection (NEXUS-14). Default: through the process supervisor, as the
   * owner's own account (runner/native-launcher.ts); tests give a stand-in. The runner's environment, filtered, is what
   * the program gets; `environment` is where it comes from (default: this process's).
   */
  nativeLauncher?: NativeLauncher;
  environment?: () => Record<string, string | undefined>;
  /** How Ollama is reached; default: its documented address on this computer. Tests give a stand-in. */
  ollama?: OllamaHttp;
  /** How a vendor's program is asked about itself (its version, its sign-in); default: started through the process supervisor. Tests give a stand-in. */
  askProgram?: (program: "claude" | "codex", args: string[], env: Record<string, string>) => Promise<{ code: number | null; out: string }>;
  /** How long the owner has for one provider prompt; default PROMPT_MS. For tests. */
  promptWaitMs?: number;
  /**
   * Operational use (the owner signed in): a role with no connection runs nothing and asks to be configured. Without it (a demonstration, tests) such
   * a role runs the scripted stand-in it always did.
   */
  operational?: boolean;
  /**
   * Tests only, and only with `operational`: NEXUS's synthetic stand-in provider and its connections are offered as well, so that the operational
   * routes can be exercised without a real provider. The application never sets it: there a stand-in cannot be selected.
   */
  syntheticForTests?: boolean;
  /** Tests only: the live adapters of this service are controlled stand-ins, so a synthetic owner may consent to a live connection (connections.ts). */
  standInProviders?: boolean;
  /** NEXUS's own rights; default: looked at once, with Windows' own tool. A live run is refused unless they are ordinary. */
  rights?: () => Promise<HostRights>;
}

export class ProviderService {
  readonly store: ProviderStore;
  readonly connections: ProviderConnections;
  /** Where a provider's own permission prompts wait for the owner (Q5). In memory: a prompt does not outlive its run or this process. */
  readonly prompts: PromptDesk;
  #db: Db;
  #execution: ExecutionService;
  #local: Local | null = null;
  #folder: string;
  #now: () => string;
  #launcher: NativeLauncher | undefined;
  #operational: boolean;
  /** Operational use as the application runs it: only real providers and connections are offered. */
  #realOnly: boolean;
  #environment: () => Record<string, string | undefined>;
  #rights: () => Promise<HostRights>;
  #ollama: OllamaHttp;
  #ask: (program: "claude" | "codex", args: string[], env: Record<string, string>) => Promise<{ code: number | null; out: string }>;
  /** What the last look found; kept, so that a restart still knows the versions and the models. */
  #found: FoundProvider[] = [];
  /** Approvals asked for and not yet confirmed. The token stays here and never reaches the page. */
  #asked = new Map<string, { token: string; configuration: string; expiresAt: string; until: number }>();
  /** This running NEXUS, as kept with what a run started from: what an earlier one left is not held against a provider. */
  #running = randomUUID();
  /** The check in flight: how to stop it, and when it has ended. */
  /** Runs started to return to the project folder after each command: only these have requests judged under a delegation. */
  #fixed = new Set<string>();
  #checking: { stop: AbortController; ended: Promise<unknown> } | null = null;

  constructor(opts: ProviderServiceOptions) {
    this.#db = opts.db;
    this.#execution = opts.execution;
    this.#now = opts.now ?? (() => new Date().toISOString());
    this.#folder = join(opts.dir, "provider");
    this.#launcher = opts.nativeLauncher;
    this.#operational = opts.operational === true;
    this.#realOnly = this.#operational && opts.syntheticForTests !== true;
    this.#environment = opts.environment ?? (() => process.env);
    this.#rights = opts.rights ?? hostRights;
    this.store = new ProviderStore(join(opts.dir, "providers.db"), this.#now);
    this.#ollama = opts.ollama ?? ollamaHttp();
    this.#ask = opts.askProgram ?? ((program, args, env) => askProgram({ supervisor: this.#execution.supervisor, owner: LOOKING, program: this.#findProgram }, program, args, env, this.#folder));
    this.#found = this.store.foundProviders().filter(isFound);
    this.prompts = new PromptDesk({ record: (entry) => this.store.record(entry), unattended: (projectId, assignmentId) => isUnattended(this.#db, projectId, assignmentId),
      verifies: (owner, connection, input) => owner.role !== "implementer" && this.#fixed.has(owner.runId) && decideVerification(this.#db, { projectId: owner.projectId, assignmentId: owner.assignmentId, role: owner.role, configuration: configurationDigest(connection), configurations: this.#configurations(owner.projectId), places: placesOf(this.#environment()), tool: "Bash", input }),
      rule: (owner, connection, tool, input) => decide(this.#db, { projectId: owner.projectId, assignmentId: owner.assignmentId, configuration: configurationDigest(connection), folderFixed: this.#fixed.has(owner.runId), places: placesOf(this.#environment()), tool, input }),
      note: (owner, record) => recordPermission(this.#db, owner.projectId, owner.assignmentId, record), ...(opts.promptWaitMs === undefined ? {} : { waitMs: opts.promptWaitMs }) });
    this.connections = new ProviderConnections({
      store: this.store, authenticator: opts.authenticator, now: this.#now, rights: this.#rights,
      adapter: (owner, connection) => this.#adapter(owner, connection),
      catalogue: () => this.catalogue(),
      ...(opts.standInProviders === true ? { standInProviders: true } : {}),
    });
  }

  /**
   * The stand-in for one run: in a folder of its own, with its connection's settings folder to read, inside the
   * operating system's boundary under the limits that are in force for its assignment.
   */
  #adapter(owner: Owner, connection: Connection, onToolServer?: (event: ToolServerEvent) => void, timeoutMs = RUN_MS): ProviderAdapter {
    const connectionId = connection.id;
    if (connection.transport === "live") return this.#liveAdapter(owner, connection, timeoutMs);
    const configFolder = join(this.#folder, "config", connectionId);
    mkdirSync(configFolder, { recursive: true });
    const { memoryMb, cpuPercent, processes } = this.#execution.limits({ projectId: owner.projectId, assignmentId: owner.assignmentId }).effective;
    return syntheticAdapter({
      supervisor: this.#execution.supervisor, owner, folder: join(this.#folder, owner.runId), timeoutMs, configFolder,
      boundary: providerBoundary({ limits: { memoryMb, cpuPercent, processes }, reportDir: join(this.#folder, "reports") }),
      onBoundary: (applied) => writeJson(this.#db, boundaryKey(owner.runId), applied),
      ...(onToolServer ? { onToolServer } : {}),
    });
  }

  /** The built-in list with what was last found on this computer laid over it. */
  catalogue(): Catalogue {
    const full = catalogueWith(this.#found);
    if (!this.#realOnly) return full;
    const real = full.providers.filter((p) => (p.kind ?? "standin") !== "standin");
    return { ...full, providers: real, models: full.models.filter((m) => real.some((p) => p.id === m.providerId)) };
  }

  /**
   * Looks for every provider on this computer: is it there, which version, which models. It starts each vendor's program only to ask its version
   * (and Codex how it is signed in), asks Ollama on its local address, and calls no model. Signed-in use only; it changes no connection.
   */
  async discover(): Promise<FoundProvider[]> {
    await this.#readDrives();
    const env = buildChildEnvironment(this.#environment(), { allow: [...NATIVE_BASE_ENV], scrub: [], configDir: null });
    const found = await lookForProviders({ ask: (program, args) => this.#ask(program, args, env), http: this.#ollama, now: this.#now });
    this.#found = found;
    try { this.store.saveFoundProviders(found); } catch { /* what was found is still known until NEXUS stops */ }
    return structuredClone(found);
  }

  /** Whether the owner has a connection of their own: what tells a used installation from a new one. */
  hasOwnConnections(): boolean { return this.store.savedConnections().some((c) => !c.removed); }

  /** Which AI programs are on this computer, by their files alone (providers/installed.ts). Nothing is started. */
  async installed(folder: string | null): Promise<Installed[]> { return installedPrograms(this.#environment(), folder, await this.#readDrives()); }

  /** Which places are this computer's own, asked of Windows before anything is looked for (the drives can change). */
  async #readDrives(): Promise<Local> {
    const drives = await ownDrives(this.#execution.supervisor, LOOKING);
    return (this.#local = localFiles(drives, this.#environment().SystemDrive ?? "C:"));
  }

  /** The provider of a live connection: the vendor's own program through the launcher this service was given, or Ollama on this computer. */
  #configurations(projectId: string): Configurations {
    const of = (role: "implementer" | "reviewer" | "architect"): string | null => {
      const { id } = this.#chosen(projectId, role);
      const connection = id === null ? undefined : this.find(id)?.connection;
      return connection ? configurationDigest(connection) : null;
    };
    return { implementer: of("implementer"), reviewer: of("reviewer"), architect: of("architect") };
  }

  /** Whether delegating verification would do anything: a command that could run, and a Reviewer or Architect it would give a shell to. */
  #verifiable(projectId: string, assignmentId: string): boolean {
    const a = getAssignment(this.#db, projectId, assignmentId);
    if (!a?.plan) return false;
    const ws = workspaceOfAssignment(this.#db, a);
    return planCommands({ verification: a.plan.verification }, ws).length > 0 && (["reviewer", "architect"] as const).some((role) => {
      const { id } = this.#chosen(projectId, role);
      const connection = id === null ? undefined : this.find(id)?.connection;
      return connection !== undefined && folderFixed(connection);
    });
  }

  /** Whether this run is a Reviewer's or Architect's Claude Code that the owner let run the plan's verification commands. */
  #verifies(owner: Owner, c: Connection): boolean {
    if (owner.role === "implementer" || !folderFixed(c)) return false;
    const now = this.#configurations(owner.projectId);
    const d = verificationDelegation(this.#db, owner.projectId, owner.assignmentId, now);
    const a = d && getAssignment(this.#db, owner.projectId, owner.assignmentId);
    return !!a?.plan && now[owner.role] === configurationDigest(c) && verificationCommands(a.plan.verification ?? [], workspaceOfAssignment(this.#db, a)).length > 0;
  }

  /**
   * What the provider's own program refused (LQ-6). It stays refused. Under a delegation, a command that can be shown whole and was not
   * refused before is left for the Architect, to say how the work goes on without it. Nothing of the request is kept unredacted.
   */
  #noteDenied(owner: Owner, c: Connection, denied: Array<{ tool: string; input: Record<string, unknown> }>): void {
    const d = currentDelegation(this.#db, owner.projectId, owner.assignmentId, configurationDigest(c));
    const known = permissions(this.#db, owner.projectId, owner.assignmentId);
    const here = new Set(known.filter((r) => r.runId === owner.runId).map((r) => r.digest));
    denied.forEach((x, i) => {
      const target = String(x.input.command ?? x.input.file_path ?? x.input.path ?? x.input.pattern ?? x.input.url ?? "");
      const digest = digestOf(target);
      // Asked of NEXUS's desk, or listed twice: it is on record already.
      if (here.has(digest)) return;
      here.add(digest);
      const shown = redactCommand(target);
      const before = known.some((r) => r.scope === "provider" && r.digest === digest) || d?.declined.includes(digest) === true;
      const forArchitect = d !== null && !before && x.tool === "Bash" && !shown.masked && target !== "";
      recordPermission(this.#db, owner.projectId, owner.assignmentId, {
        runId: owner.runId, seq: 1000 + i, at: new Date().toISOString(), tool: x.tool, command: shown.text, masked: shown.masked, digest, scope: "provider",
        script: null, scriptDigest: null, disposition: forArchitect ? "WAITING" : "REFUSED", why: "the provider's own program refused this, and NEXUS cannot allow it",
      });
    });
  }

  #liveAdapter(owner: Owner, c: Connection, timeoutMs: number): ProviderAdapter {
    // The same number the engine reads for the project: what the program is started with is what NEXUS holds it to.
    const project = new ProjectRegistry(this.#db).getProject(owner.projectId);
    const maxTurns = (project ? effectivePolicy(this.#db, project).maxTurnsPerRun : null) ?? undefined;
    if (c.adapterId === "ollama") return ollamaAdapter({ http: this.#ollama, ...(maxTurns === undefined ? {} : { maxTurns }), ...(c.billingAllowed.includes("usage-credits") ? { remoteBilling: "usage-credits" as const } : {}) });
    const started = this.#launcher ?? supervisorLauncher({ supervisor: this.#execution.supervisor, owner, program: this.#findProgram });
    // In a folder the owner selected, the program keeps its temporary files inside that folder.
    const host = this.#execution.host;
    const launcher = host.isSelected(owner.projectId) ? launchInProject(started, () => host.prepareStorage(owner.projectId)!, owner.runId) : started;
    if (c.adapterId === "codex") {
      return codexAdapter({
        launcher, rightsProblem: () => this.connections.rightsProblem(), connection: c, role: owner.role, envSource: this.#environment, timeoutMs,
        rulesProblem: async (env, root) => codexRulesProblem(env, root),
        workspaceRoot: this.#execution.host.workspaceOf(owner.projectId) ?? join(this.#folder, owner.runId), ask: (args, env) => this.#ask("codex", args, env),
      });
    }
    const folder = join(this.#folder, owner.runId);
    mkdirSync(folder, { recursive: true });
    // Only a delegated assignment's Implementer is started differently; what the program does otherwise is left as it was.
    const verifies = this.#verifies(owner, c);
    const fixFolder = verifies || (folderFixed(c) && owner.role === "implementer" && currentDelegation(this.#db, owner.projectId, owner.assignmentId, configurationDigest(c)) !== null);
    // Judged under the delegation only where the settings the program starts with do not undo it.
    const startedIn = this.#execution.host.workspaceOf(owner.projectId) ?? folder;
    if (fixFolder && !movesFolder(startedIn, placesOf(this.#environment()))) this.#fixed.add(owner.runId);
    return claudeNativeAdapter({
      fixFolder, verifies,
      launcher, rightsProblem: () => this.connections.rightsProblem(), connection: c, role: owner.role, workspaceRoot: this.#execution.host.workspaceOf(owner.projectId) ?? folder,
      envSource: this.#environment, limits: NATIVE_STREAM_LIMITS, maxTurns, maxBudgetUsd: Math.min(5, c.limits?.maxCostUsdEstimate ?? 5), timeoutMs,
      ...(nativeAsks(c) || verifies ? { prompts: (signal: AbortSignal, lifetimeMs: number) => this.#openPrompts(owner, c, folder, signal, lifetimeMs) } : {}),
      ...(c.billingAllowed.includes("subscription") ? { noKeyMeans: "subscription" as const } : {}),
    });
  }

  /**
   * For one run in a mode that asks: NEXUS's loopback tool server with the one tool `approve`, and the MCP configuration that
   * names it. The token is in the program's environment, not in the file. A connection check gets the same tool, which
   * refuses everything. Closing revokes the token, stops the server and removes the file.
   */
  #openPrompts(owner: Owner, c: Connection, folder: string, signal: AbortSignal, lifetimeMs: number): Promise<RunPrompts> {
    const isRun = owner.projectId !== "connection-check";
    return openRunPrompts({ desk: this.prompts, owner, connection: c, folder, signal, lifetimeMs, answers: isRun, onEvent: (event) => { if (isRun) this.store.noteToken(owner.runId, event); } });
  }

  /** The owner leaves an assignment unattended, or comes back to it (NXR-1). Leaving refuses what already waits. */
  setUnattended(projectId: string, assignmentId: string, on: boolean): void {
    saveUnattended(this.#db, projectId, assignmentId, on);
    if (on) this.prompts.refuseWaiting(projectId, assignmentId);
  }

  /** The Implementer's provider as it is now, as a delegation is judged against it (engine.ts). */
  delegationContext(projectId: string): { configuration: string; folderFixed: boolean; places: Places } | null {
    const { id } = this.#chosen(projectId, "implementer");
    const connection = id === null ? undefined : this.find(id)?.connection;
    return connection && nativeAsks(connection) ? { configuration: configurationDigest(connection), folderFixed: folderFixed(connection), places: placesOf(this.#environment()) } : null;
  }

  /** The owner gives an assignment its envelope (NXR-1), for the Implementer's connection as it is now, or takes it back with null. */
  setDelegation(projectId: string, assignmentId: string, grant: { classes: readonly unknown[]; disclosure: unknown; by: string } | null): void {
    if (grant === null) { revokeDelegation(this.#db, projectId, assignmentId); return; }
    const { id } = this.#chosen(projectId, "implementer");
    const connection = id === null ? undefined : this.find(id)?.connection;
    if (!connection || !nativeAsks(connection)) throw new NexusError("INVALID_INPUT", "the Implementer's provider here asks nobody for permission, so there is nothing to delegate");
    const verify = grant.classes.includes("verify");
    if (verify && !this.#verifiable(projectId, assignmentId)) throw new NexusError("INVALID_INPUT", "there is nothing verification would do here: the plan lists no test command that could run, or neither the Reviewer nor the Architect is a Claude Code connection");
    const { reviewer, architect } = this.#configurations(projectId);
    grantDelegation(this.#db, { projectId, assignmentId, configuration: configurationDigest(connection), ...grant, at: new Date().toISOString(), ...(verify ? { verifiers: { reviewer, architect } } : {}) });
  }

  /** The provider prompts that wait for the owner's answer. */
  pendingPrompts(projectId?: string): PendingPrompt[] { return this.prompts.pending(projectId); }
  /** The owner's answer to one of them: "allow" or "deny". Anything else, or a prompt that no longer waits, is an error and allows nothing. */
  answerPrompt(credential: unknown, id: string, verdict: unknown): { answered: string; tool: string } {
    const p = this.prompts.answer(id, verdict, (asked) => { this.connections.answering(credential, asked.connectionId); });
    return { answered: verdict as string, tool: p.tool };
  }

  /** At start-up: runs a previous process left unfinished are marked interrupted. Nothing is started again. */
  recover(): string[] { return this.store.recover(); }
  close(): void { this.store.close(); }

  #findProgram = (env: Readonly<Record<string, string>>, cwd: string, name: "claude" | "codex" = "claude"): string => findProgram(env, cwd, name, readJson<string>(this.#db, locationKey(name)),
    // Before the drives have been read, which lasts only until the first look ends, shares and links to them are still passed over.
    this.#local ?? localFiles(new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZ"), "C:"));

  /** The location the owner named for a vendor's program, or null when NEXUS looks for it. */
  programLocation(providerId: string): string | null {
    const program = PROGRAM_OF[providerId];
    return program === undefined ? null : readJson<string>(this.#db, locationKey(program));
  }

  /**
   * The owner names where a vendor's program is, or clears it. It is which program runs as the owner, so a change takes the password step of a
   * connection change and takes back the consent of every connection to that provider. Returns those connections.
   */
  setProgramLocation(credential: unknown, providerId: unknown, path: unknown, ending: (connectionId: string) => void = () => {}): string[] {
    const program = typeof providerId === "string" ? PROGRAM_OF[providerId] : undefined;
    if (program === undefined) throw new NexusError("INVALID_INPUT", "only a provider that is a program of its own has a location");
    if (typeof path !== "string" || path.length > 500) throw new NexusError("INVALID_INPUT", "give the full path of the program file, or nothing to clear it");
    const wanted = path.trim().replace(/^"(.*)"$/s, "$1");
    if (wanted !== "") {
      const problem = locationProblem(wanted, program);
      if (problem !== null) throw new NexusError("INVALID_INPUT", `that location cannot be used: ${problem}`);
    }
    const before = this.programLocation(providerId as string);
    if ((before ?? "") === wanted) return [];
    const affected = this.all().filter((o) => o.connection.adapterId === providerId && isReal(o.connection)).map((o) => o.connection.id);
    // Requests to run are ended and consent is taken back before the location is written: whatever stops in between, no consent given for one
    // program stands for another. The password step is checked before any of it.
    this.connections.change(credential, "save-connection", `PROGRAM-${program}`, () => {
      for (const id of affected) this.connections.withdraw(credential, this.offered(id).connection, () => ending(id));
    }, () => writeJson(this.#db, locationKey(program), wanted === "" ? null : wanted));
    return affected;
  }

  /**
   * What direct role configuration would save for one role: nothing (the role already is that), or a new connection. The name says the project and
   * the role; the rights and limits are the role's own (role-config.ts).
   */
  planRole(project: { id: string; name: string }, role: unknown, body: Readonly<Record<string, unknown>>, projects: readonly ProjectName[]): { role: Role; unchanged: string | null; draft: Record<string, unknown> | null; previous: string | null } {
    const which = ROLES.find((r) => r === role);
    if (!which) throw new NexusError("INVALID_INPUT", "there is no such role");
    const choice = roleChoice(body);
    const catalogue = this.catalogue();
    const previous = providerRole(this.#db, project.id, which);
    const current = previous === null ? null : this.find(previous)?.connection ?? null;
    const provider = catalogue.providers.find((p) => p.id === choice.providerId);
    if (current && provider && sameChoice(current, provider.adapterId, choice)) return { role: which, unchanged: current.id, draft: null, previous };
    this.assertRoleSettable(project.id);
    const taken = new Set(this.all().map((o) => o.name));
    const base = `${project.name} - ${ROLE_WORD[which]}`.replace(/[\p{Cc}]/gu, " ");
    let name = base.slice(0, 60).trim();
    for (let n = 2; taken.has(name); n += 1) name = `${base.slice(0, 54).trim()} (${n})`;
    const used = current ? this.store.connectionUsage(current.id) : null;
    const allowance = current && used ? {
      reportedCostUsd: used.reportedCostUsd, heldUsd: this.store.heldCost(current.id), unknownCost: (used.unknownCost ?? 0) > 0,
      settled: this.store.settledCosts().some((c) => c.connectionId === current.id), inProgress: this.store.inProgress(current.id),
      madeForARole: this.#madeForARole(current.id), others: this.#otherUsers(current.id, projects, project.id, which),
    } : null;
    return { role: which, unchanged: null, previous, draft: { ...roleDraft({ choice, role: which, name, catalogue, current, allowance }) } };
  }

  /**
   * A role change, in three steps that are each kept whole. The first records what is about to be done, under an id chosen now; the caller ends what
   * was asked to run for the project in the same transaction. The second saves the new connection and retires the old one together, so that a total
   * limit is never on two records that can be used. The third gives the role the new one. Whatever stops in between, settleRoleChanges() finishes the
   * change where the new connection was saved, and drops it, with everything as it was, where it was not.
   */
  beginRoleChange(change: Omit<RoleChange, "connectionId">): RoleChange {
    const begun = { ...change, connectionId: newConnectionId() };
    writeJson(this.#db, roleChangeKey(begun.projectId, begun.role), begun);
    return begun;
  }

  /**
   * The second step. The old connection goes with it where NEXUS made it for a role and no other role uses it: its consent is taken back and it is no
   * longer offered, while its saved versions stay, so what it ran is still told exactly. A connection the owner made is never touched.
   */
  writeRoleConnections(credential: unknown, change: RoleChange, draft: Readonly<Record<string, unknown>>, projects: readonly ProjectName[]): void {
    const old = change.previous;
    const retire = old !== null && this.#madeForARole(old) && this.find(old) !== undefined && this.#otherUsers(old, projects, change.projectId, change.role).length === 0;
    this.store.atomically(() => {
      this.#save(credential, draft, change.connectionId);
      if (retire) this.removeConnection(credential, old);
    });
  }

  /** The third step, also what finishes a change that was cut off. `ended` ends what was asked to run for the project. */
  completeRoleChange(change: RoleChange, ended: (projectId: string) => void): void {
    const { projectId, role, connectionId, previous, consent } = change;
    withTransaction(this.#db, () => {
      if (this.store.savedConnection(connectionId)) {
        writeJson(this.#db, managedKey(connectionId), { projectId, role });
        // Only where the role is still as the change found it: a later choice of the owner's is not written over.
        if (providerRole(this.#db, projectId, role) === previous) {
          const found = this.find(connectionId);
          writeJson(this.#db, consentKey(projectId, role), consent && found ? { ...consent, connectionId, configuration: configurationDigest(found.connection) } : null);
          writeJson(this.#db, roleKey(projectId, role), connectionId);
          if (previous !== connectionId) endDelegations(this.#db, projectId, role);
          ended(projectId);
        }
      }
      this.#db.prepare("DELETE FROM meta WHERE key=?").run(roleChangeKey(projectId, role));
    });
  }

  /** Finishes or drops every role change that did not get to its end: at start-up, and before anything else changes a role. */
  settleRoleChanges(ended: (projectId: string) => void): void {
    for (const { value } of allRows<{ value: string }>(this.#db, "SELECT value FROM meta WHERE key LIKE ?", `${ROLE_CHANGE}%`)) this.completeRoleChange(JSON.parse(value) as RoleChange, ended);
  }

  #madeForARole(connectionId: string): boolean { return readJson(this.#db, managedKey(connectionId)) !== null; }
  /** The roles that use a connection, in the owner's words, leaving out one of them where it is named. */
  #otherUsers(connectionId: string, projects: readonly ProjectName[], projectId?: string, role?: Role): string[] {
    return projects.flatMap((p) => ROLES.filter((r) => providerRole(this.#db, p.id, r) === connectionId && !(p.id === projectId && r === role)).map((r) => `the ${ROLE_WORD[r]} of "${p.name}"`));
  }

  /** Those that come with NEXUS, then those the owner made. */
  /** Every connection this version knows and that was not removed, stand-ins included: for what the record says of past runs. */
  #every(): OfferedConnection[] { return [...OFFERED, ...this.store.savedConnections().map(({ name, about, connection }) => ({ name, about, connection }))]; }
  /**
   * The connections that can be used now. In operational use these are the real ones only: NEXUS's scripted stand-ins, its own two and any the
   * owner saved earlier, are not offered, cannot be chosen for a role and run nothing. They are not deleted: what was recorded with them stays.
   */
  all(): OfferedConnection[] { return this.#realOnly ? this.#every().filter((o) => isReal(o.connection)) : this.#every(); }
  find(id: string): OfferedConnection | undefined { return this.all().find((o) => o.connection.id === id); }
  /** The application as it is used: only real providers and connections are offered, and nothing of the internal test environment can be selected. */
  get realProvidersOnly(): boolean { return this.#realOnly; }
  #known(id: string): OfferedConnection | undefined { return this.#every().find((o) => o.connection.id === id); }

  // Connections of the owner's making.

  /**
   * What saving this would make, and what it would replace. A new one has no id yet, so that the same request always reads
   * the same. Only one the owner made can be changed.
   */
  draft(body: Readonly<Record<string, unknown>>): Drafted & { existing: SavedConnection | null } {
    const id = typeof body.id === "string" && body.id !== "" ? body.id : null;
    const existing = id === null ? null : this.#mine(id);
    const drafted = draftConnection({ ...(body as unknown as ConnectionDraft), id: id ?? "CONN-new" }, this.catalogue(), existing?.connection ?? null);
    if (this.all().some((o) => o.connection.id !== id && o.name === drafted.name)) throw new NexusError("INVALID_INPUT", "another connection has that name");
    return { ...drafted, existing };
  }

  /** `ending` ends what was asked to run on a connection whose configuration this changes; it is called once the change is found allowed, before it is written. */
  saveConnection(credential: unknown, body: Readonly<Record<string, unknown>>, ending?: (connectionId: string) => void): { id: string } { return this.#save(credential, body, newConnectionId(), ending); }

  /** `newId` is what a connection that is new gets; a change to a saved one keeps its own. */
  #save(credential: unknown, body: Readonly<Record<string, unknown>>, newId: string, ending?: (connectionId: string) => void): { id: string } {
    const { name, about, connection, existing } = this.draft(body);
    const id = existing?.connection.id ?? newId;
    if (this.store.runs().some((r) => r.connectionId === id && r.status === "running")) throw new NexusError("RUN_IN_FLIGHT", "a run is using this connection; wait for it, or pause the project first");
    // A new name or description alone leaves the configuration, and so what was asked to run on it, as it was.
    const material = existing !== undefined && existing !== null && configurationDigest(existing.connection) !== configurationDigest({ ...connection, id });
    this.connections.change(credential, "save-connection", id, (by) => {
      if (material) { this.#endDelegationsUsing(id); ending?.(id); }
      this.store.saveConnection({ name, about, connection: { ...connection, id }, by, removed: false });
    });
    this.#asked.delete(id);
    return { id };
  }

  removeConnection(credential: unknown, id: string, ending?: (connectionId: string) => void): void {
    const found = this.#mine(id);
    this.connections.change(credential, "remove-connection", id, (by) => { this.#endDelegationsUsing(id); ending?.(id); this.store.saveConnection({ ...found, by, removed: true }); });
    this.#asked.delete(id);
  }

  #endDelegationsUsing(connectionId: string): void {
    for (const { key } of allRows<{ key: string }>(this.#db, "SELECT key FROM meta WHERE substr(key,1,10)='prov_role:' AND value=?", JSON.stringify(connectionId))) {
      const [, projectId, role] = key.split(":");
      endDelegations(this.#db, projectId!, role as Role);
    }
  }

  #mine(id: string): SavedConnection {
    const found = this.store.savedConnections().find((c) => c.connection.id === id);
    if (!found) throw new NexusError("CONNECTION_NOT_FOUND", "there is no connection of yours with that id");
    return found;
  }
  offered(id: string): OfferedConnection {
    const found = this.find(id);
    if (!found) throw new NexusError("CONNECTION_NOT_FOUND", "there is no such provider connection");
    return structuredClone(found) as OfferedConnection;
  }

  // The engine.

  /** The agents to register: a role set to a connection goes to the provider, any other stays as it was. */
  route(agents: AgentAdapter[]): AgentAdapter[] {
    return agents.map((inner) => {
      const provider = providerAgent({
        agentId: inner.agentId, role: inner.role, connections: this.connections, store: this.store, host: this.#execution.host, timeoutMs: RUN_MS,
        timeoutFor: (c) => (nativeAsks(c) ? ASKING_RUN_MS : RUN_MS),
        connection: (req) => this.offered(providerRole(this.#db, req.projectId, inner.role) ?? "").connection,
        changes: {
          load: (key) => readJson<ChangeRecord>(this.#db, `prov_changes:${key}`),
          save: (key, record) => writeJson(this.#db, `prov_changes:${key}`, record),
        },
        running: this.#running,
        effort: (runId) => {
          const decided = runEffort(this.#db, runId);
          return decided ? { applied: decided.applied, refused: decided.status === "refused" ? decided.rationale.join("; ") : null } : undefined;
        },
        projectBudget: (projectId) => readProjectSettings(this.#db, projectId).budgetUsd,
        // A question is on record only once the engine has closed its run as blocked: a discarded run asked nobody.
        recorded: (runId) => getRow(this.#db, "SELECT 1 FROM agent_runs WHERE id=? AND status='blocked'", runId) !== undefined,
        noteUnsettled: (runId, files) => writeJson(this.#db, unsettledKey(runId), files),
        noteFiles: (runId, files) => writeJson(this.#db, FILES_KEY(runId), files),
        noteActivity: (runId, activity) => writeJson(this.#db, activityKey(runId), activity),
        conversations: {
          held: (req, as) => { const kept = readJson<{ as: string; id: string; told?: string[] }>(this.#db, conversationKey(req.projectId, req.assignmentId, req.role)); return kept?.as === as ? { id: kept.id, told: kept.told ?? [] } : undefined; },
          forget: (req) => { this.#db.prepare("DELETE FROM meta WHERE key=?").run(conversationKey(req.projectId, req.assignmentId, req.role)); },
          refused: (req, as) => { const kept = readJson<{ as: string; chars: number }>(this.#db, refusedKey(req.projectId, req.assignmentId, req.role)); return kept?.as === as ? kept.chars : undefined; },
          noteRefused: (req, as, chars) => { writeJson(this.#db, refusedKey(req.projectId, req.assignmentId, req.role), { as, chars }); },
          keep: (req, as, id, continued, told) => { writeJson(this.#db, conversationKey(req.projectId, req.assignmentId, req.role), { as, id, told }); writeJson(this.#db, continuedKey(req.runId), continued); },
        },
        noteLeft: (projectId, assignmentId, files) => writeJson(this.#db, leftKey(projectId, assignmentId), [...new Set([...(readJson<string[]>(this.#db, leftKey(projectId, assignmentId)) ?? []), ...files])].slice(0, 500)),
        artifactFolders: (projectId) => readJson<string[]>(this.#db, artifactsKey(projectId)) ?? [],
        unattended: (projectId, assignmentId) => isUnattended(this.#db, projectId, assignmentId),
        delegated: (projectId, assignmentId, configuration) => {
          const d = currentDelegation(this.#db, projectId, assignmentId, configuration);
          return d ? { commands: d.commands.map((c) => c.text), forms: d.classes.filter((f) => f !== "verify").map((f) => FORM_NAMES[f]) } : undefined;
        },
        verifies: (owner, connection) => this.#verifies(owner, connection),
        noteDenied: (owner, connection, denied) => this.#noteDenied(owner, connection, denied),
        leftBy: (runId) => readJson<string>(this.#db, `workspace_after:${runId}`),
        lessRemoved: (projectId, digest) => this.#lessRemoved(projectId, digest),
        blueprint: (projectId) => { const chosen = readBlueprint(this.#db, projectId); return chosen === null ? null : readBlueprintDocs(chosen); },
        adapter: (owner, onToolServer, connection, timeoutMs) => this.#adapter(owner, connection, onToolServer, timeoutMs),
      });
      return {
        agentId: inner.agentId, role: inner.role, kind: inner.kind,
        run: async (req) => {
          const chosen = this.#chosen(req.projectId, inner.role);
          // A connection that was removed is no connection (U1): nothing is started for it, in a demonstration either, and no attempt is used up.
          if (chosen.lost !== null) return { status: "blocked", turns: 0, unattempted: true, reason: `ROLE_NOT_CONFIGURED: ${this.#lostWords(inner.role, chosen.lost)}` };
          if (chosen.id !== null) return provider.run(req);
          // Operational use: a role nobody configured is not quietly played by a script. Nothing is started, and no attempt is used up.
          if (this.#operational) return { status: "blocked", turns: 0, unattempted: true, reason: `ROLE_NOT_CONFIGURED: ${roleNotConfigured(inner.role)}` };
          const answer = await inner.run(req);
          if (inner.role === "implementer" && (answer as { status?: unknown } | null | undefined)?.status === "completed") await this.#noteWorkspace(req);
          return answer;
        },
      };
    });
  }

  /** The workspace as another agent's Implementer run left it: what a provider's review of that candidate must be of. */
  async #noteWorkspace(req: AgentRequest): Promise<void> {
    try {
      if (this.#execution.host.workspaceOf(req.projectId) === null) return;
      writeJson(this.#db, `workspace_after:${req.runId}`, await this.#execution.host.workspaceDigest(req.projectId));
    } catch { /* what cannot be read is not noted, and a provider's review of that candidate is then refused */ }
  }

  /** Why a run of this role may not use its connection now, or null. */
  /** Records the owner's choice of a chargeable connection for a role, as the connection is now. */
  recordConsent(projectId: string, role: Role, connectionId: string, decision: { at: string; by: string; assurance: string }): void {
    writeJson(this.#db, consentKey(projectId, role), { ...decision, connectionId, configuration: configurationDigest(this.offered(connectionId).connection) });
  }

  /**
   * Whether the project's workspace holds exactly what this provider run left: the digest NEXUS took of the whole workspace when the run
   * ended, against the workspace as it is. Only for a run of this project that completed and has a digest on record; anything else, and a
   * workspace that cannot be read, is "no". Remembered for a few seconds for the page's regular reading; `fresh` looks now.
   */
  workspaceAsLeftBy(projectId: string, runId: string, fresh = false): boolean {
    const key = `${projectId}/${runId}`;
    const held = this.#leftAs.get(key);
    const now = Date.now();
    if (!fresh && held && now - held.at < 5_000) return held.same;
    const run = this.store.run(runId);
    const folder = this.#execution.host.workspaceOf(projectId);
    let same = false;
    if (run && run.projectId === projectId && run.status === "completed" && run.workspaceDigest && folder !== null) {
      try { const now = digestTree(folder); same = now === run.workspaceDigest || now === this.#lessRemoved(projectId, run.workspaceDigest); } catch { same = false; }
    }
    this.#leftAs.set(key, { at: now, same });
    return same;
  }
  #leftAs = new Map<string, { at: number; same: boolean }>();

  /** A folder's digest after the generated files the owner had removed since, where it was still as recorded when they were. */
  #lessRemoved(projectId: string, digest: string): string {
    let at = digest;
    for (let i = 0; i < 20; i++) {
      const next = readJson<string>(this.#db, rebasedKey(projectId, at));
      if (next === null || next === undefined || next === at) break;
      at = next;
    }
    return at;
  }

  /** What is kept of a run's tools (RunActivity), or null: a run of an earlier version has none. */
  activity(runId: string): RunActivity | null { return readJson<RunActivity>(this.#db, activityKey(runId)); }

  folderOf(projectId: string): string | null { return this.#execution.host.workspaceOf(projectId); }

  /** Files outside the plan that did not exist before this assignment's runs made them, and are there now. */
  leftovers(projectId: string, assignmentId: string): Array<{ path: string; sha256: string }> {
    const record = readJson<ChangeRecord>(this.#db, `prov_changes:${projectId}/${assignmentId}`);
    const folder = this.#execution.host.workspaceOf(projectId);
    // Both lists hold only what did not exist before the run that left it.
    const made = [...new Set([...Object.entries(record?.outside ?? {}).filter(([, before]) => before === null).map(([path]) => path), ...(readJson<string[]>(this.#db, leftKey(projectId, assignmentId)) ?? [])])].sort();
    return folder === null || made.length === 0 ? [] : presentFiles(folder, made);
  }

  /**
   * The owner has the named leftovers removed: exactly those, each holding what the owner was shown. A run whose folder was still as
   * it left it stays judged as it was, so that its finished work can still be used.
   */
  removeLeftovers(credential: unknown, projectId: string, assignmentId: string, request: unknown): Removal {
    const owner = this.connections.authorising(credential, "remove-generated-files", assignmentId);
    if (this.#execution.host.workspaceOf(projectId) === null) throw new NexusError("INVALID_INPUT", "no project folder is registered");
    const state = getRow<{ state: string }>(this.#db, "SELECT state FROM assignments WHERE project_id=? AND id=?", projectId, assignmentId)?.state;
    const running = this.store.runs().some((r) => r.projectId === projectId && r.status === "running");
    if ((state !== "BLOCKED" && state !== "PAUSED") || running) throw new NexusError("ILLEGAL_TRANSITION", "generated files are removed only from an assignment that waits, while no run of the project is going");
    const offered = this.leftovers(projectId, assignmentId);
    const files = removalRequest(request);
    if (!files.every((f) => offered.some((o) => o.path === f.path && o.sha256 === f.sha256))) {
      throw new NexusError("INVALID_INPUT", "only the generated files that are offered, as they are now, can be removed: look again");
    }
    const folder = this.#execution.host.workspaceOf(projectId)!;
    const digest = (): string | null => { try { return digestTree(folder); } catch { return null; } };
    const before = digest();
    const done = removeArtifacts(folder, files);
    const key = `prov_changes:${projectId}/${assignmentId}`;
    const record = readJson<ChangeRecord>(this.#db, key);
    const gone = new Set(done.removed.map((f) => f.path));
    if (record) writeJson(this.#db, key, { ...record, outside: Object.fromEntries(Object.entries(record.outside).filter(([path]) => !gone.has(path))) });
    const log = removedKey(projectId, assignmentId);
    writeJson(this.#db, log, [...(readJson<unknown[]>(this.#db, log) ?? []), ...done.removed.map((f) => ({ ...f, at: new Date(this.#now()).toISOString(), by: owner.id }))]);
    const left = leftKey(projectId, assignmentId);
    writeJson(this.#db, left, (readJson<string[]>(this.#db, left) ?? []).filter((path) => !gone.has(path)));
    const after = digest();
    // Only a folder that was exactly as `before` is now `after`: what a run recorded as `before` still means the same files.
    if (before !== null && after !== null && before !== after) writeJson(this.#db, rebasedKey(projectId, before), after);
    this.#leftAs.clear();
    return done;
  }

  /** Whether what is left of a money limit, the connection's or the project's, is all held by work that has not ended. */
  heldBack(projectId: string, connectionId: string): boolean {
    const held = (limit: number | undefined, spent: () => number, beside: () => number): boolean => {
      if (limit === undefined) return false;
      const used = spent();
      return used < limit && used + beside() >= limit;
    };
    return held(this.find(connectionId)?.connection.limits?.maxTotalCostUsdEstimate, () => this.store.connectionUsage(connectionId).reportedCostUsd, () => this.store.heldCost(connectionId))
      || held(readProjectSettings(this.#db, projectId).budgetUsd, () => this.store.projectCost(projectId).reportedCostUsd, () => this.store.heldProjectCost(projectId));
  }

  /** Where what `blocker` names is put right: the role, its consent, its connection or the project. */
  fixFor(projectId: string, role: Role, connectionId: string): Fix {
    const found = this.find(connectionId);
    if (!found) return { open: "role", how: `Choose a connection for the ${role}.` };
    if (this.#execution.host.workspaceOf(projectId) === null) return { open: "project", how: "Give this project a workspace in its settings." };
    // In the order `blocker` reports them. The role's own settings do not record the decision for a connection it already has: Providers does.
    if (this.#chargeUndecided(projectId, role, found.connection)) return { open: "connection", how: `Under Providers, "Advanced: assign a saved connection", assign it to the ${role} again.` };
    const unmet = this.connections.explain(found.connection).steps.filter((s) => !s.passed);
    if (unmet.length === 0) return { open: "role", how: `Set the ${role} to this connection again.` };
    return unmet.every((s) => s.gate === "owner-approval" || s.gate === "live-authorisation")
      ? { open: "consent", how: `Give your consent to the ${role}'s connection.` }
      : { open: "connection", how: `Put the connection "${found.name}" right.` };
  }

  /** Whether the connection could be charged and no choice of the owner's is recorded for this role using it as it is now. */
  #chargeUndecided(projectId: string, role: Role, connection: Connection): boolean {
    if (!chargeableConnection(connection)) return false;
    const row = getRow<{ value: string }>(this.#db, "SELECT value FROM meta WHERE key=?", consentKey(projectId, role));
    const held = row ? JSON.parse(row.value) as { connectionId: string; configuration: string } | null : null;
    return held?.connectionId !== connection.id || held.configuration !== configurationDigest(connection);
  }

  blocker(projectId: string, role: Role, connectionId: string): string | null {
    const found = this.find(connectionId);
    // Removed, or not known to this version: the role is unconfigured (U1), and says so in the same words wherever it is said.
    if (!found) return this.#lostWords(role, connectionId);
    if (this.#execution.host.workspaceOf(projectId) === null) return `a provider run needs a workspace, and this project has none`;
    if (this.#chargeUndecided(projectId, role, found.connection)) {
      return `the ${role}'s provider connection "${found.name}" could be charged (${found.connection.billingAllowed.join(", ")}) and no decision of yours is recorded for it as it is now: set the role to it again to make that decision`;
    }
    const unmet = this.connections.explain(found.connection).steps.filter((s) => !s.passed);
    return unmet.length === 0 ? null
      : `the ${role}'s provider connection "${found.name}" is not ready (${unmet.map((s) => `${s.title.toLowerCase()}: ${s.detail}`).join("; ")}): see ${this.#operational ? "Providers" : "Provider runs"}`;
  }

  /** The record of what a run was made with, beside the engine's own record of it. Insert only, as for every run. */
  recordConfiguration(info: RunInfo, connectionId: string): void {
    const { name, connection } = this.offered(connectionId);
    const catalogue = this.catalogue();
    const effort = connectionEffort({
      connection, role: info.role, task: { step: info.step, texts: info.task?.texts ?? [], context: info.task?.context ?? [], cycle: info.task?.cycle ?? 0 },
      settings: effortSettings(this.#db, info.projectId), grant: effortGrant(this.#db, info.projectId, info.assignmentId)?.level ?? null,
      catalogue,
    });
    // What the run is set up with, by its real name (NEXUS-15C, F8): the provider of the connection, the model it names, and what the connection
    // was approved to be paid from. This is CONFIGURATION: whether the program started, and whether a model was called, is in the run's own record.
    const real = connection.transport !== "synthetic";
    const provider = catalogue.providers.find((p) => p.adapterId === connection.adapterId);
    const model = modelOf(connection, catalogue);
    const billing: RunConfig["billing"] = real ? WORKSPACE_BILLING[connection.billingAllowed[0] ?? "unknown"] ?? "unknown" : "local";
    const providerId = real ? provider?.id ?? connection.adapterId : STANDIN_PROVIDER_ID;
    recordEffort(this.#db, info.runId, { ...effort, role: info.role, step: info.step, providerId, modelId: connection.model, at: this.#now(), via: "program", observed: null });
    const record: RunConfig = {
      role: info.role, providerId, providerName: real ? provider?.name ?? connection.adapterId : STANDIN_PROVIDER_NAME, connectionId, connectionName: name,
      modelId: connection.model, modelName: real ? model?.name ?? connection.model : connection.model, effort: effort.applied, billing, units: UNITS[billing],
      providerRun: real ? "live" : "synthetic", modelSource: model ? modelSource(model) : "manual",
    };
    this.#db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(`run_config:${info.runId}`, JSON.stringify(record)); // the key workspace/limits.ts reads
  }

  // The owner.

  /** One check at a time: each starts the stand-in program. */
  async check(id: string, acceptCharges = false): Promise<CheckedFacts> {
    const { connection } = this.offered(id);
    if (chargeableConnection(connection) && !acceptCharges) throw new NexusError("INVALID_INPUT", "a check of this connection may be charged: say that you accept that to run it");
    if (this.#checking) throw new NexusError("RUN_IN_FLIGHT", "a connection check is already running");
    const stop = new AbortController();
    const running = this.connections.check(connection, stop.signal);
    this.#checking = { stop, ended: running.catch(() => undefined) };
    try { return await running; }
    finally { this.#checking = null; }
  }

  /**
   * The emergency halt: a check in flight is told at once, and the answer comes when its program has ended. A check belongs
   * to no project and no session, so nothing else stops it.
   */
  async halt(): Promise<void> {
    const check = this.#checking;
    check?.stop.abort("emergency halt");
    await check?.ended;
  }

  requestApproval(credential: unknown, id: string, days: unknown, acknowledgement?: unknown): { configuration: string; expiresAt: string } {
    const { connection } = this.offered(id);
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 31) throw new NexusError("INVALID_INPUT", "an approval is for 1 to 31 whole days");
    const now = Date.parse(this.#now());
    const expiresAt = new Date(now + days * DAY_MS).toISOString();
    const { token, configuration } = this.connections.requestApproval(credential, connection, expiresAt, acknowledgement);
    this.#asked.set(id, { token, configuration, expiresAt, until: now + CONFIRM_MS });
    return { configuration, expiresAt };
  }

  /** What is waiting to be confirmed for a connection, if anything. */
  pending(id: string): { configuration: string; expiresAt: string } | null {
    const asked = this.#asked.get(id);
    if (!asked || asked.until <= Date.parse(this.#now())) return null;
    return { configuration: asked.configuration, expiresAt: asked.expiresAt };
  }

  confirmApproval(credential: unknown, id: string, configuration: unknown): { approvalId: string } {
    const { connection } = this.offered(id);
    const asked = this.#asked.get(id);
    // A token that does not fit is passed on as none, so that the refusal is recorded like any other.
    const done = this.connections.confirmApproval(credential, connection, asked && asked.configuration === configuration ? asked.token : "");
    this.#asked.delete(id);
    return done;
  }

  /** The owner's consent in one act: acceptance of the risks, approval of this configuration, and how many runs until when (NEXUS-15). */
  consent(credential: unknown, id: string, input: { acknowledgement?: unknown; runs?: unknown; days?: unknown }): { approvalId: string; runsLeft: number | null; expiresAt: string } {
    const done = this.connections.consent(credential, this.offered(id).connection, input);
    this.#asked.delete(id);
    return done;
  }
  withdrawConsent(credential: unknown, id: string, ending?: (connectionId: string) => void): { stopped: number } { const done = this.connections.withdraw(credential, this.offered(id).connection, () => ending?.(id)); this.#asked.delete(id); return done; }

  authoriseLive(credential: unknown, id: string, runs: unknown, hours: unknown): { runsLeft: number | null; expiresAt: string } {
    const { runsLeft, expiresAt } = this.connections.authoriseLive(credential, this.offered(id).connection, runs, hours);
    return { runsLeft, expiresAt };
  }

  reconcile(credential: unknown, entry: Parameters<ProviderConnections["reconcile"]>[1]): void {
    this.connections.reconcile(credential, entry);
  }

  revoke(credential: unknown, id: string, approvalId: string, ending?: (connectionId: string) => void): void {
    this.connections.revoke(credential, this.offered(id).connection, approvalId, "revoked by the owner", () => ending?.(id));
  }

  /** Sets a role of a project to a connection, or back to its execution adapter. */
  setRole(projectId: string, role: unknown, connectionId: string | null): void {
    const which = ROLES.find((r) => r === role);
    if (!which) throw new NexusError("INVALID_INPUT", "there is no such role");
    if (connectionId !== null) this.offered(connectionId);
    this.assertRoleSettable(projectId, connectionId !== null);
    writeJson(this.#db, consentKey(projectId, which), null); // a choice made for what was there before is not one of this
    if (providerRole(this.#db, projectId, which) !== connectionId) endDelegations(this.#db, projectId, which);
    writeJson(this.#db, roleKey(projectId, which), connectionId);
  }

  assertRoleSettable(projectId: string, needsWorkspace = true): void {
    if (this.#execution.host.activeSessions({ projectId }).length > 0) throw new NexusError("RUN_IN_FLIGHT", "a run is using these settings; wait for it, or pause the project first");
    if (needsWorkspace && this.#execution.host.workspaceOf(projectId) === null) throw new NexusError("WORKSPACE_REQUIRED", "a provider run needs a workspace: give the project one first");
  }

  // Reading.

  /** What the setup guide is told of each connection: whether the readiness model lets it be used, and if not, what is missing. */
  forSetup(): { name: string; ready: boolean; detail: string }[] {
    return this.all().map(({ name, connection }) => {
      const { ready, summary, steps } = this.connections.explain(connection);
      const missing = steps.filter((s) => !s.passed).map((s) => s.title.charAt(0).toLowerCase() + s.title.slice(1)); // only the first letter: a title can hold a name
      return { name, ready, detail: `${isReal(connection) ? "The vendor's own program." : "SYNTHETIC stand-in."} ${summary}${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}` };
    });
  }

  /**
   * The connection a role runs through. `id` is null when none is chosen, and also when the one chosen cannot be found any more (removed, or not
   * known to this version): such a role is unconfigured, everywhere (U1). `lost` then names what was chosen. What is stored is left as it is.
   */
  #chosen(projectId: string, role: Role): { id: string | null; lost: string | null } {
    const id = providerRole(this.#db, projectId, role);
    return id === null ? { id: null, lost: null } : this.find(id) ? { id, lost: null } : { id: null, lost: id };
  }
  get #where(): string { return this.#operational ? "Providers" : "Provider runs"; }
  /** Whether this is one of the scripted stand-ins that exist but are not offered here: not removed by the owner, and said so. */
  #retired(id: string): boolean { return this.find(id) === undefined && this.#known(id) !== undefined; }
  #lostWords(role: Role, lost: string | null): string { return lost !== null && this.#retired(lost) ? roleOnStandIn(role, lost, this.#where) : roleNotConfigured(role, lost, this.#where); }
  /** The roles of a project still set to a scripted stand-in that is not offered here. */
  standInRoles(projectId: string): Role[] { return ROLES.filter((r) => { const lost = this.#chosen(projectId, r).lost; return lost !== null && this.#retired(lost); }); }

  roles(projectId: string): Record<Role, string | null> {
    return { architect: this.#chosen(projectId, "architect").id, implementer: this.#chosen(projectId, "implementer").id, reviewer: this.#chosen(projectId, "reviewer").id };
  }
  /** The roles whose chosen connection is not there any more, with what was chosen. */
  lostRoles(projectId: string): Partial<Record<Role, string>> {
    return Object.fromEntries(ROLES.map((role) => [role, this.#chosen(projectId, role).lost]).filter(([, lost]) => lost !== null)) as Partial<Record<Role, string>>;
  }

  describe(projects: readonly ProjectName[], projectId: string | null): ProvidersModel {
    const project = projects.find((p) => p.id === projectId);
    if (projectId !== null && !project) throw new NexusError("PROJECT_NOT_FOUND", "project not found");
    return {
      enabled: true, operational: this.#operational, note: this.#operational ? OPERATIONAL_NOTE : this.all().some((o) => isReal(o.connection)) ? REAL_NOTE : STANDIN_NOTE, example: STANDIN_EXAMPLE, unsettledCosts: this.store.unknownCosts(), settledCosts: this.store.settledCosts(),
      standardMode: standardDisclosureView(),
      states: SUPPORT_STATES.map((state) => ({ state, meaning: STATE_MEANINGS[state] })),
      matrix: providerMatrix(), parts: NEXUS_PARTS,
      connections: this.all().map((o) => this.#connection(o, projects)),
      catalogue: {
        providers: this.catalogue().providers.map(({ id, name, adapterId, transport, signIn, unavailable, kind, open, permissionModes, standardNote, modelListing }) => {
          const seen = this.#found.find((x) => x.providerId === id);
          const definition = this.catalogue().providers.find((p) => p.id === id)!;
          const made = this.all().filter((o) => o.connection.adapterId === adapterId && isReal(o.connection)).length;
          const stands = (kind ?? "standin") === "standin" ? { state: "available" as const, detail: "NEXUS's own scripted stand-in. No model." } : providerState(definition, seen, made);
          return { state: stands.state, stateDetail: stands.detail, id, name, adapterId, transport, signIn, unavailable, kind: kind ?? "standin", anyModel: open !== undefined, efforts: open?.efforts ?? [], permissionModes: permissionModes ?? null,
            standardNote: standardNote ?? [], modelListing: modelListing ?? null,
            found: seen ? { at: seen.at, installed: seen.installed, version: seen.version, note: seen.note } : null,
            program: PROGRAM_OF[id] === undefined ? null : { location: this.programLocation(id) } };
        }),
        models: this.catalogue().models.map((m) => ({ providerId: m.providerId, id: m.id, name: m.name, efforts: m.efforts, billing: m.billing, chargeable: m.chargeable, source: modelSource(m) })),
        tools: TOOL_NAMES,
        uses: USE_DEFAULTS,
        notImplemented: NOT_IMPLEMENTED_PROVIDERS,
      },
      project: project ? this.#project(project) : null,
    };
  }

  #connection(offered: OfferedConnection, projects: readonly ProjectName[]): ConnectionModel {
    const { name, about, connection } = offered;
    const configuration = configurationDigest(connection);
    const readiness = this.connections.explain(connection);
    const approvals = this.#approvals(connection.id);
    const now = Date.parse(this.#now());
    const usedBy = projects.flatMap((p) => ROLES.filter((role) => providerRole(this.#db, p.id, role) === connection.id).map((role) => ({ projectId: p.id, project: p.name, role })));
    const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
    const approval = approvals.find((a) => !a.revoked && a.configuration === configuration && stillRuns(a.expiresAt, this.#now())) ?? null;
    const pending = this.pending(connection.id);
    const acknowledgement: ConnectionModel["acknowledgement"] = connection.execution !== "native" ? { status: "not-applicable", text: "Not a Standard Mode connection." }
      : connection.riskDisclosure !== standardDisclosureDigest() ? { status: "out-of-date", text: "This connection was made against an earlier Standard Mode disclosure. Save it again, then read and accept the current one." }
      : approval ? { status: "accepted", text: `You accepted the Standard Mode risks for exactly this configuration when you approved it (${approval.approvedAt.slice(0, 10)}).` }
      : pending ? { status: "awaiting-confirmation", text: "You typed the acceptance. It takes effect when you confirm the approval." }
      : { status: "not-accepted", text: "You have not accepted the Standard Mode risks for this configuration. Read and accept them below, where you give your consent." };
    const held = connection.transport === "live" ? this.connections.admissions.held(connection.id) : null;
    const consent: ConnectionModel["consent"] = held === null ? null
      : { runsLeft: held.runsLeft, expiresAt: held.expiresAt, holds: held.configuration === configuration && (held.runsLeft === null || held.runsLeft > 0) && stillRuns(held.expiresAt, this.#now()) };
    return {
      consent, inFlight: this.connections.inFlight(connection.id),
      id: connection.id, name, about, synthetic: connection.transport === "synthetic", configuration, values: structuredClone(connection), readiness,
      approval, acknowledgement,
      approvals: approvals.slice(0, SHOWN_HISTORY).map(({ by: _by, ...a }) => a),
      pending,
      decisions: this.store.decisions(connection.id).slice(-SHOWN_HISTORY).reverse(),
      usedBy,
      editable: !OFFERED.some((o) => o.connection.id === connection.id),
      compatibility: compatibility(connection, this.catalogue()),
      usage: this.store.connectionUsage(connection.id),
      usable: readiness.ready
        ? ["Roles set to it run with it.", "Roles not set to a connection work as before."]
        : [
          ...usedBy.map((u) => `${cap(u.role)} of "${u.project}" does not run until this connection is ready, and nothing else runs in its place.`),
          "Roles not set to this connection work as before.",
          "Reading, exporting, your decisions, pausing and the emergency halt do not depend on it.",
        ],
    };
  }

  /** Newest first. */
  #approvals(connectionId: string): Array<ApprovalView & { by: string }> {
    return this.store.approvals(connectionId).reverse();
  }

  /**
   * What made a recorded run. Read from the record alone, and independently of what this start of NEXUS offers: a stand-in that is no longer
   * offered is still a stand-in, and a connection nobody can find is not taken for a real provider. In order:
   * 1. the connection's own record (one this version knows, or the last saved version of one the owner made, removed or not): its transport;
   * 2. failing that, the run's own record: a row that only a vendor's own program writes (its start-up, or a tool use) shows a real program;
   * 3. failing both: unresolved. Nothing is assumed.
   */
  originOf(run: { runId: string; connectionId: string }): RunOrigin {
    const connection = (this.#known(run.connectionId) ?? this.store.savedConnection(run.connectionId))?.connection;
    if (connection !== undefined) return isReal(connection) ? "real" : "synthetic";
    return this.store.calls(run.runId).some((c) => c.tool === "run" && (c.code.startsWith("native-context:") || c.code.startsWith("native:"))) ? "real" : "unresolved";
  }
  /** How a project's recorded runs were made, taken together: every run, not only those listed. */
  executionOf(projectId: string): ExecutionSummary { return this.#summary(this.store.runs({ projectId })); }
  #summary(runs: readonly RunRecord[]): ExecutionSummary {
    const origins = runs.map((r) => this.originOf(r));
    return summariseExecution(origins, runs.filter((_, i) => origins[i] === "real").map((r) => this.#liveKind(r)));
  }
  /**
   * What the record shows of one run on a real provider connection: the class the evidence record keeps for it, from the same rows. The
   * request row is written before the adapter starts anything, so it alone shows no execution (a START_REFUSED follows it too); a start-up
   * row (hook, plug-in, setting) is written before any model is asked; a tool row comes only from a model's answer. A run that has ended
   * is not written to again, so its class is kept.
   */
  #liveKind(r: RunRecord): LiveRunKind {
    const kept = this.#kinds.get(r.runId);
    if (kept !== undefined) return kept;
    const own = this.store.calls(r.runId).filter((c) => c.tool === "run");
    const usageTokens = r.usage && r.usage.reports > 0 ? r.usage.inputTokens + r.usage.outputTokens : 0;
    const kind = classifyLiveRun({ asked: this.store.asked(r.runId), status: r.status, code: r.code, turns: r.turns, usageTokens,
      startupReported: own.some((c) => c.code.startsWith("native-context:")), toolReported: own.some((c) => c.code.startsWith("native:")) });
    if (r.endedAt !== null) this.#kinds.set(r.runId, kind);
    return kind;
  }
  #kinds = new Map<string, LiveRunKind>();

  #project(p: ProjectName): ProviderProjectModel {
    const runs = this.store.runs({ projectId: p.id });
    return {
      execution: this.#summary(runs),
      id: p.id, name: p.name, workspace: this.#execution.host.workspaceOf(p.id) !== null, roles: this.roles(p.id), lostRoles: this.lostRoles(p.id), standInRoles: this.standInRoles(p.id),
      usage: this.store.usage(p.id), runs: runs.slice(-SHOWN_RUNS).reverse().map((r) => ({ ...r, origin: this.originOf(r) })), earlierRuns: Math.max(0, runs.length - SHOWN_RUNS),
    };
  }

  runDetail(runId: string): RunDetail {
    const run = this.store.run(runId);
    if (!run) throw new NexusError("RUN_NOT_FOUND", "there is no such provider run");
    return {
      run, calls: this.store.calls(runId).slice(-SHOWN_CALLS),
      tokenEvents: this.store.tokenEvents(runId).slice(-SHOWN_EVENTS).map(({ type, reason, at }) => ({ type, reason, at })),
      boundary: readJson<AppliedBoundary>(this.#db, boundaryKey(runId)) ?? null,
      effort: runEffort(this.#db, runId),
      unsettled: readJson<string[]>(this.#db, unsettledKey(runId)) ?? [],
      activity: this.activity(runId),
      continued: readJson<boolean>(this.#db, continuedKey(runId)) ?? null,
    };
  }

  /** Everything recorded about one project's provider runs, or null when there is nothing. */
  records(projectId: string, assignmentId?: string): ProviderRecords | null {
    const runs = this.store.runs({ projectId, ...(assignmentId === undefined ? {} : { assignmentId }) });
    const roles = this.roles(projectId);
    const used = new Set([...runs.map((r) => r.connectionId), ...Object.values(roles).filter((id): id is string => id !== null)]);
    if (used.size === 0) return null;
    // What each run was is read from the record (originOf), never from what is offered now. A connection given to a role and not yet run is
    // "set up" only where its own record says it is a real one.
    const origins = new Map(runs.map((r) => [r.runId, this.originOf(r)]));
    const real = new Set([...used].filter((id) => isReal((this.#known(id) ?? this.store.savedConnection(id))?.connection) || runs.some((r) => r.connectionId === id && origins.get(r.runId) === "real")));
    const unresolved = runs.filter((r) => origins.get(r.runId) === "unresolved").map((r) => r.runId);
    // The request row is written before the adapter starts anything, so it alone shows no execution (a START_REFUSED follows it
    // too). Each run is classed by what else is on record, over all of its rows and not only those a package lists.
    const live: LiveUse = { configured: [...real].sort(), requestedNotStarted: [], unconfirmed: [], startedOnly: [], modelCalled: [], usageReported: [], ...(unresolved.length ? { unresolved } : {}) };
    for (const r of runs) {
      if (origins.get(r.runId) !== "real") continue;
      const kind = this.#liveKind(r);
      if (kind === "requested-not-started") live.requestedNotStarted.push(r.runId);
      else if (kind === "unconfirmed") live.unconfirmed.push(r.runId);
      else if (kind === "started-only") live.startedOnly.push(r.runId);
      else if (kind === "model-called") live.modelCalled.push(r.runId);
      if (kind !== "not-requested" && r.usage && r.usage.reports > 0) live.usageReported.push({ runId: r.runId, inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, costUsdEstimate: r.usage.costUsdEstimate });
    }
    return {
      note: recordNote(live), live, roles,
      connections: [...used].flatMap((id) => {
        // One that was removed is still what the runs used.
        const found = this.#known(id) ?? this.store.savedConnection(id);
        if (!found) return [];
        const { name, connection } = found;
        const configuration = configurationDigest(connection);
        return {
          id: connection.id, name, removed: this.#known(id) === undefined, configuration, values: structuredClone(connection), approvals: this.#approvals(connection.id),
          decisions: this.store.decisions(connection.id), check: this.store.evidence(connection.id, configuration) ?? null,
        };
      }),
      runs: runs.map((r) => {
        const { calls, tokenEvents, boundary, unsettled, effort, activity } = this.runDetail(r.runId);
        return { ...r, calls, tokenEvents, boundary, unsettled, effort, activity };
      }),
      usage: this.store.usage(projectId, assignmentId),
    };
  }

  /** Operational use: the roles of a project that have no connection, so that nothing would run for them. Elsewhere none: a script plays them. */
  unconfiguredRoles(projectId: string): Role[] {
    return ROLES.filter((role) => { const c = this.#chosen(projectId, role); return c.lost !== null || (this.#operational && c.id === null); });
  }
  /** Why an assignment of this project cannot start as its roles stand, in the owner's words; null when it can. Asked before anything is launched. */
  startRefusal(projectId: string): string | null {
    const missing = this.unconfiguredRoles(projectId);
    if (missing.length === 0) return null;
    const gone = missing.filter((role) => this.#chosen(projectId, role).lost !== null);
    // A scripted stand-in the application does not run was not removed by anybody: it is not said to have been.
    const lost = gone.filter((role) => !this.standInRoles(projectId).includes(role));
    return `Before this assignment can start, choose a provider connection for: ${missing.map((r) => ROLE_WORD[r]).join(", ")}.${lost.length ? ` The connection chosen for ${lost.map((r) => `the ${ROLE_WORD[r]}`).join(" and ")} was removed.` : ""} ${this.#where === "Providers" ? "Use the button on each role's panel" : `Open ${this.#where}`}. Nothing was started.`;
  }

  /**
   * A role's configuration as the page shows it. Where the role uses a connection, the team's demonstration model is not
   * what does the work, so its names give way to the connection's. The team's own choice (the ids) stays as it is.
   */
  #shownAs(projectId: string, role: Role, team: RoleConfigView): RoleConfigView {
    const { id, lost } = this.#chosen(projectId, role);
    // Operational use: the demonstration team's names are not shown for a role that has no connection. It says that it has none.
    // A role whose connection was removed says the same, in a demonstration too: it is never shown as a stand-in that is not there (U1).
    if (lost !== null || (id === null && this.#operational)) {
      return { ...team, providerName: "No provider", connectionName: lost === null ? "choose a connection" : this.#retired(lost) ? "was set to a scripted stand-in" : "its connection was removed", modelName: "Not configured", effort: null, effortLabel: null, billing: "", note: null, cost: null,
        problem: this.#lostWords(role, lost), unconfigured: true };
    }
    if (id === null) return team;
    const found = this.find(id);
    const real = found?.connection;
    if (isReal(real)) {
      return {
        ...team, providerName: providerNameOf(real), connectionName: found?.name ?? id, modelName: real.model, effortLabel: real.effort ?? null,
        billing: real.billingAllowed[0] ?? "unknown", problem: null, live: true,
        note: "This role uses a provider connection that starts the vendor's own program, not the team's choice: a model is called for it.",
      };
    }
    return {
      ...team, providerName: STANDIN_PROVIDER_NAME, connectionName: found?.name ?? id, modelName: found?.connection.model ?? id, effortLabel: null,
      billing: "local", problem: null, note: "SYNTHETIC: this role uses a provider connection, not the team's choice.",
    };
  }

  showOnOverview(overview: Overview): Overview {
    const waiting = this.prompts.pending();
    if (waiting.length) overview.providerPrompts = waiting;
    overview.providerSetup = { operational: this.#operational };
    for (const p of overview.projects) {
      for (const role of ROLES) p.team[role] = this.#shownAs(p.id, role, p.team[role]);
      p.execution = this.executionOf(p.id);
      // What the program said it used, beside what was chosen. A run without a report stays unknown, not nothing.
      p.effort.history = p.effort.history.map((row) => {
        const used = row.via === "program" ? this.store.run(row.runId)?.usage : null;
        return used && used.reports > 0 ? { ...row, usage: { inputTokens: used.inputTokens, outputTokens: used.outputTokens, costUsdEstimate: used.costUsdEstimate, ...(used.cachedInputTokens === undefined ? {} : { cachedInputTokens: used.cachedInputTokens, ...(used.cachedPartial ? { cachedPartial: true } : {}) }) } } : row;
      });
    }
    return overview;
  }

  /** The tools each run of an assignment used, by name and number, and the folder's fingerprint where NEXUS took one (record.ts). */
  runEvidence(projectId: string, assignmentId: string): RunEvidence[] {
    return this.store.runs().filter((r) => r.projectId === projectId && r.assignmentId === assignmentId).map((r) => {
      const tools: Record<string, number> = {};
      for (const c of this.store.calls(r.runId)) {
        const name = c.code.startsWith("native:") ? c.code.slice(7) : c.tool !== "run" && c.outcome === "done" ? c.tool : null;
        if (name !== null) tools[name] = (tools[name] ?? 0) + 1;
      }
      return { runId: r.runId, tools, folderAfter: r.workspaceDigest ?? null };
    });
  }

  showOnAssignment(model: AssignmentModel): AssignmentModel {
    for (const role of ROLES) {
      const agent = model.panels[role].agent;
      if (!agent?.config || (!this.#operational && providerRole(this.#db, model.project.id, role) === null)) continue;
      const config = this.#shownAs(model.project.id, role, agent.config);
      model.panels[role].agent = { ...agent, config, displayName: config.modelName, label: `${config.modelName} / ${agent.kind}` };
    }
    // Only where the Implementer's provider asks anybody at all: Codex asks nobody, and there is then nothing to switch off.
    const { id } = this.#chosen(model.project.id, "implementer");
    const connection = id === null ? undefined : this.find(id)?.connection;
    const assignmentId = model.panels.control.assignment.id;
    if (connection && nativeAsks(connection)) model.panels.control.unattended = { on: isUnattended(this.#db, model.project.id, assignmentId), refused: this.store.refusedUnattended(model.project.id, assignmentId) };
    const asks = connection !== undefined && nativeAsks(connection);
    const requests = permissions(this.#db, model.project.id, assignmentId);
    const plan = getAssignment(this.#db, model.project.id, assignmentId)?.plan;
    if (asks || requests.length > 0) {
      const held = asks ? currentDelegation(this.#db, model.project.id, assignmentId, configurationDigest(connection)) : null;
      model.panels.control.delegation = {
        offered: asks && plan != null, on: held !== null,
        disclosure: { lines: [...DELEGATION_DISCLOSURE.lines], digest: delegationDisclosureDigest() },
        // Verification is offered only where it would do something, and shown as given only while it still holds.
        forms: COMMAND_FORMS.filter((f) => f !== "verify" || this.#verifiable(model.project.id, assignmentId)).map((f) => ({ id: f, name: FORM_NAMES[f], judged: JUDGED_FORMS.includes(f),
          granted: f === "verify" ? verificationDelegation(this.#db, model.project.id, assignmentId, this.#configurations(model.project.id)) !== null : held?.classes.includes(f) ?? false })),
        // What would be, or is, covered: the same choice the grant makes, with what each script runs.
        commands: (held ? held.commands : plan ? delegable(planCommands(plan, workspaceOfAssignment(this.#db, getAssignment(this.#db, model.project.id, assignmentId)!)), workspaceOfAssignment(this.#db, getAssignment(this.#db, model.project.id, assignmentId)!)) : [])
          .map((c) => (c.script === null ? c.text : `${c.text} (runs: ${c.script})`)),
        requests: requests.slice(-50).map((r) => ({ at: r.at, command: r.command, disposition: r.disposition, why: r.why })),
        allowable: held ? offeredToOwner(this.#db, model.project.id, assignmentId).map((r) => ({ digest: r.digest, command: r.command, script: r.script, refused: r.disposition === "ARCHITECT_REFUSED" })) : [],
      };
    }
    return model;
  }

  /** The execution panel's model, saying where a role's chosen adapter is not what runs. */
  annotate(model: ExecutionModel): ExecutionModel {
    const project = model.project;
    if (!project) return model;
    const roles = { ...project.roles };
    for (const role of ROLES) {
      const { id, lost } = this.#chosen(project.id, role);
      if (lost !== null) roles[role] = { ...roles[role], reason: `${this.#lostWords(role, lost)} ${roles[role].reason}` };
      if (id === null) continue;
      roles[role] = { ...roles[role], reason: `This role uses the ${isReal(this.find(id)?.connection) ? "" : "SYNTHETIC "}provider connection "${this.find(id)?.name ?? id}": the adapter chosen here is not what runs. ${roles[role].reason}` };
    }
    return { ...model, project: { ...project, roles } };
  }
}
