import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { renameSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDb, withTransaction, SCHEMA_VERSION } from "../src/db.ts";
import { tempDir } from "../testkit/tmp.ts";
import { count, oneRow, rows } from "../testkit/helpers.ts";

const seedProject = (db: ReturnType<typeof openDb>, id = "P-1") =>
  db.prepare("INSERT INTO projects(id,name,workspace_root,config_json,created_at) VALUES(?,?,?,?,?)")
    .run(id, id, "C:/synthetic/" + id, "{}", "2026-01-01T00:00:00.000Z");

test("a fresh database has the schema version and enforced foreign keys", () => {
  const db = openDb(":memory:");
  const v = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string };
  assert.equal(v.value, String(SCHEMA_VERSION));
  const fk = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
  assert.equal(fk.foreign_keys, 1);
  db.close();
});

test("data survives closing and reopening a file database", () => {
  const t = tempDir();
  try {
    const path = join(t.dir, "n.db");
    const db = openDb(path);
    seedProject(db);
    db.close();
    const again = openDb(path);
    const row = again.prepare("SELECT id FROM projects").get() as { id: string };
    assert.equal(row.id, "P-1");
    again.close();
  } finally { t.cleanup(); }
});

test("file databases use WAL and synchronous=FULL for durability", () => {
  const t = tempDir();
  try {
    const db = openDb(join(t.dir, "n.db"));
    assert.equal(oneRow<{ journal_mode: string }>(db, "PRAGMA journal_mode").journal_mode, "wal");
    assert.equal(oneRow<{ synchronous: number }>(db, "PRAGMA synchronous").synchronous, 2);
    db.close();
  } finally { t.cleanup(); }
});

test("withTransaction commits on success and rolls back on error", () => {
  const db = openDb(":memory:");
  withTransaction(db, () => seedProject(db, "P-1"));
  assert.throws(() => withTransaction(db, () => { seedProject(db, "P-2"); throw new Error("boom"); }), /boom/);
  const ids = rows<{ id: string }>(db, "SELECT id FROM projects ORDER BY id").map((r) => r.id);
  assert.deepEqual(ids, ["P-1"]);
  db.close();
});

test("nested withTransaction joins the outer transaction", () => {
  const db = openDb(":memory:");
  assert.throws(() => withTransaction(db, () => {
    withTransaction(db, () => seedProject(db, "P-1"));
    throw new Error("outer fails");
  }));
  assert.equal(count(db, "SELECT count(*) c FROM projects"), 0);
  db.close();
});

test("record tables are append-only (UPDATE and DELETE are refused)", () => {
  const db = openDb(":memory:");
  seedProject(db);
  db.prepare("INSERT INTO security_events(project_id,assignment_id,type,detail_json,created_at) VALUES(?,?,?,?,?)")
    .run("P-1", null, "TEST", "{}", "t");
  assert.throws(() => db.prepare("UPDATE security_events SET type='X'").run(), /append-only/);
  assert.throws(() => db.prepare("DELETE FROM security_events").run(), /append-only/);
  db.close();
});

test("child rows cannot reference an assignment of another project", () => {
  const db = openDb(":memory:");
  seedProject(db, "P-1"); seedProject(db, "P-2");
  const ins = (p: string) => db.prepare("INSERT INTO requirement_snapshots(id,project_id,version,digest,requirements_json,frozen_at) VALUES(?,?,?,?,?,?)")
    .run("S-" + p, p, 1, "sha256:" + "0".repeat(64), "[]", "t");
  ins("P-1"); ins("P-2");
  const asg = (p: string, snap: string) => db.prepare(`INSERT INTO assignments(id,project_id,title,snapshot_id,snapshot_digest,state,agents_json,max_correction_cycles,created_at,updated_at)
    VALUES('A-1',?,'t',?,?,'ASSIGNED','{}',2,'t','t')`).run(p, snap, "sha256:" + "0".repeat(64));
  asg("P-1", "S-P-1");
  assert.throws(() => asg("P-2", "S-P-1"), /FOREIGN KEY/); // snapshot belongs to P-1
  assert.throws(() => db.prepare(`INSERT INTO agent_sessions(id,project_id,assignment_id,role,agent_id,adapter,status,created_at)
    VALUES('S1','P-2','A-1','implementer','x','simulated','active','t')`).run(), /FOREIGN KEY/);
  db.close();
});

test("only one agent run can be in flight per assignment", () => {
  const db = openDb(":memory:");
  seedProject(db);
  db.prepare("INSERT INTO requirement_snapshots(id,project_id,version,digest,requirements_json,frozen_at) VALUES('S-1','P-1',1,?, '[]','t')").run("sha256:" + "0".repeat(64));
  db.prepare(`INSERT INTO assignments(id,project_id,title,snapshot_id,snapshot_digest,state,agents_json,max_correction_cycles,created_at,updated_at)
    VALUES('A-1','P-1','t','S-1',?,'ASSIGNED','{}',2,'t','t')`).run("sha256:" + "0".repeat(64));
  db.prepare(`INSERT INTO agent_sessions(id,project_id,assignment_id,role,agent_id,adapter,status,created_at) VALUES('S1','P-1','A-1','implementer','x','simulated','active','t')`).run();
  const run = (id: string) => db.prepare(`INSERT INTO agent_runs(id,project_id,assignment_id,session_id,step,attempt,cycle,status,input_json,started_at)
    VALUES(?,'P-1','A-1','S1','IMPLEMENTATION',1,0,'running','{}','t')`).run(id);
  run("R1");
  assert.throws(() => run("R2"), /UNIQUE/);
  db.close();
});

test("a database file written by the earlier schema (version 1, before the recovery column) is refused cleanly", () => {
  const path = join(tempDir("db-old").dir, "old.db");
  openDb(path).close();
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE meta SET value='1' WHERE key='schema_version'").run();
  raw.close();
  assert.throws(() => openDb(path), /unsupported schema version 1 \(expected 2\)/);
});

test("a file that cannot be opened as the database is not left held open, so it can be moved aside", () => {
  const t = tempDir("damaged-");
  try {
    const path = join(t.dir, "nexus.db");
    writeFileSync(path, "this is not a database ".repeat(200));
    assert.throws(() => openDb(path));
    // Windows refuses to rename a file that is still open.
    renameSync(path, `${path}.aside`);
  } finally { t.cleanup(); }
});
