/**
 * The durable record of provider connections and runs: the owner's approvals and refusals, what was checked, every run,
 * every tool request, token event and usage figure. It is a database of its own beside the workflow's, so that an existing
 * operational database is neither changed nor made unreadable. Entries are only added; a run may only go from unfinished
 * to finished. There are no migrations: another version is refused.
 */
import { stillRuns } from "../capabilities/connection.ts";
import { randomBytes } from "node:crypto";
import type { Admission } from "../providers/admission.ts";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { Connection, ConnectionFacts, Evidence } from "../capabilities/connection.ts";
import { NexusError } from "../errors.ts";
import type { Role } from "../execution/types.ts";
import type { ToolRecord, Usage } from "../providers/types.ts";
import { bounded, redact, scrubPaths } from "../redact.ts";
import type { ToolServerEvent } from "../toolserver/server.ts";

export const PROVIDER_SCHEMA_VERSION = 1;

export interface RunStart {
  runId: string; projectId: string; assignmentId: string; sessionId: string; role: Role; step: string;
  connectionId: string;
  /** The digest of the connection the run was made with. */
  configuration: string;
}
export type RunStatus = "running" | "completed" | "blocked" | "failed" | "cancelled" | "interrupted";
export interface RunEnd {
  status: Exclude<RunStatus, "running" | "interrupted">; code: string; reason: string; turns: number; usage: Usage;
  /** What NEXUS found in the workspace when the run ended: not the provider's word for it. */
  workspaceDigest?: string;
}
export interface RunRecord extends RunStart {
  status: RunStatus; code: string; reason: string; turns: number; usage: Usage | null; workspaceDigest: string | null;
  startedAt: string; endedAt: string | null;
}
export type CheckedFacts = Pick<ConnectionFacts, "authentication" | "model" | "toolMediation" | "billing">;
export interface ApprovalEntry {
  id: string; connectionId: string; configuration: string; connection: unknown; by: string; assurance: string; expiresAt: string;
}
export interface DecisionEntry { action: string; connectionId: string; outcome: "accepted" | "rejected"; code: string; principal: unknown }
/** `unreported`: ended runs that reported no usage. The token totals leave them out, so it is said how many there are. */
export interface UsageTotals extends Usage { runs: number; unreported?: number }
/**
 * `reportedCostUsd` adds up every cost that was reported, also of a run whose other reports left it out; `costUsdEstimate`
 * is null when any run's is not known. `unknownCost`: ended runs a provider was asked to do whose cost is not known: it was
 * not reported in full, or the run ended without a result. It is left out where there are none.
 */
export interface ConnectionUsage extends UsageTotals { reportedCostUsd: number; unknownCost?: number }
export interface UsageReport { inputTokens: number; outputTokens: number; costUsdEstimate: number | null }
/** An ended run or check of which it is not known what it cost, and which the owner has not settled. */
export interface UnknownCost {
  kind: "run" | "check"; ref: string; connectionId: string; projectId: string | null; at: string;
  /** What it did report, which counts already; null for a check, whose reports are kept by themselves. */
  reportedUsd: number | null;
}
/** An operation whose unknown cost the owner has settled, with all that has been added. */
export interface SettledCost { kind: UnknownCost["kind"]; ref: string; connectionId: string; projectId: string | null; at: string; settledUsd: number }
/** The owner's statement of what an operation cost beyond what it reported, with what it rests on. */
export interface Reconciliation {
  kind: UnknownCost["kind"]; ref: string; additionalUsd: number; evidence: string; reason: string; by: string; assurance: string;
}
export interface SavedConnection { name: string; about: string; connection: Connection; by: string; removed: boolean }

const APPEND_ONLY = ["approvals", "revocations", "decisions", "evidence", "tool_calls", "token_events"];
/**
 * Added by NEXUS-08 beside the tables of version 1, which are unchanged: a record written before reads as it did, and code
 * of before ignores these. The connections the owner made, in every version of each, and what runs reported as they ran.
 */
const ADDED = `
CREATE TABLE IF NOT EXISTS connection_versions(
  seq INTEGER PRIMARY KEY, connection_id TEXT NOT NULL, name TEXT NOT NULL, about TEXT NOT NULL, connection_json TEXT NOT NULL,
  saved_by TEXT NOT NULL, removed INTEGER NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reservations(run_id TEXT PRIMARY KEY, amount REAL NOT NULL);
CREATE TABLE IF NOT EXISTS check_costs(seq INTEGER PRIMARY KEY, connection_id TEXT NOT NULL, cost_usd REAL, at TEXT NOT NULL);
-- What a connection check may still cost while it runs, and what it has reported. A row left over is a check never seen to end.
CREATE TABLE IF NOT EXISTS check_holds(
  check_id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, amount REAL NOT NULL, chargeable INTEGER NOT NULL,
  told REAL NOT NULL DEFAULT 0, reported INTEGER NOT NULL DEFAULT 0, costless INTEGER NOT NULL DEFAULT 0);
-- The owner's settlement of a cost nobody reported, and any later entry that corrects it upwards. Entries add; none is
-- changed. The record of the operation itself is not touched.
CREATE TABLE IF NOT EXISTS reconciliations(
  seq INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('run','check')), ref TEXT NOT NULL, connection_id TEXT NOT NULL, project_id TEXT,
  additional_usd REAL NOT NULL CHECK(additional_usd >= 0), evidence TEXT NOT NULL, reason TEXT NOT NULL, decided_by TEXT NOT NULL, assurance TEXT NOT NULL,
  at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_reports(
  seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost_usd REAL, at TEXT NOT NULL);
${["connection_versions", "usage_reports", "reconciliations"].map((t) => `
CREATE TRIGGER IF NOT EXISTS ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;`).join("")}
`;
const DDL = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE approvals(
  id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, configuration TEXT NOT NULL, connection_json TEXT NOT NULL,
  approved_by TEXT NOT NULL, assurance TEXT NOT NULL, approved_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE revocations(seq INTEGER PRIMARY KEY, approval_id TEXT NOT NULL REFERENCES approvals(id), revoked_by TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE decisions(seq INTEGER PRIMARY KEY, action TEXT NOT NULL, connection_id TEXT NOT NULL, outcome TEXT NOT NULL, code TEXT NOT NULL, principal_json TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE evidence(seq INTEGER PRIMARY KEY, connection_id TEXT NOT NULL, configuration TEXT NOT NULL, facts_json TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE runs(
  run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, assignment_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, step TEXT NOT NULL,
  connection_id TEXT NOT NULL, configuration TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','completed','blocked','failed','cancelled','interrupted')),
  code TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', turns INTEGER NOT NULL DEFAULT 0, usage_json TEXT, workspace_digest TEXT,
  started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE tool_calls(seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, call_seq INTEGER NOT NULL, tool TEXT NOT NULL, subject TEXT NOT NULL, input_sha256 TEXT NOT NULL, outcome TEXT NOT NULL, code TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE token_events(seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, type TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE checks(seq INTEGER PRIMARY KEY, nonce TEXT NOT NULL, at TEXT NOT NULL);
CREATE TRIGGER runs_no_delete BEFORE DELETE ON runs BEGIN SELECT RAISE(ABORT, 'runs is append-only'); END;
CREATE TRIGGER runs_finished BEFORE UPDATE ON runs WHEN OLD.status <> 'running' BEGIN SELECT RAISE(ABORT, 'a finished run cannot change'); END;
CREATE TRIGGER runs_binding BEFORE UPDATE OF run_id, project_id, assignment_id, session_id, role, step, connection_id, configuration, started_at ON runs
  BEGIN SELECT RAISE(ABORT, 'what a run is cannot change'); END;
${APPEND_ONLY.map((t) => `
CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;
CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;`).join("")}
`;

interface RunRow {
  run_id: string; project_id: string; assignment_id: string; session_id: string; role: Role; step: string; connection_id: string; configuration: string;
  status: RunStatus; code: string; reason: string; turns: number; usage_json: string | null; workspace_digest: string | null; started_at: string; ended_at: string | null;
}
const toRun = (r: RunRow): RunRecord => ({
  runId: r.run_id, projectId: r.project_id, assignmentId: r.assignment_id, sessionId: r.session_id, role: r.role, step: r.step,
  connectionId: r.connection_id, configuration: r.configuration, status: r.status, code: r.code, reason: r.reason, turns: r.turns,
  usage: r.usage_json === null ? null : JSON.parse(r.usage_json) as Usage, workspaceDigest: r.workspace_digest, startedAt: r.started_at, endedAt: r.ended_at,
});
function totals(runs: readonly RunRecord[]): UsageTotals {
  const total: UsageTotals = { runs: runs.length, reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: runs.length ? 0 : null };
  for (const { status, usage } of runs) {
    if (status !== "running" && !usage?.reports) total.unreported = (total.unreported ?? 0) + 1;
    total.reports += usage?.reports ?? 0;
    total.inputTokens += usage?.inputTokens ?? 0;
    total.outputTokens += usage?.outputTokens ?? 0;
    if (usage?.cachedInputTokens !== undefined) total.cachedInputTokens = (total.cachedInputTokens ?? 0) + usage.cachedInputTokens;
    if (usage?.cachedPartial) total.cachedPartial = true;
    total.costUsdEstimate = total.costUsdEstimate === null || usage?.costUsdEstimate == null ? null : Math.round((total.costUsdEstimate + usage.costUsdEstimate) * 1e9) / 1e9;
  }
  // Some runs said how much was cached and others did not: the sum is a floor.
  if (total.cachedInputTokens !== undefined && runs.some((r) => r.usage?.reports && r.usage.cachedInputTokens === undefined)) total.cachedPartial = true;
  return total;
}
interface SavedRow { connection_id: string; name: string; about: string; connection_json: string; saved_by: string; removed: number }
const toSaved = (r: SavedRow): SavedConnection => ({ name: r.name, about: r.about, connection: JSON.parse(r.connection_json) as Connection, by: r.saved_by, removed: r.removed === 1 });
/** Reasons can carry words a provider chose: bounded, and without tokens or host paths. */
const clean = (s: string): string => redact(scrubPaths(bounded(s, 4096))).slice(0, 500);

const beyond = (holds: Array<{ amount: number; told: number }>): number =>
  Math.round(holds.reduce((sum, r) => sum + Math.max(0, r.amount - r.told), 0) * 1e9) / 1e9;

/** A run that was cut off keeps what it had reported, which is not what it cost. */
const unknownRun = (r: RunRecord, asked: ReadonlySet<string>): boolean =>
  r.status !== "running" && (r.status === "interrupted" || r.usage?.costUsdEstimate == null) && asked.has(r.runId);

export class ProviderStore {
  #db: DatabaseSync;
  #now: () => string;
  #open = true;

  constructor(path: string, now: () => string = () => new Date().toISOString()) {
    this.#now = now;
    this.#db = new DatabaseSync(path);
    try { this.#prepare(path); }
    catch (e) { this.#db.close(); throw e; }
  }

  #prepare(path: string): void {
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA recursive_triggers = ON"); // so INSERT OR REPLACE fires the append-only DELETE triggers
    const hasMeta = this.#get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'");
    const tables = this.#get<{ c: number }>("SELECT count(*) c FROM sqlite_master WHERE type='table'")!.c;
    if (!hasMeta && tables > 0) throw new NexusError("INVALID_INPUT", "this is not a provider record database");
    if (hasMeta) {
      const version = this.#get<{ value: string }>("SELECT value FROM meta WHERE key='provider_schema_version'");
      if (!version) throw new NexusError("INVALID_INPUT", "this is not a provider record database");
      if (Number(version.value) !== PROVIDER_SCHEMA_VERSION) throw new NexusError("INVALID_INPUT", `unsupported provider record version ${version.value} (expected ${PROVIDER_SCHEMA_VERSION})`);
    }
    if (path !== ":memory:") {
      this.#db.exec("PRAGMA journal_mode = WAL");
      this.#db.exec("PRAGMA synchronous = FULL"); // what was recorded before an action is on disk when it happens
    }
    if (hasMeta) { this.#db.exec(ADDED); return; }
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec(DDL);
      this.#db.exec(ADDED);
      this.#run("INSERT INTO meta(key,value) VALUES('provider_schema_version',?)", String(PROVIDER_SCHEMA_VERSION));
      this.#db.exec("COMMIT");
    } catch (e) { this.#db.exec("ROLLBACK"); throw e; }
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#db.close();
  }

  // Runs.

  beginRun(r: RunStart): void {
    this.#run("INSERT INTO runs(run_id,project_id,assignment_id,session_id,role,step,connection_id,configuration,status,started_at) VALUES(?,?,?,?,?,?,?,?,'running',?)",
      r.runId, r.projectId, r.assignmentId, r.sessionId, r.role, r.step, r.connectionId, r.configuration, this.#now());
  }

  finishRun(runId: string, end: RunEnd): void {
    const done = this.#run("UPDATE runs SET status=?, code=?, reason=?, turns=?, usage_json=?, workspace_digest=?, ended_at=? WHERE run_id=? AND status='running'",
      end.status, end.code, clean(end.reason), end.turns, JSON.stringify(end.usage), end.workspaceDigest ?? null, this.#now(), runId);
    if (done === 0) throw new NexusError("INTERNAL", `there is no unfinished run ${runId}`);
  }

  /** Runs that were in flight when the process ended. Nothing is started again. */
  recover(): string[] {
    for (const { check_id } of this.#all<{ check_id: string }>("SELECT check_id FROM check_holds")) this.endCheck(check_id, { ran: true, complete: false });
    const open = this.#all<{ run_id: string }>("SELECT run_id FROM runs WHERE status='running' ORDER BY rowid").map((r) => r.run_id);
    for (const runId of open) {
      // What it had reported it used stays known; without a report it is unknown, not nothing.
      const reports = this.usageReports(runId);
      const usage = reports.length === 0 ? null : JSON.stringify(reports.reduce<Usage>((sum, r) => ({
        reports: sum.reports + 1, inputTokens: sum.inputTokens + r.inputTokens, outputTokens: sum.outputTokens + r.outputTokens,
        costUsdEstimate: sum.costUsdEstimate === null || r.costUsdEstimate === null ? null : Math.round((sum.costUsdEstimate + r.costUsdEstimate) * 1e9) / 1e9,
      }), { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: 0 }));
      this.#run("UPDATE runs SET status='interrupted', code='INTERRUPTED', reason=?, usage_json=?, ended_at=? WHERE run_id=?", "the process ended before the run did", usage, this.#now(), runId);
      // Its token was good only on a port that closed with the process.
      const types = this.tokenEvents(runId).map((e) => e.type);
      if (types.includes("issued") && !types.includes("revoked")) this.noteToken(runId, { type: "revoked", reason: "the process ended" });
    }
    return open;
  }

  /** Written before a provider is asked for anything (supervise.ts): without it, nothing can have been charged. */
  asked(runId: string): boolean {
    return this.#get<{ n: number }>("SELECT 1 n FROM tool_calls WHERE run_id=? AND tool='run' AND outcome='requested' LIMIT 1", runId) !== undefined;
  }

  run(runId: string): RunRecord | null {
    const row = this.#get<RunRow>("SELECT * FROM runs WHERE run_id=?", runId);
    return row ? toRun(row) : null;
  }

  runs(filter: { projectId?: string; assignmentId?: string } = {}): RunRecord[] {
    return this.#all<RunRow>("SELECT * FROM runs ORDER BY rowid").map(toRun)
      .filter((r) => (filter.projectId === undefined || r.projectId === filter.projectId) && (filter.assignmentId === undefined || r.assignmentId === filter.assignmentId));
  }

  /** What NEXUS found in the workspace after the latest completed implementer run: what a review must be of. */
  candidateDigest(projectId: string, assignmentId: string): string | null {
    return this.#get<{ workspace_digest: string }>(
      "SELECT workspace_digest FROM runs WHERE project_id=? AND assignment_id=? AND role='implementer' AND status='completed' AND workspace_digest IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      projectId, assignmentId,
    )?.workspace_digest ?? null;
  }

  noteUsage(runId: string, r: UsageReport): void {
    this.#run("INSERT INTO usage_reports(run_id,input_tokens,output_tokens,cost_usd,at) VALUES(?,?,?,?,?)", runId, r.inputTokens, r.outputTokens, r.costUsdEstimate, this.#now());
  }

  usageReports(runId: string): UsageReport[] {
    return this.#all<{ input_tokens: number; output_tokens: number; cost_usd: number | null }>("SELECT * FROM usage_reports WHERE run_id=? ORDER BY seq", runId)
      .map((r) => ({ inputTokens: r.input_tokens, outputTokens: r.output_tokens, costUsdEstimate: r.cost_usd }));
  }

  /** Sets aside part of a connection's total cost limit for a run: it is counted until the run has ended. */
  reserveCost(runId: string, amount: number): void {
    this.#run("INSERT INTO reservations(run_id,amount) VALUES(?,?)", runId, amount);
  }

  /** What runs and checks that have not ended hold of a connection's limit, beyond what they have reported so far. */
  heldCost(connectionId: string): number {
    const checks = this.#all<{ amount: number; told: number }>("SELECT amount, told FROM check_holds WHERE connection_id=?", connectionId);
    return beyond([...this.#holds("s.connection_id=?", connectionId), ...checks]);
  }

  /** Several writes that are kept together or not at all. Nothing called inside may open a transaction of its own. */
  atomically<T>(work: () => T): T {
    if (this.#db.isTransaction) return work(); // already inside one: it is kept or undone with that
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const out = work();
      this.#db.exec("COMMIT");
      return out;
    } catch (e) {
      try { this.#db.exec("ROLLBACK"); } catch { /* nothing is open any more: the first error is the one to report */ }
      throw e;
    }
  }

  /** Whether a run or a check on a connection has not ended yet. */
  inProgress(connectionId: string): boolean {
    return this.#all("SELECT 1 FROM runs WHERE connection_id=? AND status='running' UNION ALL SELECT 1 FROM check_holds WHERE connection_id=?", connectionId, connectionId).length > 0;
  }

  /** The same for the runs of a project, over all its connections. A check belongs to no project. */
  heldProjectCost(projectId: string): number {
    return beyond(this.#holds("s.project_id=?", projectId));
  }

  #holds(where: "s.connection_id=?" | "s.project_id=?", value: string): Array<{ amount: number; told: number }> {
    return this.#all<{ amount: number; told: number }>(
      `SELECT r.amount, (SELECT total(cost_usd) FROM usage_reports u WHERE u.run_id=r.run_id) told FROM reservations r JOIN runs s ON s.run_id=r.run_id WHERE ${where} AND s.status='running'`, value);
  }

  /** What a connection check cost, where it could cost something. Null: it was not reported. */
  noteCheckCost(connectionId: string, costUsd: number | null): void {
    this.#run("INSERT INTO check_costs(connection_id,cost_usd,at) VALUES(?,?,?)", connectionId, costUsd, this.#now());
  }

  /** Sets aside what a check may cost, before its program is started. */
  holdCheck(checkId: string, connectionId: string, amount: number, chargeable: boolean): void {
    this.#run("INSERT INTO check_holds(check_id,connection_id,amount,chargeable) VALUES(?,?,?,?)", checkId, connectionId, amount, chargeable ? 1 : 0);
  }

  /** A usage report of a running check, kept as it arrives. */
  noteCheckUsage(checkId: string, costUsd: number | null): void {
    this.#run("UPDATE check_holds SET told=round(told+?,9), reported=reported+?, costless=costless+? WHERE check_id=?",
      costUsd ?? 0, costUsd === null ? 0 : 1, costUsd === null ? 1 : 0, checkId);
  }

  /**
   * Releases a check's hold and records what it cost. A check that did not end as it should, or left a cost out, keeps
   * what it reported and is also recorded as unknown; one whose program never ran cost nothing.
   */
  endCheck(checkId: string, ended: { ran: boolean; complete: boolean }): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const held = this.#get<{ connection_id: string; chargeable: number; told: number; reported: number; costless: number }>("SELECT * FROM check_holds WHERE check_id=?", checkId);
      if (held && ended.ran) {
        const note = (cost: number | null): void => { this.noteCheckCost(held.connection_id, cost); };
        if (held.reported > 0) note(held.told);
        const whole = ended.complete && held.costless === 0 && held.reported > 0;
        if (!whole && (held.reported > 0 || held.chargeable === 1)) note(null);
      }
      this.#run("DELETE FROM check_holds WHERE check_id=?", checkId);
      this.#db.exec("COMMIT");
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Everything recorded for one connection, over every project. */
  connectionUsage(connectionId: string): ConnectionUsage {
    const checks = this.#all<{ seq: number; cost_usd: number | null }>("SELECT seq, cost_usd FROM check_costs WHERE connection_id=?", connectionId);
    // What a check in flight has reported counts as it is reported.
    const running = this.#all<{ cost_usd: number }>("SELECT told cost_usd FROM check_holds WHERE connection_id=?", connectionId);
    return this.#usageOf(this.runs().filter((r) => r.connectionId === connectionId), [...checks, ...running]);
  }

  /** Everything recorded for one project's runs, over every connection. */
  projectCost(projectId: string): ConnectionUsage {
    return this.#usageOf(this.runs({ projectId }), []);
  }

  #usageOf(runs: RunRecord[], checks: Array<{ seq?: number; cost_usd: number | null }>): ConnectionUsage {
    const settled = this.#settled();
    const told = new Map(this.#all<{ run_id: string; cost: number }>("SELECT run_id, total(cost_usd) cost FROM usage_reports GROUP BY run_id").map((r) => [r.run_id, r.cost]));
    // Written before a provider is asked for anything (supervise.ts): without it, nothing can have been charged.
    const asked = new Set(this.#all<{ run_id: string }>("SELECT DISTINCT run_id FROM tool_calls WHERE tool='run' AND outcome='requested'").map((r) => r.run_id));
    // What the owner settled is added to what was reported: it can never lower it.
    const reported = runs.reduce((sum, r) => sum + Math.max(told.get(r.runId) ?? 0, r.usage?.costUsdEstimate ?? 0) + (settled.get(`run:${r.runId}`) ?? 0), 0)
      + checks.reduce((sum, c) => sum + (c.cost_usd ?? settled.get(`check:${c.seq}`) ?? 0), 0);
    const unknown = runs.filter((r) => unknownRun(r, asked) && !settled.has(`run:${r.runId}`)).length
      + checks.filter((c) => c.cost_usd === null && !settled.has(`check:${c.seq}`)).length;
    return { ...totals(runs), reportedCostUsd: Math.round(reported * 1e9) / 1e9, ...(unknown ? { unknownCost: unknown } : {}) };
  }

  #settled(): Map<string, number> {
    return new Map(this.#all<{ kind: string; ref: string; usd: number }>("SELECT kind, ref, total(additional_usd) usd FROM reconciliations GROUP BY kind, ref").map((r) => [`${r.kind}:${r.ref}`, r.usd]));
  }

  /** Every ended operation whose cost is not known and not settled, over every connection. */
  unknownCosts(): UnknownCost[] {
    const settled = this.#settled();
    const asked = new Set(this.#all<{ run_id: string }>("SELECT DISTINCT run_id FROM tool_calls WHERE tool='run' AND outcome='requested'").map((r) => r.run_id));
    const told = new Map(this.#all<{ run_id: string; cost: number }>("SELECT run_id, total(cost_usd) cost FROM usage_reports GROUP BY run_id").map((r) => [r.run_id, r.cost]));
    const runs = this.runs().filter((r) => unknownRun(r, asked) && !settled.has(`run:${r.runId}`)).map((r): UnknownCost => ({
      kind: "run", ref: r.runId, connectionId: r.connectionId, projectId: r.projectId, at: r.endedAt ?? r.startedAt,
      reportedUsd: Math.max(told.get(r.runId) ?? 0, r.usage?.costUsdEstimate ?? 0),
    }));
    const checks = this.#all<{ seq: number; connection_id: string; at: string }>("SELECT seq, connection_id, at FROM check_costs WHERE cost_usd IS NULL ORDER BY seq")
      .filter((c) => !settled.has(`check:${c.seq}`))
      .map((c): UnknownCost => ({ kind: "check", ref: String(c.seq), connectionId: c.connection_id, projectId: null, at: c.at, reportedUsd: null }));
    return [...runs, ...checks];
  }

  /** What has been settled, with the sum of its entries. */
  settledCosts(): SettledCost[] {
    const found = new Map<string, SettledCost>();
    for (const r of this.reconciliations()) {
      const key = `${r.kind}:${r.ref}`;
      const before = found.get(key);
      if (before) before.settledUsd += r.additionalUsd;
      else found.set(key, { kind: r.kind, ref: r.ref, connectionId: r.connectionId, projectId: r.projectId, at: r.at, settledUsd: r.additionalUsd });
    }
    return [...found.values()];
  }

  /**
   * Keeps the owner's entry for one operation whose cost was not known: the one that settles it, or a later one that adds to
   * what was recorded. What is running, and what never had an unknown cost, has no entry.
   */
  reconcile(r: Reconciliation): void {
    const same = (u: { kind: string; ref: string }): boolean => u.kind === r.kind && u.ref === r.ref;
    const open = this.unknownCosts().find(same);
    const found = open ?? this.settledCosts().find(same);
    if (!found) throw new NexusError("INVALID_INPUT", "there is no unknown cost of that run or check");
    if (!open && r.additionalUsd === 0) throw new NexusError("INVALID_INPUT", "its cost is recorded already; a further entry adds an amount to it");
    if (!(Number.isFinite(r.additionalUsd) && r.additionalUsd >= 0 && r.additionalUsd <= 1_000_000)) throw new NexusError("INVALID_INPUT", "the amount must be a number of USD from 0 to 1,000,000");
    const [evidence, reason] = [clean(r.evidence).trim(), clean(r.reason).trim()];
    if (!evidence || !reason) throw new NexusError("INVALID_INPUT", "say what the amount rests on, and why it is settled");
    this.#run("INSERT INTO reconciliations(kind,ref,connection_id,project_id,additional_usd,evidence,reason,decided_by,assurance,at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      found.kind, found.ref, found.connectionId, found.projectId, r.additionalUsd, evidence, reason, r.by, r.assurance, this.#now());
  }

  reconciliations(): Array<Reconciliation & { connectionId: string; projectId: string | null; at: string }> {
    return this.#all<{ kind: UnknownCost["kind"]; ref: string; connection_id: string; project_id: string | null; additional_usd: number; evidence: string; reason: string; decided_by: string; assurance: string; at: string }>(
      "SELECT * FROM reconciliations ORDER BY seq",
    ).map((r) => ({ kind: r.kind, ref: r.ref, connectionId: r.connection_id, projectId: r.project_id, additionalUsd: r.additional_usd, evidence: r.evidence, reason: r.reason, by: r.decided_by, assurance: r.assurance, at: r.at }));
  }

  usage(projectId: string, assignmentId?: string): UsageTotals {
    return totals(this.runs({ projectId, ...(assignmentId === undefined ? {} : { assignmentId }) }));
  }

  // Connections the owner made. Every version is kept; the latest says what there is now.

  saveConnection(c: SavedConnection): void {
    this.#run("INSERT INTO connection_versions(connection_id,name,about,connection_json,saved_by,removed,at) VALUES(?,?,?,?,?,?,?)",
      c.connection.id, c.name, c.about, JSON.stringify(c.connection), c.by, c.removed ? 1 : 0, this.#now());
  }

  /** The latest version of one, removed or not. */
  savedConnection(id: string): SavedConnection | null {
    const row = this.#get<SavedRow>("SELECT * FROM connection_versions WHERE connection_id=? ORDER BY seq DESC LIMIT 1", id);
    return row ? toSaved(row) : null;
  }

  savedConnections(): SavedConnection[] {
    return this.#all<SavedRow>("SELECT * FROM connection_versions WHERE seq IN (SELECT max(seq) FROM connection_versions GROUP BY connection_id) ORDER BY (SELECT min(seq) FROM connection_versions v WHERE v.connection_id=connection_versions.connection_id)")
      .map(toSaved).filter((c) => !c.removed);
  }

  // Tool requests and tokens. Each is on disk when the call returns.

  record(e: ToolRecord): void {
    this.#run("INSERT INTO tool_calls(run_id,call_seq,tool,subject,input_sha256,outcome,code,at) VALUES(?,?,?,?,?,?,?,?)",
      e.runId, e.seq, e.tool, e.subject, e.inputSha256, e.outcome, e.code, e.at);
  }

  /** How many permission requests of an assignment were refused because its owner was away. */
  refusedUnattended(projectId: string, assignmentId: string): number {
    return this.#get<{ n: number }>("SELECT count(*) n FROM tool_calls t JOIN runs r ON r.run_id=t.run_id WHERE r.project_id=? AND r.assignment_id=? AND t.code='UNATTENDED'", projectId, assignmentId)?.n ?? 0;
  }

  calls(runId: string): ToolRecord[] {
    return this.#all<{ run_id: string; call_seq: number; tool: string; subject: string; input_sha256: string; outcome: ToolRecord["outcome"]; code: string; at: string }>(
      "SELECT * FROM tool_calls WHERE run_id=? ORDER BY seq", runId,
    ).map((r) => ({ runId: r.run_id, seq: r.call_seq, tool: r.tool, subject: r.subject, inputSha256: r.input_sha256, outcome: r.outcome, code: r.code, at: r.at }));
  }

  noteToken(runId: string, e: ToolServerEvent): void {
    this.#run("INSERT INTO token_events(run_id,type,reason,at) VALUES(?,?,?,?)", runId, e.type, clean(e.reason), this.#now());
  }

  tokenEvents(runId: string): Array<{ type: ToolServerEvent["type"]; reason: string; at: string }> {
    return this.#all("SELECT type, reason, at FROM token_events WHERE run_id=? ORDER BY seq", runId);
  }

  // The owner's consents to live runs (NEXUS-15): kept, so that a restart does not ask for them again; withdrawn by the owner, or used up.
  liveConsents(): Admission[] {
    const row = this.#get<{ value: string }>("SELECT value FROM meta WHERE key='live_consents'");
    const all: unknown = row ? JSON.parse(row.value) : [];
    return Array.isArray(all) ? all as Admission[] : [];
  }
  saveLiveConsents(all: Admission[]): void {
    this.#run("INSERT INTO meta(key,value) VALUES('live_consents',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(all));
  }

  // What was found of the providers on this computer the last time NEXUS looked (NEXUS-15): versions and models. Not evidence of anything.
  foundProviders(): unknown[] {
    const row = this.#get<{ value: string }>("SELECT value FROM meta WHERE key='found_providers'");
    try { const all: unknown = row ? JSON.parse(row.value) : []; return Array.isArray(all) ? all : []; } catch { return []; }
  }
  saveFoundProviders(all: unknown[]): void {
    this.#run("INSERT INTO meta(key,value) VALUES('found_providers',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(all));
  }

  // Approvals and checks.

  addApproval(a: ApprovalEntry): void {
    this.#run("INSERT INTO approvals(id,connection_id,configuration,connection_json,approved_by,assurance,approved_at,expires_at) VALUES(?,?,?,?,?,?,?,?)",
      a.id, a.connectionId, a.configuration, JSON.stringify(a.connection), a.by, a.assurance, this.#now(), a.expiresAt);
  }

  revoke(approvalId: string, by: string, reason: string): void {
    if (!this.#get("SELECT 1 FROM approvals WHERE id=?", approvalId)) throw new NexusError("INVALID_INPUT", `there is no such approval: ${approvalId}`);
    this.#run("INSERT INTO revocations(approval_id,revoked_by,reason,at) VALUES(?,?,?,?)", approvalId, by, clean(reason), this.#now());
  }

  /** The approval of exactly this configuration that still holds, in the form readiness asks for. */
  activeApproval(connectionId: string, configuration: string, now: string): ConnectionFacts["approval"] {
    const row = this.#all<{ expires_at: string }>(
      "SELECT expires_at FROM approvals WHERE connection_id=? AND configuration=? AND id NOT IN (SELECT approval_id FROM revocations) ORDER BY rowid DESC",
      connectionId, configuration,
    ).find((r) => stillRuns(r.expires_at, now));
    return row ? { by: "owner", configuration, expiresAt: row.expires_at } : undefined;
  }

  approvals(connectionId: string): Array<{ id: string; configuration: string; by: string; assurance: string; approvedAt: string; expiresAt: string; revoked: boolean }> {
    return this.#all<{ id: string; configuration: string; approved_by: string; assurance: string; approved_at: string; expires_at: string; revoked: number }>(
      "SELECT id, configuration, approved_by, assurance, approved_at, expires_at, EXISTS(SELECT 1 FROM revocations r WHERE r.approval_id=approvals.id) revoked FROM approvals WHERE connection_id=? ORDER BY rowid",
      connectionId,
    ).map((r) => ({ id: r.id, configuration: r.configuration, by: r.approved_by, assurance: r.assurance, approvedAt: r.approved_at, expiresAt: r.expires_at, revoked: r.revoked === 1 }));
  }

  noteDecision(d: DecisionEntry): void {
    this.#run("INSERT INTO decisions(action,connection_id,outcome,code,principal_json,at) VALUES(?,?,?,?,?,?)",
      d.action, d.connectionId, d.outcome, d.code, JSON.stringify(d.principal ?? null), this.#now());
  }

  decisions(connectionId: string): Array<{ action: string; outcome: string; code: string; at: string }> {
    return this.#all("SELECT action, outcome, code, at FROM decisions WHERE connection_id=? ORDER BY seq", connectionId);
  }

  addEvidence(connectionId: string, configuration: string, facts: CheckedFacts): void {
    this.#run("INSERT INTO evidence(connection_id,configuration,facts_json,at) VALUES(?,?,?,?)", connectionId, configuration, JSON.stringify(facts), this.#now());
  }

  /** What the latest check of exactly this configuration found. */
  evidence(connectionId: string, configuration: string): CheckedFacts | undefined {
    const row = this.#get<{ facts_json: string }>("SELECT facts_json FROM evidence WHERE connection_id=? AND configuration=? ORDER BY seq DESC LIMIT 1", connectionId, configuration);
    return row ? JSON.parse(row.facts_json) as CheckedFacts : undefined;
  }

  /** The records gate, observed: something is written and read back. One row, rewritten: looking must not fill the disk. */
  selfCheck(): Evidence {
    const nonce = randomBytes(8).toString("hex");
    try {
      this.#run("INSERT OR REPLACE INTO checks(seq,nonce,at) VALUES(1,?,?)", nonce, this.#now());
      const back = this.#get("SELECT 1 FROM checks WHERE nonce=?", nonce);
      return { result: back ? "passed" : "failed", basis: "observed", detail: back ? "an entry was written and read back" : "an entry could not be read back" };
    } catch (e) {
      return { result: "failed", basis: "observed", detail: clean((e as Error).message) };
    }
  }

  #get<T>(sql: string, ...params: SQLInputValue[]): T | undefined { return this.#db.prepare(sql).get(...params) as T | undefined; }
  #all<T>(sql: string, ...params: SQLInputValue[]): T[] { return this.#db.prepare(sql).all(...params) as T[]; }
  #run(sql: string, ...params: SQLInputValue[]): number { return Number(this.#db.prepare(sql).run(...params).changes); }
}
