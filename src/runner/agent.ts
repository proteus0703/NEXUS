/**
 * An engine agent whose step is done by a provider: an execution session with the role's permissions, one supervised run,
 * and a record of both. Whatever is not a completed run leaves the step blocked for the owner; nothing is retried, resumed
 * or started by itself. The engine still judges the output: nothing here approves or advances anything.
 */
import { randomUUID } from "node:crypto";
import type { BlueprintDocs } from "./blueprint.ts";
import { resolve } from "node:path";
import type { AgentAdapter, AgentRequest, AgentResponse } from "../agents.ts";
import { configurationDigest, nativeAsks, nativeRulesFor, type Connection } from "../capabilities/connection.ts";
import { PROMPT_TOOL } from "./prompts.ts";
import { NexusError } from "../errors.ts";
import type { ExecutionHost } from "../execution/host.ts";
import type { ExecutionSession, Owner, Role } from "../execution/types.ts";
import { superviseRun, type RunCode } from "../providers/supervise.ts";
import type { FileChanges } from "../record.ts";
import { redact } from "../redact.ts";
import { isWithinAllowed } from "../registry.ts";
import { abandon, memoryChanges, unsettled, watchChanges, type ChangeStore } from "./changes.ts";
import type { ProviderAdapter, Usage } from "../providers/types.ts";
import type { ToolServerEvent } from "../toolserver/server.ts";
import type { ProviderConnections } from "./connections.ts";
import type { ProviderStore, RunEnd } from "./store.ts";
import type { ProviderContext } from "./engine-context.ts";
import { fromProvider, providerTask } from "./task.ts";
import { admissionProblem, type Admission } from "../providers/admission.ts";

export interface ProviderAgentOptions {
  agentId: string;
  role: Role;
  /** The connection this role uses for the step that is asked for. */
  connection(req: AgentRequest): Connection;
  /** With `watch`, taking back the approval stops a run in flight; without it, the approval is checked at the start only. */
  connections: Pick<ProviderConnections, "facts"> & Partial<Pick<ProviderConnections, "watch" | "admissions" | "rightsProblem" | "observed">>;
  store: ProviderStore;
  host: ExecutionHost;
  adapter(owner: Owner, onToolServer: (event: ToolServerEvent) => void, connection: Connection, timeoutMs: number): ProviderAdapter;
  /** The reasoning setting decided for this run, or why none is permitted; undefined where nothing was decided (NEXUS-10). */
  effort?(runId: string): { applied: string | null; refused: string | null } | undefined;
  /** The owner's money limit over all provider runs of a project, if there is one. */
  projectBudget?(projectId: string): number | undefined;
  /** Used when the engine names no time limit for the run; its own limit also ends the run through the request's signal. */
  timeoutMs?: number;
  /** The same, where it depends on the connection (one whose prompts the owner answers waits for a person). */
  timeoutFor?(connection: Connection): number;
  /** Where changes outside a plan are kept between runs; without it, for as long as this agent lives. */
  changes?: ChangeStore;
  /** Which running NEXUS this is, as kept with those changes; without it, this process. */
  running?: string;
  /** The digest of the workspace as another agent's Implementer run left it, if it was noted when that run ended. */
  /** Whether this run may run the delegated verification commands, each put to NEXUS. */
  verifies?(owner: Owner, connection: Connection): boolean;
  /** What the provider's own program says it refused the Implementer. */
  noteDenied?(owner: Owner, connection: Connection, denied: Array<{ tool: string; input: Record<string, unknown> }>): void;
  leftBy?(runId: string): string | null;
  /** Whether the engine closed this run as blocked, so that its question is on record. Without it, every one is taken to be. */
  recorded?(runId: string): boolean;
  /**
   * The documents of the project's blueprint folder as they are now, or null when it has none. Throws BLUEPRINT_UNAVAILABLE when the folder
   * the owner chose cannot be read: the run is then not started, and no other folder is used.
   */
  blueprint?(projectId: string): BlueprintDocs | null;
  /** Keeps every file a run asked the owner about, where the owner can read them all. */
  noteUnsettled?(runId: string, files: string[]): void;
  /** What the project folder held before an Implementer's run, and what differs after it. */
  noteFiles?(runId: string, files: FileChanges): void;
  /** Whether the owner left the assignment unattended, so that the provider is told nobody will answer. */
  unattended?(projectId: string, assignmentId: string): boolean;
  /** What the owner delegated to the assignment under this configuration, so that the provider is told of it. */
  delegated?(projectId: string, assignmentId: string, configuration: string): { commands: readonly string[]; forms: readonly string[] } | undefined;
}

const TIMEOUT_MS = 10 * 60_000;
const PROCESS = randomUUID();
/** Ends of a run that are the provider doing what it may not: each is a security event of the assignment. */
const VIOLATIONS: readonly RunCode[] = [
  "UNMEDIATED_TOOL", "TOOL_NOT_ALLOWED", "UNEXPLAINED_CALL", "BILLING_SOURCE", "MODEL_MISMATCH", "RUNTIME_MISMATCH", "PROTOCOL", "CALL_LIMIT",
];
const NOTHING: Usage = { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null };

const sameFolder = (a: string, b: string): boolean => {
  const form = (p: string): string => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return form(a) === form(b);
};
/** A refusal before anything of the provider was started: the engine counts neither an attempt nor a run for it. */
const UNTRIED = { unattempted: true } as const;
const blocked = (reason: string, security?: string, turns = 0): AgentResponse =>
  ({ status: "blocked", reason: reason.slice(0, 500), turns, ...(security === undefined ? {} : { security }) });

export function providerAgent(o: ProviderAgentOptions): AgentAdapter {
  const changes = o.changes ?? memoryChanges();
  const running = o.running ?? PROCESS;

  async function step(req: AgentRequest): Promise<AgentResponse> {
    const writes = req.step === "IMPLEMENTATION" || req.step === "CORRECTION";
    // The paths the owner approved with the plan. Without any, nothing may be changed.
    const approved = (path: string): boolean => isWithinAllowed(req.context.workspaceRoot, req.context.allowedPaths ?? [], path);
    const connection = o.connection(req);
    const owner: Owner = { projectId: req.projectId, assignmentId: req.assignmentId, runId: req.runId, role: o.role };
    // On record before anything is done, so that every attempt is; what cannot be recorded is not attempted.
    try {
      o.store.beginRun({
        runId: req.runId, projectId: req.projectId, assignmentId: req.assignmentId, sessionId: req.sessionId, role: o.role, step: req.step,
        connectionId: connection.id, configuration: configurationDigest(connection),
      });
    } catch (e) { return { ...blocked(`RECORDING_FAILED: the run could not be put on record: ${(e as Error).message}`), ...UNTRIED }; }
    const end = (entry: Partial<RunEnd> & Pick<RunEnd, "status" | "code" | "reason">): void =>
      o.store.finishRun(req.runId, { turns: 0, usage: NOTHING, ...entry });
    const context = req.context as ProviderContext;
    /** What must survive an interruption is told at once, each security event once; a recorder that fails changes nothing. */
    const told = new Set<string>();
    const tell = (action: () => void): void => { try { action(); } catch { /* the answer says it too */ } };
    const violation = (security: string, reason: string): void => {
      if (told.has(security)) return;
      told.add(security);
      tell(() => context.record?.violation(security, reason));
    };
    const stop = (code: string, why: string, security?: string): AgentResponse => {
      end({ status: "blocked", code, reason: why });
      if (security !== undefined) violation(security, why);
      return { ...blocked(`${code}: ${why}`, security), ...UNTRIED };
    };
    /** Whether the provider may have been started: until it may have been, a refusal is not an attempt. */
    let tried = false;

    let session: ExecutionSession | undefined;
    /** What the provider's run took, from when it is known: it stays on record whatever fails afterwards. */
    let spent: Pick<RunEnd, "turns" | "usage"> | undefined;
    /** What was seen of the run that the engine is to judge. It is sent however the run ends, also when a later step fails. */
    const seen: Pick<AgentResponse, "security" | "changed"> = {};
    let note = "";
    // Watched before the approval is read, so that none can be taken back unnoticed in between.
    const revoked = new AbortController();
    const release = o.connections.watch?.(connection, () => revoked.abort("APPROVAL_REVOKED"));
    const signal = req.context.signal ? AbortSignal.any([req.context.signal, revoked.signal]) : revoked.signal;
    try {
      // Refused here too, before a session is opened or an adapter made: superviseRun would refuse it as well.
      // A live run needs the owner's own authorisation for exactly this configuration; it is used up here, before anything is made or started.
      let admission: Admission | undefined;
      if (connection.transport !== "synthetic") {
        const held = o.connections.admissions;
        const now = o.connections.facts(connection).now;
        const why = held ? admissionProblem(connection, held.current(connection), now) : "no live authorisation is kept here";
        if (why !== null) return stop("LIVE_NOT_AUTHORISED", why);
        // Before the authorisation is used: a refusal for rights costs the owner none of it.
        const unfit = o.connections.rightsProblem ? await o.connections.rightsProblem() : "whether NEXUS runs with ordinary rights is not known here";
        if (unfit !== null) return stop("RIGHTS_REFUSED", unfit);
        admission = held && why === null ? held.consume(connection) ?? undefined : undefined;
        if (admission === undefined) return stop("LIVE_NOT_AUTHORISED", why ?? "the live authorisation is used up");
      }
      const cap = connection.limits?.maxTotalCostUsdEstimate;
      /** What this run may cost: held for it until it ends, so that nothing beside it counts on it. */
      let ceiling = connection.limits?.maxCostUsdEstimate;
      let ceilingOf: string | undefined;
      if (cap !== undefined) {
        const used = o.store.connectionUsage(connection.id);
        if (used.reportedCostUsd >= cap) {
          return stop("BUDGET_EXCEEDED", `the runs of this connection have reported the total cost its limit allows (USD ${cap}): nothing more is started on it`);
        }
        // What was never reported is unknown, not nothing: the limit cannot be shown to hold.
        if (used.unknownCost) {
          return stop("BUDGET_EXCEEDED", `what ${used.unknownCost} earlier run(s) of this connection cost was never reported in full, so whether its total cost limit (USD ${cap}) is reached cannot be told. Nothing more is started on it while it has that limit, until you record what was not reported under Provider runs`);
        }
        // Nothing is awaited between this look and the reservation.
        const left = Math.round((cap - used.reportedCostUsd - o.store.heldCost(connection.id)) * 1e9) / 1e9;
        if (left <= 0) return stop("BUDGET_EXCEEDED", `what is left of this connection's total cost limit (USD ${cap}) is held by a run that has not ended, or by a check`);
        ceiling = Math.min(ceiling ?? left, left);
      }
      const budget = o.projectBudget?.(req.projectId);
      if (budget !== undefined) {
        const used = o.store.projectCost(req.projectId);
        if (used.reportedCostUsd >= budget) return stop("BUDGET_EXCEEDED", `the runs of this project have reported all that the money limit of this project (USD ${budget}) allows`);
        if (used.unknownCost) return stop("BUDGET_EXCEEDED", `what ${used.unknownCost} earlier run(s) of this project cost was never reported in full, so whether the money limit of this project (USD ${budget}) is reached cannot be told until you record what was not reported under Provider runs`);
        const left = Math.round((budget - used.reportedCostUsd - o.store.heldProjectCost(req.projectId)) * 1e9) / 1e9;
        if (left <= 0) return stop("BUDGET_EXCEEDED", `what is left of the money limit of this project (USD ${budget}) is held by a run that has not ended`);
        if (ceiling === undefined || left < ceiling) { ceiling = left; ceilingOf = `the money limit of this project (USD ${budget})`; }
      }
      if (ceiling !== undefined) o.store.reserveCost(req.runId, ceiling);
      // The Architect and the Reviewer are handed the blueprint documents; the Implementer gets the requirements and the approved plan.
      let blueprint: BlueprintDocs | null = null;
      if (req.step !== "IMPLEMENTATION" && req.step !== "CORRECTION") {
        try { blueprint = o.blueprint?.(req.projectId) ?? null; }
        catch (e) {
          if (e instanceof NexusError && e.code === "BLUEPRINT_UNAVAILABLE") return stop(e.code, e.message);
          throw e;
        }
      }
      const folder = o.host.workspaceOf(req.projectId);
      /** What a review or assessment judges, as NEXUS saw it left: it has to be that afterwards too. */
      let judged: string | null = null;
      let seenBefore: ReadonlyMap<string, string> | null = null;
      if (folder === null || !sameFolder(folder, req.context.workspaceRoot)) return stop("WORKSPACE", "the execution workspace is not the project's workspace");
      session = await o.host.openSession(owner, { signal });
      // A review or assessment is of exactly what the implementer left, as NEXUS saw it: not as anyone reports it.
      if (req.step === "INDEPENDENT_REVIEW" || req.step === "ARCHITECT_ASSESSMENT" || req.step === "DELEGATION_DECISION") {
        // The candidate's own run: a provider's is in the provider record, another agent's was noted when it ended.
        const made = req.context.candidateRunId;
        const expected = made === undefined ? o.store.candidateDigest(req.projectId, req.assignmentId) : o.store.run(made)?.workspaceDigest ?? o.leftBy?.(made) ?? null;
        if (expected === null) return stop("CANDIDATE_UNKNOWN", "NEXUS did not see the workspace as the candidate's run left it, so it cannot tell whether this is still the candidate");
        if (expected !== await session.digestAsync()) return stop("CANDIDATE_CHANGED", "the workspace has changed since the implementer's run ended", "PROVIDER_CANDIDATE_CHANGED");
        judged = expected;
        // Only to name what differs afterwards: the digest is what decides.
        seenBefore = await o.host.workspaceFiles(req.projectId).catch(() => null);
      }
      let settle: ReturnType<typeof watchChanges> | null = null;
      let held: ReadonlyMap<string, string> | null = null;
      const key = `${req.projectId}/${req.assignmentId}`;
      if (writes) {
        const before = await o.host.workspaceFiles(req.projectId);
        const unread = unsettled(changes, key, before, approved, running, req.runId, o.recorded ?? (() => true));
        // Nobody can say whose these are: the owner is asked, nothing is a security event and no attempt is used.
        if (unread.length > 0) {
          const files = unread.map((path) => redact(path));
          o.noteUnsettled?.(req.runId, files);
          const named = files.slice(0, 10).join(", ");
          const why = `NEXUS did not get to read what an earlier run did. Files outside the plan's paths differ from before that run, and whose change that is cannot be told. Put them back, or retry to keep them as they are (all ${unread.length} are listed under this run in Provider runs): ${named}`;
          return stop("UNSETTLED_CHANGES", why.slice(0, 450));
        }
        held = before;
        settle = watchChanges(changes, key, before, approved, running);
      }
      const limit = context.timeLimitMs ?? o.timeoutFor?.(connection) ?? o.timeoutMs ?? TIMEOUT_MS;
      const adapter = o.adapter(owner, (event) => o.store.noteToken(req.runId, event), connection, limit);
      if (adapter.reportsCost === false && ceiling !== undefined) return stop("BUDGET_EXCEEDED", "this provider program cannot report what it costs, so a cost limit cannot be held for it");
      const facts = admission === undefined ? o.connections.facts(connection) : { ...o.connections.facts(connection), liveAdmission: true };
      const rules = nativeAsks(connection) ? { approved: nativeRulesFor(connection.nativeTools ?? [], req.role), unattended: o.unattended?.(req.projectId, req.assignmentId) === true, delegated: req.role === "implementer" ? o.delegated?.(req.projectId, req.assignmentId, configurationDigest(connection)) : undefined } : null;
      const verifies = o.verifies?.(owner, connection) === true;
      const prompt = providerTask(req, connection.execution === "native", blueprint, rules);
      const effort = o.effort?.(req.runId);
      // No permitted setting: the program is not started, since it would then choose one of its own.
      if (effort && effort.refused !== null) {
        end({ status: "blocked", code: "EFFORT_NOT_PERMITTED", reason: effort.refused });
        return { ...blocked(`EFFORT_NOT_PERMITTED: ${effort.refused}`), ...UNTRIED };
      }
      tried = true;
      const report = await superviseRun({
        runId: req.runId, adapter, connection, facts, session, prompt, timeoutMs: limit, signal,
        ...(nativeAsks(connection) || verifies ? { promptTool: PROMPT_TOOL } : {}),
        ...(verifies ? { also: ["Bash"], plannedPermissionMode: "default" } : {}),
        ...(admission === undefined ? {} : { admission }),
        ...(effort === undefined ? {} : { effort: effort.applied }),
        ...(ceiling === undefined ? {} : { maxCostUsd: ceiling }),
        ...(ceilingOf === undefined ? {} : { maxCostOf: ceilingOf }),
        record: (entry) => {
          o.store.record(entry);
          if (entry.code === "OUTSIDE_PLAN") violation("PROVIDER_OUTSIDE_PLAN", `OUTSIDE_PLAN: asked to change a file the approved plan does not allow: ${entry.subject}`);
          // Told from the record too: a request still waiting when the run was stopped ends no run of its own.
          if (entry.seq > 0 && entry.code === "TOOL_NOT_ALLOWED") violation("PROVIDER_TOOL_NOT_ALLOWED", `the provider asked for ${entry.tool}, which this run does not offer`);
        },
        onUsage: (usage) => o.store.noteUsage(req.runId, usage),
        onStarted: (started) => { if (!verifies) o.connections.observed?.(connection, started); },
        // Told at once: NEXUS may stop before the run has ended.
        onAnswer: (turns) => tell(() => context.record?.spent(turns)),
        onStop: (code, why) => { if (VIOLATIONS.includes(code)) violation(`PROVIDER_${code}`, why); },
        ...(writes ? { approved } : {}),
      });
      tried = report.started;
      // Where no program of the provider ran, what the run cost is known: nothing. Where one ran and handed over no result,
      // it is not known, whatever was reported on the way: a cost reported so far is not what the run cost.
      const usage = report.started && report.answered ? report.usage : { ...report.usage, costUsdEstimate: report.started ? null : 0 };
      spent = { turns: report.turns, usage };
      const refused = report.outsidePlan?.map((path) => redact(path)).join(", ");
      const found = VIOLATIONS.includes(report.code) ? `PROVIDER_${report.code}` : refused ? "PROVIDER_OUTSIDE_PLAN" : undefined;
      if (found !== undefined) seen.security = found;
      if (refused) note = `OUTSIDE_PLAN: asked to change files the approved plan does not allow: ${refused}`;
      const done = report.status === "completed";
      // Nothing is awaited between the provider's end and these: what is told here is known even if NEXUS stops next.
      if (found !== undefined) violation(found, note || report.reason);
      if (report.unconfirmed) tell(() => context.record?.stillRunning("the provider program did not confirm that it ended"));
      const takenBack = report.code === "CANCELLED" && revoked.signal.aborted;
      const code = takenBack ? "APPROVAL_REVOKED" : report.code;
      const reason = takenBack ? "the owner took back the approval while the run was in flight" : report.reason;
      let workspaceDigest = done && !writes ? await session.digestAsync() : undefined;
      if (done && judged !== null) {
        // The project folder itself is read again, after the program has ended: what the session holds is as it was opened.
        await session.close();
        workspaceDigest = await o.host.workspaceDigest(req.projectId).catch(() => "unreadable");
        if (workspaceDigest !== judged) {
          const now = seenBefore === null ? null : await o.host.workspaceFiles(req.projectId).catch(() => null);
          const names = now === null ? [] : [...new Set([...seenBefore!.keys(), ...now.keys()])].filter((f) => seenBefore!.get(f) !== now.get(f)).map((f) => redact(f));
          const what = names.length > 0 ? names.slice(0, 5).join(", ") : "a folder, or something that cannot be listed";
          const why = `the project folder was changed during this run, so nothing of it is accepted. Differs: ${what}. NEXUS removes nothing: put the folder back as the Implementer left it (a test run may have left files), then retry; it is done again`;
          violation("PROVIDER_CANDIDATE_CHANGED", why);
          end({ status: "blocked", code: "CANDIDATE_CHANGED", reason: why, turns: report.turns, usage });
          return { ...blocked(`CANDIDATE_CHANGED: ${why}`, undefined, report.turns), ...seen };
        }
      }
      if (done && writes && report.denied) tell(() => o.noteDenied?.(owner, connection, report.denied!));
      if (settle) {
        // Nothing of the run can write any more before the workspace is read.
        try {
          await session.close();
          const after = await o.host.workspaceFiles(req.projectId).catch((e) => {
            // Refused for what is in it, the run's own files stay to be read once it is put right. Any other failure
            // to read leaves nobody able to say later whose a change is.
            if (!(e instanceof NexusError && e.code === "WORKSPACE_REFUSED")) abandon(changes, key);
            throw e;
          });
          const changed = settle(after);
          if (held !== null) {
            const was = held, names = (list: string[]): string[] => list.sort().map((f) => redact(f));
            tell(() => o.noteFiles?.(req.runId, { before: names([...was.keys()]),
              added: names([...after.keys()].filter((f) => !was.has(f))), removed: names([...was.keys()].filter((f) => !after.has(f))),
              changed: names([...after.keys()].filter((f) => was.has(f) && was.get(f) !== after.get(f))) }));
          }
          if (changed.length) seen.changed = changed;
          if (done) workspaceDigest = await o.host.workspaceDigest(req.projectId);
        }
        // A run that completed is not accepted unread; one that did not keeps its own reason, and the next run looks again.
        catch (e) { if (done) throw e; }
      }
      end({ status: report.status, code, reason, turns: report.turns, usage, ...(workspaceDigest === undefined ? {} : { workspaceDigest }) });

      if (done) {
        const response: AgentResponse = {
          status: "completed", turns: report.turns, output: fromProvider(req, report.output), ...seen,
          ...(seen.security === undefined ? {} : { reason: note.slice(0, 500) }),
        };
        tell(() => context.record?.completed(response));
        return response;
      }
      return { ...blocked(`${code}: ${reason}${note ? `; ${note}` : ""}`, undefined, report.turns), ...(report.started ? {} : UNTRIED), ...seen };
    } catch (e) {
      const code = e instanceof NexusError ? e.code : "FAILED";
      const why = (e as Error).message;
      try {
        // Stopped from outside, by the owner's signal or by NEXUS closing, is not something the owner has to decide about.
        const stopped = signal.aborted || code === "SESSION_CLOSED" || code === "EXECUTION_CANCELLED";
        if (o.store.run(req.runId)?.status === "running") end({ status: stopped ? "cancelled" : "blocked", code, reason: why, ...spent });
      } catch { /* the record is what failed: the run stays unfinished there, and recovery marks it */ }
      return { ...blocked(`${code}: ${why}${note ? `; ${note}` : ""}`, undefined, spent?.turns), ...(tried ? {} : UNTRIED), ...seen };
    } finally {
      release?.();
      await session?.close();
    }
  }

  return { agentId: o.agentId, role: o.role, kind: "simulated", run: step };
}
