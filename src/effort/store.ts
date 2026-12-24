/**
 * The owner's effort settings and approvals, and the record of each run's decision (NEXUS-10). Kept in the meta table as
 * the rest of the workspace configuration is. A run's record is written once and never changed.
 */
import { allRows, getRow, type Db } from "../db.ts";
import type { Role } from "../agents.ts";
import { NexusError } from "../errors.ts";
import type { BillingSource } from "../providers/types.ts";
import { CATALOGUE, modelOf, type Catalogue } from "../providers/catalogue.ts";
import { chargeableConnection } from "../workspace/catalogue.ts";
import { exemptFromAuto } from "./exempt.ts";
import { decideEffort, DEFAULT_EFFORT_SETTINGS, isLevel, parseEffortSettings, type EffortDecision, type EffortSettings, type EffortTask, type Level } from "./policy.ts";

const SETTINGS = (projectId: string): string => `effort_settings:${projectId}`;
const GRANT = (projectId: string, assignmentId: string): string => `effort_grant:${projectId}/${assignmentId}`;
const RUN = (runId: string): string => `run_effort:${runId}`;

function read<T>(db: Db, key: string): T | null {
  const row = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", key);
  return row ? (JSON.parse(row.value) as T) : null;
}
const write = (db: Db, key: string, value: unknown): void => {
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
};

export const effortSettings = (db: Db, projectId: string): EffortSettings => ({ ...DEFAULT_EFFORT_SETTINGS, ...read<Partial<EffortSettings>>(db, SETTINGS(projectId)) });
export function saveEffortSettings(db: Db, projectId: string, change: unknown): EffortSettings {
  const next = parseEffortSettings(change, effortSettings(db, projectId));
  write(db, SETTINGS(projectId), next);
  return next;
}

/** The owner's approval for one assignment to go above the level that needs one. */
export interface EffortGrant { level: Level; at: string; by: string; assurance: string }
export const effortGrant = (db: Db, projectId: string, assignmentId: string): EffortGrant | null => read<EffortGrant>(db, GRANT(projectId, assignmentId));
/** `level: null` takes the approval back. */
export function grantEffort(db: Db, projectId: string, assignmentId: string, level: unknown, by: Omit<EffortGrant, "level">): EffortGrant | null {
  if (level !== null && !isLevel(level)) throw new NexusError("INVALID_INPUT", "approve a reasoning setting by its name, or null to take the approval back");
  const grant = level === null ? null : { level, ...by };
  write(db, GRANT(projectId, assignmentId), grant);
  return grant;
}

export interface EffortRecord extends EffortDecision {
  role: Role; step: string; providerId: string; modelId: string; at: string;
  /** "simulated": no program was given it. "program": it was to be on the provider program's command line. */
  via: "simulated" | "program";
  /** No program or provider reports a reasoning setting back. */
  observed: null;
}
/** Once per run: what was decided first stands. */
export function recordEffort(db: Db, runId: string, record: EffortRecord): void {
  db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)").run(RUN(runId), JSON.stringify(record));
}
export const runEffort = (db: Db, runId: string): EffortRecord | null => read<EffortRecord>(db, RUN(runId));

/**
 * The decision for one run of a provider connection, from the connection's setting, the model's and the project's. A check
 * belongs to no project and is administrative work: the least the model takes.
 */
export function connectionEffort(input: {
  connection: { adapterId: string; model: string; effort?: string; billingAllowed: readonly BillingSource[] };
  task: EffortTask; role: Role; settings: Readonly<EffortSettings>; grant: Level | null;
  /** The list as it is now, with what was found on this computer: the model is looked up in it under the connection's own provider (NEXUS-15C, F4). */
  catalogue?: Catalogue;
}): EffortDecision {
  const model = modelOf(input.connection, input.catalogue ?? CATALOGUE);
  const chargeable = model?.chargeable === true || chargeableConnection(input.connection);
  return decideEffort({
    configured: input.connection.effort ?? null, supported: model?.efforts ?? [], role: input.role, task: input.task, settings: input.settings, grant: input.grant,
    chargeable, exempt: exemptFromAuto({ inference: model?.inference ?? "hosted", chargeable }),
  });
}

export type EffortHistoryRow = EffortRecord & { runId: string; assignmentId: string };
/** The latest decisions of a project, newest first. */
export function effortHistory(db: Db, projectId: string, limit: number): EffortHistoryRow[] {
  return allRows<{ id: string; assignment_id: string; value: string }>(db,
    "SELECT r.id, r.assignment_id, m.value FROM agent_runs r JOIN meta m ON m.key = 'run_effort:' || r.id WHERE r.project_id=? ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?", projectId, limit)
    .map((row) => ({ ...(JSON.parse(row.value) as EffortRecord), runId: row.id, assignmentId: row.assignment_id }));
}

/** The approvals of a project that stand. */
export function effortGrants(db: Db, projectId: string): Array<EffortGrant & { assignmentId: string }> {
  const prefix = GRANT(projectId, "");
  return allRows<{ key: string; value: string }>(db, "SELECT key, value FROM meta WHERE substr(key, 1, ?) = ?", prefix.length, prefix)
    .flatMap((row) => {
      const grant = JSON.parse(row.value) as EffortGrant | null;
      return grant === null ? [] : [{ ...grant, assignmentId: row.key.slice(prefix.length) }];
    });
}
