/**
 * A SHA-256 hash chain over the history NEXUS only ever adds to (NEXUS-08, D12, R13). Each link holds the digest of one
 * row and the hash of the link before it, so one number, the head, stands for every row sealed up to it.
 *
 * What it can show: that a row sealed before a head was noted has since been changed or removed, when the record is checked
 * against that head. What it cannot show: anything, against someone who can write the database and whom no head noted
 * elsewhere contradicts, because the chain can be computed again; or a change made before a row was first sealed. It finds
 * changes; it prevents none.
 *
 * Rows are sealed when NEXUS starts and when a package is exported, not as they are written, so the engine's own
 * transactions, the emergency halt among them, do nothing extra and cannot fail because of it. The chain is one added
 * table, made when the record is first sealed; no other table and not the schema version are touched.
 */
import { createHash } from "node:crypto";
import { allRows, getRow, withTransaction, type Db } from "../db.ts";
import { canonicalJson } from "../digest.ts";
import { inOneGo, type Steps } from "./steps.ts";

export interface ChainHead { entries: number; head: string }

interface Source {
  table: string;
  /** SQL over the table, as `t` (the chain has a seq of its own), that names a row for good. Not the rowid: a text-keyed table's rowids can be renumbered. */
  key: string;
  /** What is hashed. Named one by one: a column added later must not make every earlier row look changed. */
  columns: readonly string[];
  /** Columns NEXUS itself changes later, and which are therefore not covered. */
  mutable: readonly string[];
  /** Which rows are history. */
  where?: string;
}

export const CHAIN_SOURCES: readonly Source[] = [
  { table: "requirement_snapshots", key: "json_array(t.id)", columns: ["id", "project_id", "version", "digest", "requirements_json", "frozen_at"], mutable: [] },
  { table: "transitions", key: "json_array(t.seq)", columns: ["seq", "project_id", "assignment_id", "from_state", "to_state", "event", "actor", "reason", "created_at"], mutable: [] },
  { table: "findings", key: "json_array(t.seq)", columns: ["seq", "project_id", "assignment_id", "candidate_id", "run_id", "finding_id", "severity", "requirement_ids_json", "description", "evidence_json", "created_at"], mutable: [] },
  { table: "candidates", key: "json_array(t.project_id, t.id)", columns: ["id", "project_id", "assignment_id", "ordinal", "run_id", "report_json", "digest", "created_at"], mutable: [] },
  { table: "decision_log", key: "json_array(t.seq)", columns: ["seq", "request_id", "project_id", "assignment_id", "phase", "verdict", "principal_json", "assurance", "claimed_json", "outcome", "reject_code", "reject_detail", "created_at"], mutable: [] },
  { table: "security_events", key: "json_array(t.seq)", columns: ["seq", "project_id", "assignment_id", "type", "detail_json", "created_at"], mutable: [] },
  // What was asked is fixed; its answer is in decision_log.
  { table: "approval_requests", key: "json_array(t.id)", columns: ["id", "project_id", "assignment_id", "kind", "snapshot_digest", "candidate_id", "candidate_digest", "requested_decision", "high_impact", "payload_json", "created_at"], mutable: ["status", "confirmation_hash", "resolved_at"] },
  // The plans, verdicts and assessments of a package come from these. A run is history once it has been judged. One that was
  // running, cut off or set aside is not: its kept work can still be taken, which writes the row again.
  { table: "agent_runs", key: "json_array(t.id)", columns: ["id", "project_id", "assignment_id", "session_id", "step", "attempt", "cycle", "status", "input_json", "output_json", "error", "turns", "started_at", "ended_at"], mutable: [], where: "t.status IN ('completed','blocked','failed','invalid')" },
];

const SCHEME = "nexus.record-chain/1";
const START = "0".repeat(64);
const MAX_PROBLEMS = 50;
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const TABLE = `
CREATE TABLE IF NOT EXISTS record_chain(
  seq INTEGER PRIMARY KEY, source TEXT NOT NULL, row_key TEXT NOT NULL, row_sha256 TEXT NOT NULL, hash TEXT NOT NULL,
  sealed_at TEXT NOT NULL, UNIQUE(source, row_key));
CREATE TRIGGER IF NOT EXISTS record_chain_no_update BEFORE UPDATE ON record_chain BEGIN SELECT RAISE(ABORT, 'record_chain is append-only'); END;
CREATE TRIGGER IF NOT EXISTS record_chain_no_delete BEFORE DELETE ON record_chain BEGIN SELECT RAISE(ABORT, 'record_chain is append-only'); END;`;

const sealed = (db: Db): boolean => getRow(db, "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='record_chain'") !== undefined;

const selection = (s: Source): string => `SELECT ${s.key} AS chain_key, ${s.columns.join(", ")} FROM ${s.table} AS t`;
const rowDigest = (s: Source, row: Record<string, unknown>): string => sha256(canonicalJson(s.columns.map((c) => row[c])));
const linkHash = (previous: string, seq: number, source: string, key: string, row: string): string => sha256(canonicalJson([SCHEME, previous, seq, source, key, row]));

/** Adds a link for every row of history that has none. Joins the caller's transaction if there is one. */
export function sealRecord(db: Db, now: () => Date = () => new Date()): ChainHead & { added: number } {
  return withTransaction(db, () => {
    db.exec(TABLE);
    const last = getRow<{ seq: number; hash: string }>(db, "SELECT seq, hash FROM record_chain ORDER BY seq DESC LIMIT 1");
    let entries = last?.seq ?? 0;
    let head = last?.hash ?? START;
    let added = 0;
    const at = now().toISOString();
    const insert = db.prepare("INSERT INTO record_chain(seq, source, row_key, row_sha256, hash, sealed_at) VALUES(?,?,?,?,?,?)");
    for (const s of CHAIN_SOURCES) {
      const unsealed = allRows<Record<string, unknown>>(db,
        `${selection(s)} WHERE ${s.where ?? "1"} AND NOT EXISTS (SELECT 1 FROM record_chain c WHERE c.source=? AND c.row_key=${s.key}) ORDER BY t.rowid`, s.table);
      for (const row of unsealed) {
        const key = String(row.chain_key);
        const digest = rowDigest(s, row);
        head = linkHash(head, ++entries, s.table, key, digest);
        insert.run(entries, s.table, key, digest, head, at);
        added++;
      }
    }
    return { entries, head, added };
  });
}

export interface RecordCheck {
  /** Whether the record has a chain at all. A record from before NEXUS-08 has none until something seals it. */
  chained: boolean;
  /** No problem found. It says nothing about rows not yet sealed, and little without a head noted elsewhere. */
  intact: boolean;
  entries: number;
  head: string | null;
  /** Rows of history that no link covers yet. */
  unsealed: number;
  /** How many problems were found; `problems` holds the first of them. */
  problemCount: number;
  problems: string[];
}

/** Checks every link and every sealed row, and that each noted head is still where it was. Writes nothing. */
export function checkRecord(db: Db, noted: readonly ChainHead[] = []): RecordCheck { return inOneGo(checkingRecord(db, noted)); }

/** As `checkRecord`, in steps of a row or a link each. A caller that lets other work in between reads from a snapshot. */
export function* checkingRecord(db: Db, noted: readonly ChainHead[] = []): Steps<RecordCheck> {
  const problems: string[] = [];
  let found = 0;
  const problem = (text: string): void => { if (++found <= MAX_PROBLEMS) problems.push(text); };
  const chained = sealed(db);
  const links: Array<{ seq: number; source: string; row_key: string; row_sha256: string; hash: string }> = [];
  if (chained) {
    for (const link of db.prepare("SELECT seq, source, row_key, row_sha256, hash FROM record_chain ORDER BY seq").iterate()) {
      links.push(link as (typeof links)[number]);
      yield;
    }
  }

  const rows = new Map<string, Map<string, string>>();
  for (const s of CHAIN_SOURCES) {
    const of = new Map<string, string>();
    rows.set(s.table, of);
    for (const row of db.prepare(`${selection(s)} WHERE ${s.where ?? "1"}`).iterate()) {
      of.set(String(row.chain_key), rowDigest(s, row));
      yield;
    }
  }

  /** The hashes computed from the start, as far as the links hold together. */
  const hashes: string[] = [];
  let previous = START;
  let broken = false;
  for (const link of links) {
    yield;
    const at = hashes.length + 1;
    if (!broken && (link.seq !== at || linkHash(previous, link.seq, link.source, link.row_key, link.row_sha256) !== link.hash)) {
      broken = true;
      problem(`the chain is broken at entry ${at}: a link was removed or changed`);
    }
    if (!broken) hashes.push(previous = link.hash);
    const of = rows.get(link.source);
    const current = of?.get(link.row_key);
    if (current === undefined) problem(`sealed entry ${link.seq} (${link.source} ${link.row_key}): the row has been removed`);
    else {
      if (current !== link.row_sha256) problem(`sealed entry ${link.seq} (${link.source} ${link.row_key}): the row has been changed since it was sealed`);
      of!.delete(link.row_key);
    }
  }
  for (const { entries, head } of noted) {
    const there = entries === 0 ? START : hashes[entries - 1];
    if (there !== head) problem(`the noted head at ${entries} entries is not in this record: history up to it was changed or removed, or this is another record`);
  }
  if (found > problems.length) problems.push(`and ${found - problems.length} more problems`);
  return {
    chained, intact: found === 0, entries: links.length, head: chained ? links.at(-1)?.hash ?? START : null,
    unsealed: [...rows.values()].reduce((n, of) => n + of.size, 0), problemCount: found, problems,
  };
}
