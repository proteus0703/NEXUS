/**
 * Read-only summaries of projects and configuration for the workspace (NEXUS-04A). Everything comes from the engine's
 * record and the stored workspace configuration; nothing here writes or decides anything.
 */
import { policySet } from "../policy.ts";
import type { Assignment } from "../assignments.ts";
import { blueprintCounts, blueprintProblem, readBlueprint } from "../runner/blueprint.ts";
import { allRows, type Db } from "../db.ts";
import type { Engine } from "../engine.ts";
import { EFFORT_LABEL, modelById, providerById, PROVIDERS } from "../workspace/catalogue.ts";
import { billingOf, chargeableChoices, configProblem, listConnections, listPresets, readLimits, readProjectSettings, readTeam, ROLES } from "../workspace/config.ts";
import { formatDuration } from "../steptime.ts";
import { usage, type Usage } from "../workspace/limits.ts";
import { effortGrants, effortHistory, effortSettings } from "../effort/store.ts";
import { AUTOMATIC, isLevel } from "../effort/policy.ts";
import type { Queued } from "../workspace/scheduler.ts";
import type { AgentConfig, Connection, RunConfig } from "../workspace/types.ts";
import { isAgentStep, isTerminal } from "../workflow.ts";
import type { ConfigPayload, ProjectStatus, ProjectSummary, Role, RoleConfigView, RunConfigView, TimeLimitsView } from "./model.ts";

export function roleConfigView(connections: Connection[], c: AgentConfig): RoleConfigView {
  const model = modelById(c.providerId, c.modelId);
  return {
    providerId: c.providerId, providerName: providerById(c.providerId)?.name ?? c.providerId,
    connectionId: c.connectionId, connectionName: connections.find((x) => x.id === c.connectionId)?.name ?? "Removed connection",
    modelId: c.modelId, modelName: model?.name ?? c.modelId,
    effort: c.effort, effortLabel: c.effort === null ? null : (EFFORT_LABEL[c.effort] ?? c.effort),
    billing: billingOf(connections, c), note: model?.note ?? null, problem: configProblem(connections, c),
  };
}

const BILLED: Record<string, string> = { usage: "usage billed", credits: "paid usage credits", unknown: "billing unknown" };

/** Each role's view, with what is chargeable about it and whether a decision of the owner chose it. */
export function teamViews(db: Db, projectId: string, connections: Connection[]): Record<Role, RoleConfigView> {
  const team = readTeam(db, projectId).team;
  const chosen = chargeableChoices(db, projectId);
  const view = (role: Role): RoleConfigView => {
    const c = chosen.find((x) => x.role === role);
    const cost = c ? `Chargeable (${BILLED[c.billing] ?? c.billing}). ${c.decided ? `Selected by your decision (${c.decided.by}, ${c.decided.at.slice(0, 10)}).` : "No decision of yours is recorded for it."} Live execution stays refused.${c.decided ? "" : " Nothing starts with it until you choose the model for this role again."}` : null;
    return { ...roleConfigView(connections, team[role]), cost };
  };
  return { architect: view("architect"), implementer: view("implementer"), reviewer: view("reviewer") };
}

export function timeLimitsView(engine: Engine, projectId: string): TimeLimitsView {
  const t = engine.timeLimits(projectId);
  const role = (r: Role) => ({ ...t.roles[r], text: formatDuration(t.roles[r].ms) });
  return { maxMs: t.maxMs, maxText: formatDuration(t.maxMs), projectMs: t.projectMs, set: t.set, roles: { architect: role("architect"), implementer: role("implementer"), reviewer: role("reviewer") } };
}

export const runConfigView = (r: RunConfig | undefined): RunConfigView | null =>
  r ? { providerName: r.providerName, connectionName: r.connectionName, modelName: r.modelName, effortLabel: r.effort === null ? null : (EFFORT_LABEL[r.effort] ?? r.effort) } : null;

interface StatusInputs { halted: boolean; paused: boolean; inFlightStates: string[]; pending: number; assignments: Assignment[]; keptWork?: boolean }

export function projectStatus(i: StatusInputs): ProjectStatus {
  if (i.halted) return "halted";
  if (i.paused) return "paused";
  if (i.inFlightStates.length > 0) return i.inFlightStates.every((s) => s === "INDEPENDENT_REVIEW") ? "reviewing" : "running";
  // Finished work of a cut-off run waits for the owner although no approval request is open for it.
  if (i.pending > 0 || i.keptWork) return "waiting";
  if (i.assignments.some((a) => a.state === "INDEPENDENT_REVIEW")) return "reviewing";
  const open = i.assignments.filter((a) => !isTerminal(a.state));
  if (open.length === 0 && i.assignments.some((a) => a.state === "ACCEPTED")) return "completed";
  if (open.length > 0 && open.every((a) => a.state === "PAUSED")) return "paused";
  return "idle";
}

const STEP_ROLE: Record<string, Role> = {
  ARCHITECTURE_ASSESSMENT: "architect", ARCHITECT_ASSESSMENT: "architect", IMPLEMENTATION: "implementer",
  CORRECTION: "implementer", INDEPENDENT_REVIEW: "reviewer", DELEGATION_DECISION: "architect", CONTINUATION_DECISION: "architect", VERIFICATION_BRIEFING: "architect",
};

interface RunTime { project_id: string; assignment_id: string; status: string; started_at: string; ended_at: string | null }

/**
 * How long one assignment's runs took. An interrupted run's recorded end is when the interruption was noticed, not when
 * the work stopped, so it is counted as unmeasured rather than added up.
 */
function runTimes(rows: RunTime[], inFlight: boolean, now: number) {
  let executedMs = 0;
  let unmeasuredRuns = 0;
  let lastRunAt = "";
  for (const r of rows) {
    const last = r.ended_at ?? r.started_at;
    if (last > lastRunAt) lastRunAt = last;
    const end = r.status === "running" ? (inFlight ? now : null) : r.status === "interrupted" || r.ended_at === null ? null : Date.parse(r.ended_at);
    if (end === null) unmeasuredRuns++;
    else executedMs += Math.max(0, end - Date.parse(r.started_at));
  }
  return { executedMs, unmeasuredRuns, lastRunAt };
}

export interface ProjectContext { engine: Engine; db: Db; inFlight: ReadonlySet<string>; queued(): Queued[] }

export function projectSummaries(ctx: ProjectContext, now = Date.now()): { projects: ProjectSummary[]; usage: Usage } {
  const { engine, db } = ctx;
  const timed = allRows<RunTime>(db, "SELECT project_id, assignment_id, status, started_at, ended_at FROM agent_runs");
  const connections = listConnections(db);
  const used = usage(db);
  const queued = ctx.queued();
  const globalHalt = engine.haltInfo();
  const projects = engine.registry.listProjects().map((p): ProjectSummary => {
    const assignments = engine.listAssignments(p.id);
    const inFlight = assignments.filter((a) => ctx.inFlight.has(`${p.id}/${a.id}`) && isAgentStep(a.state));
    let pending = 0;
    const summaries = assignments.map((a) => {
      const req = engine.approvals.openRequest(p.id, a.id);
      if (req) pending++;
      const running = ctx.inFlight.has(`${p.id}/${a.id}`);
      const time = runTimes(timed.filter((r) => r.project_id === p.id && r.assignment_id === a.id), running, now);
      return {
        id: a.id, title: a.title, state: a.state, blockReason: a.blockReason, runCount: a.runCount, updatedAt: a.updatedAt,
        pendingDecision: req?.requestedDecision ?? null, pendingStatus: req?.status ?? null,
        running, correctionCycle: a.correctionCycle, maxCorrectionCycles: a.maxCorrectionCycles,
        activeRole: running ? (STEP_ROLE[a.state] ?? null) : null, executedMs: time.executedMs, unmeasuredRuns: time.unmeasuredRuns,
        lastActivityAt: time.lastRunAt > a.updatedAt ? time.lastRunAt : a.updatedAt, waiting: queued.find((q) => q.projectId === p.id && q.assignmentId === a.id)?.reason
          ?? (running || engine.history(p.id, a.id)?.runs.some((r) => r.status === "running") ? null : engine.heldReason(p.id, a.id)?.reason ?? null),
      };
    });
    const halt = engine.projectHaltInfo(p.id);
    const pause = engine.projectPauseInfo(p.id);
    const { presetName } = readTeam(db, p.id);
    const settings = readProjectSettings(db, p.id);
    return {
      id: p.id, name: p.name, workspaceRoot: p.workspaceRoot, assignments: summaries,
      blueprint: ((chosen) => (chosen === null ? null : { path: chosen, problem: blueprintProblem(chosen), delivery: blueprintCounts(chosen) }))(readBlueprint(db, p.id)),
      status: projectStatus({ halted: globalHalt !== null || halt !== null, paused: pause !== null, inFlightStates: inFlight.map((a) => a.state), pending, assignments, keptWork: assignments.some((a) => engine.completedWork(p.id, a.id).length > 0) }),
      running: inFlight.length, pending, archived: settings.archived,
      halt, paused: pause ? { at: pause.at, scope: pause.scope } : null,
      team: teamViews(db, p.id, connections), presetName, artifactFolders: engine.artifactFolders(p.id), timeLimits: timeLimitsView(engine, p.id), executionLimits: { limits: { ...engine.executionPolicy(p.id) }, set: { ...policySet(db, p.id) } },
      settings: { agentSlots: settings.agentSlots, maxRuns: settings.maxRuns, budgetUnits: settings.budgetUnits, ...(settings.budgetUsd === undefined ? {} : { budgetUsd: settings.budgetUsd }) },
      runs: used.runsByProject.get(p.id) ?? 0, units: used.unitsByProject.get(p.id) ?? 0,
      note: summaries.find((s) => s.waiting !== null)?.waiting ?? null,
      effort: {
        settings: effortSettings(db, p.id),
        grants: effortGrants(db, p.id).map(({ assignmentId, level }) => ({ assignmentId, level })),
        history: effortHistory(db, p.id, 20).map(({ runId, assignmentId, role, step, modelId, at, mode, status, wanted, applied, awaitingApproval, rationale, via }) =>
          ({ runId, assignmentId, role, step, modelId, at, mode, status, wanted, applied, awaitingApproval, rationale, via, usage: null })),
      },
    };
  });
  return { projects, usage: used };
}

export function buildConfig(db: Db): ConfigPayload {
  const connections = listConnections(db);
  return {
    providers: PROVIDERS.map((p) => ({
      id: p.id, name: p.name, kind: p.kind,
      methods: p.methods.map((m) => ({ id: m.id, label: m.label, explanation: m.explanation, fields: m.fields.map((f) => ({ ...f })), verified: m.verified })),
      models: p.models.map((m) => ({ id: m.id, name: m.name, identifier: m.identifier, capabilities: [...m.capabilities], billing: m.billing, note: m.note ?? null, efforts: (m.efforts.some(isLevel) ? [AUTOMATIC, ...m.efforts] : m.efforts).map((e) => ({ id: e, label: EFFORT_LABEL[e] ?? e })) })),
    })),
    connections: connections.map((c) => ({
      ...c, fields: { ...c.fields }, models: [...c.models],
      billing: Object.fromEntries(c.models.map((modelId) => [modelId, billingOf(connections, { providerId: c.providerId, connectionId: c.id, modelId, effort: null })])),
    })),
    presets: listPresets(db).map((p) => ({ id: p.id, name: p.name, team: p.team, problems: ROLES.map((r) => configProblem(connections, p.team[r])).filter((x): x is string => x !== null) })),
    limits: readLimits(db),
  };
}
