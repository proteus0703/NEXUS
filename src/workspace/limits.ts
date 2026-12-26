/**
 * The engine hooks of the workspace (NEXUS-04A): whether a simulated run may start now, and the record of the
 * configuration it started with. The engine asks before it writes anything; these hooks can only refuse.
 *
 * Everything is counted from the database, so there is no second bookkeeping to drift. Budgets are simulated units.
 */
import type { Db } from "../db.ts";
import { allRows, getRow } from "../db.ts";
import { STEP_TIME_CEILING_MS } from "../steptime.ts";
import { RUN_LIMIT_KEY, SET_ASIDE_KEY, UNATTEMPTED_KEY, type Admission, type EngineHooks, type Fix, type RunRequest } from "../engine.ts";
import { effectiveLimits } from "../isolation/limits.ts";
import { chargeable, modelById, providerById, UNITS } from "./catalogue.ts";
import { exemptFromAuto, inferenceAt } from "../effort/exempt.ts";
import { decideEffort } from "../effort/policy.ts";
import { effortGrant, effortSettings, recordEffort } from "../effort/store.ts";
import { billingOf, chargeableChoices, configProblem, listConnections, readLimits, readProjectSettings, readTeam } from "./config.ts";
import type { RunConfig } from "./types.ts";

const KEY = (runId: string) => `run_config:${runId}`;
const BILLED: Record<string, string> = { usage: "charged by use", credits: "paid credits", unknown: "billing unknown" };

export function runConfigs(db: Db, runIds: readonly string[]): Map<string, RunConfig> {
  const out = new Map<string, RunConfig>();
  for (const id of runIds) {
    const row = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", KEY(id));
    if (row) out.set(id, JSON.parse(row.value) as RunConfig); // written only by runPrepared below
  }
  return out;
}

export interface Usage {
  running: Array<{ runId: string; projectId: string; providerId: string | null }>;
  runsTotal: number; runsByProject: Map<string, number>;
  unitsTotal: number; unitsByProject: Map<string, number>;
}

export function usage(db: Db): Usage {
  // A start that was refused before anything was done used up nothing (NEXUS-08, D10).
  const rows = allRows<{ id: string; project_id: string; status: string; config: string | null }>(db,
    "SELECT r.id, r.project_id, r.status, m.value AS config FROM agent_runs r LEFT JOIN meta m ON m.key = 'run_config:' || r.id WHERE NOT EXISTS (SELECT 1 FROM meta WHERE key IN (? || r.id, ? || r.id))",
    UNATTEMPTED_KEY(""), SET_ASIDE_KEY(""));
  const out: Usage = { running: [], runsTotal: rows.length, runsByProject: new Map(), unitsTotal: 0, unitsByProject: new Map() };
  for (const r of rows) {
    const config = r.config ? (JSON.parse(r.config) as RunConfig) : null;
    out.runsByProject.set(r.project_id, (out.runsByProject.get(r.project_id) ?? 0) + 1);
    out.unitsTotal += config?.units ?? 0;
    out.unitsByProject.set(r.project_id, (out.unitsByProject.get(r.project_id) ?? 0) + (config?.units ?? 0));
    if (r.status === "running") out.running.push({ runId: r.id, projectId: r.project_id, providerId: config?.providerId ?? null });
  }
  return out;
}

/**
 * What the runs of an assignment have taken in all. One run counts at most its own time limit: a run cut off by a crash
 * is recorded as ended only when NEXUS next starts.
 */
function runTime(db: Db, projectId: string, assignmentId: string): number {
  const runs = allRows<{ id: string; started_at: string; ended_at: string }>(db, "SELECT id, started_at, ended_at FROM agent_runs WHERE project_id=? AND assignment_id=? AND ended_at IS NOT NULL", projectId, assignmentId);
  return runs.reduce((sum, run) => {
    const limit = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", RUN_LIMIT_KEY(run.id));
    const took = Math.max(0, Date.parse(run.ended_at) - Date.parse(run.started_at));
    return sum + Math.min(took, limit ? (JSON.parse(limit.value) as { ms: number }).ms : took);
  }, 0);
}

export function admit(db: Db, request: RunRequest): Admission {
  const no = (reason: string, open: Fix["open"], how: string): Admission => ({ ok: false, reason, retryable: false, fix: { open, how } });
  const inProject = (reason: string): Admission => no(reason, "project", "Raise it in this project's settings.");
  const inLimits = (reason: string): Admission => no(reason, "limits", "Raise it under Limits.");
  const later = (reason: string): Admission => ({ ok: false, reason, retryable: true });
  const settings = readProjectSettings(db, request.projectId);
  if (settings.archived) return no("the project is archived", null, "Restore the project, then press Continue.");
  const config = readTeam(db, request.projectId).team[request.role];
  const problem = configProblem(listConnections(db), config);
  if (problem) return no(`the ${request.role}'s configuration is unavailable: ${problem}`, "role", `Choose the ${request.role}'s model again.`);
  const limits = readLimits(db);
  const u = usage(db);
  const cost = UNITS[billingOf(listConnections(db), config)];
  if (limits.maxRunsTotal !== null && u.runsTotal >= limits.maxRunsTotal) return inLimits("the workspace run limit is reached");
  if ((u.runsByProject.get(request.projectId) ?? 0) >= (settings.maxRuns ?? Infinity)) return inProject("the project run limit is reached");
  if (u.unitsTotal + cost > limits.budgetUnits) return inLimits("the workspace budget of run units is used up (Limits)");
  if ((u.unitsByProject.get(request.projectId) ?? 0) + cost > settings.budgetUnits) return inProject("the project budget of run units is used up (project settings)");
  // Nothing that could cost something starts on a team's choice the owner has not made (D9): not one that was there
  // before, not the default, and not one that became chargeable because its connection now pays differently.
  const owed = request.viaConnection ? undefined : chargeableChoices(db, request.projectId).find((c) => c.role === request.role && c.decided === null);
  if (owed) return no(`the ${request.role}'s model, ${owed.modelName}, is chargeable (${BILLED[owed.billing]}) and no decision of yours is recorded for it: choose the model for this role again to make that decision`, "role", `Choose the ${request.role}'s model again.`);

  if (u.running.length >= limits.maxAgentSlots) return later("waiting for a free agent slot");
  // The resource limits (NEXUS-06) apply as well: whichever is stricter wins.
  const resources = effectiveLimits(db, { projectId: request.projectId, assignmentId: request.assignmentId });
  const assignment = getRow<{ cycle: number }>(db, "SELECT correction_cycle AS cycle FROM assignments WHERE project_id=? AND id=?", request.projectId, request.assignmentId);
  if (request.step === "CORRECTION" && (assignment?.cycle ?? 0) > resources.correctionCycles) return inLimits(`the limit of ${resources.correctionCycles} correction cycles is reached`);
  const turns = getRow<{ total: number }>(db, "SELECT COALESCE(SUM(turns), 0) AS total FROM agent_runs WHERE project_id=? AND assignment_id=?", request.projectId, request.assignmentId)!.total;
  if (turns >= resources.agentTurns) return inLimits(`the turn limit of ${resources.agentTurns} for this assignment is reached`);
  if (u.running.length >= resources.concurrentAgents) return later("waiting for a free agent slot");
  const took = runTime(db, request.projectId, request.assignmentId);
  const left = resources.assignmentMinutes * 60_000 - Math.round(took);
  if (left < 1_000) return inLimits(`the run time limit of ${resources.assignmentMinutes} ${resources.assignmentMinutes === 1 ? "minute" : "minutes"} for this assignment is used up`);
  const active = new Set(u.running.map((r) => r.projectId));
  if (!active.has(request.projectId) && active.size >= Math.min(limits.maxActiveProjects, resources.concurrentProjects)) return later("waiting: the most projects are already active");
  if (u.running.filter((r) => r.projectId === request.projectId).length >= settings.agentSlots) return later("waiting for this project's agent slot");
  if (u.running.filter((r) => r.providerId === config.providerId).length >= limits.providerSlots) return later(`waiting: ${providerById(config.providerId)!.name} is at its limit`);
  // A limit no single step can reach bounds nothing.
  return left >= STEP_TIME_CEILING_MS ? { ok: true } : { ok: true, maxMs: left };
}

export function runHooks(db: Db): EngineHooks {
  return {
    admit: (request) => admit(db, request),
    runPrepared: (info) => {
      const config = readTeam(db, info.projectId).team[info.role];
      const connection = listConnections(db).find((c) => c.id === config.connectionId)!; // admit() has just checked it
      const model = modelById(config.providerId, config.modelId)!;
      const billing = billingOf([connection], config);
      const provider = providerById(config.providerId)!;
      const effort = decideEffort({
        configured: config.effort, supported: model.efforts, role: info.role,
        exempt: exemptFromAuto({ inference: inferenceAt(provider.kind, connection.fields.endpoint), chargeable: chargeable(billing) }),
        task: { step: info.step, texts: info.task?.texts ?? [], context: info.task?.context ?? [], cycle: info.task?.cycle ?? 0 },
        chargeable: chargeable(billing),
        settings: effortSettings(db, info.projectId), grant: effortGrant(db, info.projectId, info.assignmentId)?.level ?? null,
      });
      const record: RunConfig = {
        role: info.role, providerId: config.providerId, providerName: provider.name,
        connectionId: connection.id, connectionName: connection.name, modelId: model.id, modelName: model.name,
        effort: effort.applied, billing, units: UNITS[billing],
      };
      recordEffort(db, info.runId, { ...effort, role: info.role, step: info.step, providerId: provider.id, modelId: model.id, at: new Date().toISOString(), via: "simulated", observed: null });
      db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(KEY(info.runId), JSON.stringify(record)); // insert only: a run's record never changes
    },
  };
}
