/**
 * The execution layer's own database (root/execution.db), separate from the engine's. It holds registrations, permission
 * settings, the record of what every run did and the index of the evidence. Agent processes cannot reach it.
 */
import { randomBytes } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { allRows, getRow, type Db } from "../db.ts";
import type { RunUsage } from "../isolation/types.ts";
import type { EvidenceItem, EvidenceKind, Role, RolePermissions } from "./types.ts";

export type RecordKind =
  | "session" | "process" | "refusal" | "file-write" | "file-delete" | "browser" | "workspace-changed"
  | "registration" | "permissions" | "cleanup" | "recovery" | "branch-switch";

/** Who a record is about. Host-level events (registration, settings) have no assignment, run or role. */
export interface Who { projectId: string; assignmentId: string; runId: string; role: Role | null }

export interface ExecutionRecord extends Who {
  id: string; kind: RecordKind; summary: string;
  /** "running" until the thing has ended. */
  outcome: string;
  startedAt: string; endedAt: string | null; pid: number | null;
  /** For a confined program: what it used, and the backend, guarantees and limits it ran under. */
  usage?: RunUsage;
}
export interface RecordFilter { projectId?: string; assignmentId?: string; runId?: string; kind?: RecordKind }

export interface StoredEvidence extends EvidenceItem { projectId: string; runId: string }

const DDL = `
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, folded TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS workspaces(project_id TEXT PRIMARY KEY, path TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS restrictions(project_id TEXT NOT NULL, role TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(project_id, role));
CREATE TABLE IF NOT EXISTS records(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, instance TEXT NOT NULL,
  project_id TEXT NOT NULL, assignment_id TEXT NOT NULL, run_id TEXT NOT NULL, role TEXT,
  kind TEXT NOT NULL, summary TEXT NOT NULL, outcome TEXT NOT NULL, pid INTEGER, started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE IF NOT EXISTS evidence(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, run_id TEXT NOT NULL,
  kind TEXT NOT NULL, label TEXT NOT NULL, file TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage(record_id TEXT PRIMARY KEY, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS owned(root TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY(root, kind));
CREATE TABLE IF NOT EXISTS opened(path TEXT PRIMARY KEY, project_id TEXT NOT NULL, instance TEXT NOT NULL, opened_at TEXT NOT NULL);
`;

const RECORD_COLUMNS = `id, project_id AS projectId, assignment_id AS assignmentId, run_id AS runId, role, kind, summary,
  outcome, started_at AS startedAt, ended_at AS endedAt, pid,
  (SELECT json FROM usage WHERE usage.record_id = records.id) AS usage`;
const EVIDENCE_COLUMNS = `id, project_id AS projectId, run_id AS runId, kind, label, file, sha256, bytes, created_at AS createdAt`;

export const newId = (prefix: string): string => `${prefix}-${randomBytes(6).toString("hex")}`;

/** A record as stored, with its usage as an object, and without the field when there is none. */
function read<T extends ExecutionRecord>(row: T): T {
  const { usage, ...record } = row as T & { usage?: unknown };
  return (typeof usage === "string" ? { ...record, usage: JSON.parse(usage) as RunUsage } : record) as T;
}

export class Ledger {
  #db: Db;
  #instance: string;
  #now: () => Date;

  constructor(path: string, instance: string, now: () => Date) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA synchronous = FULL");
    this.#db.exec(DDL);
    this.#instance = instance;
    this.#now = now;
  }

  close(): void { this.#db.close(); }
  time(): string { return this.#now().toISOString(); }

  #run(sql: string, ...params: SQLInputValue[]): void { this.#db.prepare(sql).run(...params); }

  /** Project ids become folder names, and Windows folder names ignore case. False when another spelling exists. */
  claimProject(id: string): boolean {
    this.#run("INSERT OR IGNORE INTO projects(id, folded) VALUES(?, ?)", id, id.toLowerCase());
    return getRow<{ id: string }>(this.#db, "SELECT id FROM projects WHERE folded = ?", id.toLowerCase())?.id === id;
  }

  workspace(projectId: string): string | null {
    return getRow<{ path: string }>(this.#db, "SELECT path FROM workspaces WHERE project_id = ?", projectId)?.path ?? null;
  }
  workspaces(): Array<{ projectId: string; path: string }> {
    return allRows(this.#db, "SELECT project_id AS projectId, path FROM workspaces");
  }
  addWorkspace(projectId: string, path: string): void {
    this.#run("INSERT INTO workspaces(project_id, path, created_at) VALUES(?, ?, ?)", projectId, path, this.time());
  }
  removeWorkspace(projectId: string): void { this.#run("DELETE FROM workspaces WHERE project_id = ?", projectId); }

  /**
   * Folders opened to confined programs and not yet seen closed again, with the host that last opened each. Kept apart from
   * the records: those end with the run, and a folder stays open until a release of it has succeeded.
   */
  folderOpened(path: string): void {
    this.#run("INSERT INTO opened(path, project_id, instance, opened_at) VALUES(?, coalesce((SELECT project_id FROM workspaces WHERE path = ?), ''), ?, ?) ON CONFLICT(path) DO UPDATE SET instance = excluded.instance",
      path, path, this.#instance, this.time());
  }
  /** As `folderOpened`, for what an earlier host's records say it may have left open; what is on the list stays as it is. */
  folderLeftOpen(path: string, projectId: string): void {
    this.#run("INSERT OR IGNORE INTO opened(path, project_id, instance, opened_at) VALUES(?, ?, ?, ?)", path, projectId, this.#instance, this.time());
  }
  folderClosed(path: string): void { this.#run("DELETE FROM opened WHERE path = ?", path); }
  openFolders(): Array<{ path: string; projectId: string; instance: string }> {
    return allRows(this.#db, "SELECT path, project_id AS projectId, instance FROM opened ORDER BY opened_at, path");
  }

  /** The folder NEXUS made in a project folder (execution/owned.ts). Kept by path: it outlives the project's registration. */
  ownedFolder(root: string, kind: string): { name: string; token: string } | null {
    return getRow<{ name: string; token: string }>(this.#db, "SELECT name, token FROM owned WHERE root = ? AND kind = ?", root.toLowerCase(), kind) ?? null;
  }
  setOwnedFolder(root: string, kind: string, name: string, token: string): void {
    this.#run("INSERT OR REPLACE INTO owned(root, kind, name, token) VALUES(?, ?, ?, ?)", root.toLowerCase(), kind, name, token);
  }
  /** Whether any record names this run. */
  knowsRun(runId: string): boolean {
    return getRow<{ n: number }>(this.#db, "SELECT 1 AS n FROM records WHERE lower(run_id) = ? LIMIT 1", runId.toLowerCase()) !== undefined;
  }

  restriction(projectId: string, role: Role): Partial<RolePermissions> {
    const row = getRow<{ json: string }>(this.#db, "SELECT json FROM restrictions WHERE project_id = ? AND role = ?", projectId, role);
    return row ? (JSON.parse(row.json) as Partial<RolePermissions>) : {};
  }
  setRestriction(projectId: string, role: Role, value: Partial<RolePermissions>): void {
    this.#run("INSERT OR REPLACE INTO restrictions(project_id, role, json) VALUES(?, ?, ?)", projectId, role, JSON.stringify(value));
  }

  /** Opens a record of something that is happening now. */
  begin(who: Who, kind: RecordKind, summary: string): string {
    const id = newId("EXR");
    this.#run(
      "INSERT INTO records(id, instance, project_id, assignment_id, run_id, role, kind, summary, outcome, started_at) VALUES(?,?,?,?,?,?,?,?,'running',?)",
      id, this.#instance, who.projectId, who.assignmentId, who.runId, who.role, kind, summary.slice(0, 500), this.time());
    return id;
  }
  /** Says more about a thing that is under way, once it is known. */
  describe(id: string, summary: string): void { this.#run("UPDATE records SET summary = ? WHERE id = ?", summary.slice(0, 500), id); }
  /** Adds to what a record says, keeping what it said. */
  extend(id: string, more: string): void { this.#run("UPDATE records SET summary = summary || ? WHERE id = ?", more, id); }
  /** Says what became of a switch that had not finished: only such a record changes. */
  settle(id: string, outcome: string): void { this.#run("UPDATE records SET outcome = ? WHERE id = ? AND (outcome IN ('interrupted', 'mixed') OR outcome LIKE 'keep:%')", outcome, id); }
  setPid(id: string, pid: number): void { this.#run("UPDATE records SET pid = ? WHERE id = ?", pid, id); }
  setUsage(id: string, usage: RunUsage): void { this.#run("INSERT OR REPLACE INTO usage(record_id, json) VALUES(?, ?)", id, JSON.stringify(usage)); }
  finish(id: string, outcome: string): void {
    this.#run("UPDATE records SET outcome = ?, ended_at = ? WHERE id = ? AND outcome = 'running'", outcome, this.time(), id);
  }
  /** Records something that has already happened. */
  note(who: Who, kind: RecordKind, summary: string, outcome: string): void { this.finish(this.begin(who, kind, summary), outcome); }

  records(filter: RecordFilter = {}): ExecutionRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    for (const [column, value] of [["project_id", filter.projectId], ["assignment_id", filter.assignmentId], ["run_id", filter.runId], ["kind", filter.kind]] as const) {
      if (value !== undefined) { where.push(`${column} = ?`); params.push(value); }
    }
    return allRows<ExecutionRecord>(this.#db, `SELECT ${RECORD_COLUMNS} FROM records${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY seq`, ...params).map(read);
  }
  /** Records nobody has finished, with the host instance that opened each. */
  unfinished(): Array<ExecutionRecord & { instance: string }> {
    return allRows<ExecutionRecord & { instance: string }>(this.#db, `SELECT ${RECORD_COLUMNS}, instance FROM records WHERE outcome = 'running' ORDER BY seq`).map(read);
  }

  addEvidence(e: StoredEvidence): void {
    this.#run("INSERT INTO evidence(id, project_id, run_id, kind, label, file, sha256, bytes, created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      e.id, e.projectId, e.runId, e.kind satisfies EvidenceKind, e.label, e.file, e.sha256, e.bytes, e.createdAt);
  }
  evidence(projectId: string, runId?: string): StoredEvidence[] {
    const sql = `SELECT ${EVIDENCE_COLUMNS} FROM evidence WHERE project_id = ?${runId === undefined ? "" : " AND run_id = ?"} ORDER BY seq`;
    return allRows(this.#db, sql, ...(runId === undefined ? [projectId] : [projectId, runId]));
  }
  evidenceById(projectId: string, id: string): StoredEvidence | undefined {
    return getRow(this.#db, `SELECT ${EVIDENCE_COLUMNS} FROM evidence WHERE project_id = ? AND id = ?`, projectId, id);
  }
}
