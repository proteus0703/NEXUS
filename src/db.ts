import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export type Db = DatabaseSync;

/**
 * The one place untyped SQLite rows become typed rows. Rows are only ever read from tables whose DDL is in this
 * file, so each call site names the row interface that matches its SELECT. SQLite itself is trusted here.
 */
export function getRow<T>(db: Db, sql: string, ...params: SQLInputValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function allRows<T>(db: Db, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
/** 2: assignments.interrupted_run_id was added. No migration exists; a version-1 file is refused rather than opened with a missing column. */
export const SCHEMA_VERSION = 2;

const APPEND_ONLY = ["requirement_snapshots", "transitions", "findings", "candidates", "decision_log", "security_events"];

const DDL = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE projects(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_root TEXT NOT NULL,
  config_json TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE requirement_snapshots(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL, digest TEXT NOT NULL, requirements_json TEXT NOT NULL, frozen_at TEXT NOT NULL,
  UNIQUE(project_id, version), UNIQUE(project_id, id));

CREATE TABLE assignments(
  id TEXT NOT NULL, project_id TEXT NOT NULL, title TEXT NOT NULL,
  snapshot_id TEXT NOT NULL, snapshot_digest TEXT NOT NULL,
  state TEXT NOT NULL, suspended_from TEXT, paused_before_halt INTEGER NOT NULL DEFAULT 0, interrupted_run_id TEXT, retry_state TEXT, block_reason TEXT,
  correction_cycle INTEGER NOT NULL DEFAULT 0, max_correction_cycles INTEGER NOT NULL,
  run_count INTEGER NOT NULL DEFAULT 0,
  agents_json TEXT NOT NULL, plan_json TEXT, current_candidate_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(project_id, id),
  FOREIGN KEY(project_id) REFERENCES projects(id),
  FOREIGN KEY(project_id, snapshot_id) REFERENCES requirement_snapshots(project_id, id));

CREATE TABLE agent_sessions(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
  role TEXT NOT NULL, agent_id TEXT NOT NULL, adapter TEXT NOT NULL, status TEXT NOT NULL,
  created_at TEXT NOT NULL, ended_at TEXT,
  UNIQUE(project_id, id),
  FOREIGN KEY(project_id, assignment_id) REFERENCES assignments(project_id, id));

CREATE TABLE agent_runs(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, assignment_id TEXT NOT NULL, session_id TEXT NOT NULL,
  step TEXT NOT NULL, attempt INTEGER NOT NULL, cycle INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','completed','blocked','failed','invalid','interrupted','discarded')),
  input_json TEXT NOT NULL, output_json TEXT, error TEXT, turns INTEGER,
  started_at TEXT NOT NULL, ended_at TEXT,
  FOREIGN KEY(project_id, assignment_id) REFERENCES assignments(project_id, id),
  FOREIGN KEY(project_id, session_id) REFERENCES agent_sessions(project_id, id));
CREATE UNIQUE INDEX one_running_run ON agent_runs(project_id, assignment_id) WHERE status = 'running';

CREATE TABLE candidates(
  id TEXT NOT NULL, project_id TEXT NOT NULL, assignment_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
  run_id TEXT NOT NULL, report_json TEXT NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(project_id, id),
  FOREIGN KEY(project_id, assignment_id) REFERENCES assignments(project_id, id));

CREATE TABLE transitions(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
  from_state TEXT NOT NULL, to_state TEXT NOT NULL, event TEXT NOT NULL, actor TEXT NOT NULL,
  reason TEXT, created_at TEXT NOT NULL,
  FOREIGN KEY(project_id, assignment_id) REFERENCES assignments(project_id, id));

CREATE TABLE findings(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL, run_id TEXT NOT NULL, finding_id TEXT NOT NULL, severity TEXT NOT NULL,
  requirement_ids_json TEXT NOT NULL, description TEXT NOT NULL, evidence_json TEXT NOT NULL, created_at TEXT NOT NULL,
  FOREIGN KEY(project_id, assignment_id) REFERENCES assignments(project_id, id));

CREATE TABLE approval_requests(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('REQUIREMENTS','ACCEPTANCE','INTERVENTION')),
  snapshot_digest TEXT NOT NULL, candidate_id TEXT, candidate_digest TEXT,
  requested_decision TEXT NOT NULL, high_impact INTEGER NOT NULL, payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','awaiting_confirmation','approved','rejected','superseded')),
  confirmation_hash TEXT, created_at TEXT NOT NULL, resolved_at TEXT,
  FOREIGN KEY(project_id, assignment_id) REFERENCES assignments(project_id, id));
CREATE UNIQUE INDEX one_open_request ON approval_requests(project_id, assignment_id)
  WHERE status IN ('pending','awaiting_confirmation');

CREATE TABLE decision_log(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT, project_id TEXT, assignment_id TEXT,
  phase TEXT NOT NULL, verdict TEXT, principal_json TEXT NOT NULL, assurance TEXT NOT NULL,
  claimed_json TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('accepted','rejected')),
  reject_code TEXT, reject_detail TEXT, created_at TEXT NOT NULL);

CREATE TABLE security_events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, assignment_id TEXT,
  type TEXT NOT NULL, detail_json TEXT NOT NULL, created_at TEXT NOT NULL);
`;

function appendOnlyTriggers(): string {
  return APPEND_ONLY.map((t) => `
CREATE TRIGGER ${t}_no_update BEFORE UPDATE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;
CREATE TRIGGER ${t}_no_delete BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;`).join("\n");
}

// The binding of an approval request is immutable; only its status/confirmation/resolution may change.
const REQUEST_GUARD = `
CREATE TRIGGER approval_requests_binding_immutable
BEFORE UPDATE OF id, project_id, assignment_id, kind, snapshot_digest, candidate_id, candidate_digest,
  requested_decision, high_impact, payload_json, created_at ON approval_requests
BEGIN SELECT RAISE(ABORT, 'approval request binding is immutable'); END;
CREATE TRIGGER approval_requests_no_delete BEFORE DELETE ON approval_requests
BEGIN SELECT RAISE(ABORT, 'approval_requests is append-only'); END;
CREATE TRIGGER approval_requests_terminal BEFORE UPDATE OF status ON approval_requests
WHEN OLD.status IN ('approved','rejected','superseded')
BEGIN SELECT RAISE(ABORT, 'a resolved approval request cannot change status'); END;`;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  // Whatever stops the opening, the file is let go of: a damaged one can then be moved aside, as the start-up advice says.
  try { prepare(db, path); }
  catch (e) { db.close(); throw e; }
  return db;
}

function prepare(db: Db, path: string): void {
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA recursive_triggers = ON"); // so INSERT OR REPLACE fires the append-only DELETE triggers
  if (path !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
  }
  const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
  if (!hasMeta) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(DDL);
      db.exec(appendOnlyTriggers());
      db.exec(REQUEST_GUARD);
      db.prepare("INSERT INTO meta(key,value) VALUES('schema_version',?)").run(String(SCHEMA_VERSION));
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  } else {
    const v = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key='schema_version'");
    if (!v || Number(v.value) !== SCHEMA_VERSION) {
      throw new Error(`unsupported schema version ${v?.value} (expected ${SCHEMA_VERSION})`);
    }
  }
}

const depth = new WeakMap<Db, number>();

/** Runs fn in a transaction. Nested calls join the outer transaction. */
export function withTransaction<T>(db: Db, fn: () => T): T {
  const d = depth.get(db) ?? 0;
  if (d > 0) { depth.set(db, d + 1); try { return fn(); } finally { depth.set(db, d); } }
  db.exec("BEGIN IMMEDIATE");
  depth.set(db, 1);
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally { depth.set(db, 0); }
}
