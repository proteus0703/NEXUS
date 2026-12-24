// The hash chain over the record (NEXUS-08, D12, R13). What it finds, and what it cannot find, are both tested: a change is
// found against a head noted earlier, not by the database alone. Agents are simulated; everything here is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openDb, allRows, withTransaction, type Db } from "../../src/db.ts";
import { canonicalJson } from "../../src/digest.ts";
import { checkRecord, sealRecord, CHAIN_SOURCES } from "../../src/export/chain.ts";
import { answer, drive, rig, SYNTHETIC_OWNER } from "../../testkit/rig.ts";

/** A project with one assignment taken to acceptance: every chained table but findings and security events has rows. */
async function accepted() {
  const r = rig();
  const id = r.create().id;
  await drive(r, id, "AWAITING_OWNER_APPROVAL");
  answer(r.engine, r.projectId, id);
  return { ...r, id };
}

const count = (db: Db, table: string, where = "1"): number => allRows<{ c: number }>(db, `SELECT count(*) c FROM ${table} WHERE ${where}`)[0]!.c;

/** What someone who can write the database can do: the triggers are only a guard against NEXUS's own code. */
function unguard(db: Db): void {
  for (const t of allRows<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='trigger'")) db.exec(`DROP TRIGGER ${t.name}`);
}

test("sealing chains every row of the append-only tables and every finished run, once", async () => {
  const { db } = await accepted();
  const tables = ["requirement_snapshots", "transitions", "findings", "candidates", "decision_log", "security_events", "approval_requests"];
  const expected = tables.reduce((n, t) => n + count(db, t), 0) + count(db, "agent_runs", "status IN ('completed','blocked','failed','invalid')");
  const first = sealRecord(db);
  assert.equal(first.entries, expected);
  assert.equal(first.added, expected);
  assert.match(first.head, /^[0-9a-f]{64}$/);
  assert.deepEqual(sealRecord(db), { entries: expected, head: first.head, added: 0 });
  const check = checkRecord(db);
  assert.deepEqual([check.chained, check.intact, check.entries, check.head, check.unsealed, check.problems], [true, true, expected, first.head, 0, []]);
});

test("later work extends the chain and leaves a noted head where it was", async () => {
  const w = await accepted();
  const noted = sealRecord(w.db);
  const second = w.create("more work").id;
  await drive(w, second, "AWAITING_OWNER_APPROVAL");
  assert.ok(checkRecord(w.db).unsealed > 0, "new rows are not sealed until something seals them");
  const later = sealRecord(w.db);
  assert.ok(later.entries > noted.entries);
  assert.notEqual(later.head, noted.head);
  const check = checkRecord(w.db, [noted, later]);
  assert.deepEqual([check.intact, check.problems], [true, []]);
});

test("a sealed row that is rewritten is found, and named", async () => {
  const { db } = await accepted();
  sealRecord(db);
  unguard(db);
  db.prepare("UPDATE decision_log SET outcome='rejected' WHERE seq=(SELECT min(seq) FROM decision_log)").run();
  const check = checkRecord(db);
  assert.equal(check.intact, false);
  assert.equal(check.problems.length, 1);
  assert.match(check.problems[0]!, /decision_log .* changed/);
});

test("a finished run's recorded answer and an approval request's binding are covered", async () => {
  const { db } = await accepted();
  sealRecord(db);
  unguard(db);
  db.prepare("UPDATE agent_runs SET output_json=replace(output_json, 'pass', 'fail') WHERE step='INDEPENDENT_REVIEW'").run();
  db.prepare("UPDATE approval_requests SET payload_json='{}' WHERE rowid=(SELECT min(rowid) FROM approval_requests)").run();
  const problems = checkRecord(db).problems.join("\n");
  assert.match(problems, /agent_runs .* changed/);
  assert.match(problems, /approval_requests .* changed/);
});

test("a sealed row that is removed is found", async () => {
  const { db } = await accepted();
  sealRecord(db);
  unguard(db);
  db.prepare("DELETE FROM transitions WHERE seq=(SELECT min(seq) FROM transitions)").run();
  const check = checkRecord(db);
  assert.equal(check.intact, false);
  assert.match(check.problems.join("\n"), /transitions .* removed/);
});

test("removing a row together with its link of the chain breaks the chain", async () => {
  const { db } = await accepted();
  sealRecord(db);
  unguard(db);
  const key = allRows<{ row_key: string }>(db, "SELECT row_key FROM record_chain WHERE source='transitions' ORDER BY seq LIMIT 1")[0]!.row_key;
  db.prepare("DELETE FROM record_chain WHERE source='transitions' AND row_key=?").run(key);
  db.prepare("DELETE FROM transitions WHERE json_array(seq)=?").run(key);
  const check = checkRecord(db);
  assert.equal(check.intact, false);
  assert.match(check.problems.join("\n"), /chain is broken/);
});

test("a row rewritten together with the digest in its link breaks the chain, noted head or not", async () => {
  const { db } = await accepted();
  const noted = sealRecord(db);
  unguard(db);
  db.prepare("UPDATE decision_log SET outcome='rejected' WHERE seq=(SELECT min(seq) FROM decision_log)").run();
  const columns = CHAIN_SOURCES.find((s) => s.table === "decision_log")!.columns;
  const row = allRows<Record<string, unknown>>(db, "SELECT * FROM decision_log ORDER BY seq LIMIT 1")[0]!;
  const digest = createHash("sha256").update(canonicalJson(columns.map((c) => row[c]))).digest("hex");
  // A JS number is bound as REAL, which json_array would write as 1.0.
  const forged = db.prepare("UPDATE record_chain SET row_sha256=? WHERE source='decision_log' AND row_key=json_array(CAST(? AS INTEGER))").run(digest, row.seq as number);
  assert.equal(Number(forged.changes), 1);
  for (const check of [checkRecord(db), checkRecord(db, [noted])]) {
    assert.equal(check.intact, false);
    assert.match(check.problems.join("\n"), /chain is broken/);
    assert.doesNotMatch(check.problems.join("\n"), /row has been changed/, "only the link's own hash can show it");
  }
});

test("a rewritten and re-sealed record agrees with itself: only a head noted outside finds it", async () => {
  const { db } = await accepted();
  const noted = sealRecord(db);
  unguard(db);
  db.prepare("UPDATE decision_log SET outcome='rejected' WHERE seq=(SELECT min(seq) FROM decision_log)").run();
  db.exec("DROP TABLE record_chain");
  const forged = sealRecord(db);
  assert.equal(forged.entries, noted.entries);
  assert.equal(checkRecord(db).intact, true, "without something noted outside, nothing shows: this is the limit of the chain");
  const check = checkRecord(db, [noted]);
  assert.equal(check.intact, false);
  assert.match(check.problems.join("\n"), new RegExp(`noted head at ${noted.entries} entries`));
});

test("cutting the newest entries off leaves a chain that agrees with itself, and a noted head finds it", async () => {
  const { db } = await accepted();
  const noted = sealRecord(db);
  unguard(db);
  db.prepare("DELETE FROM transitions WHERE json_array(seq) IN (SELECT row_key FROM record_chain WHERE source='transitions' AND seq > ?)").run(noted.entries - 3);
  db.prepare("DELETE FROM record_chain WHERE seq > ?").run(noted.entries - 3);
  // The other tables' rows of those entries are simply unsealed again.
  const check = checkRecord(db, [noted]);
  assert.equal(check.intact, false);
  assert.match(check.problems.join("\n"), new RegExp(`noted head at ${noted.entries} entries`));
});

test("a change made before a row was ever sealed is not found: the documentation says so", async () => {
  const { db } = await accepted();
  unguard(db);
  db.prepare("UPDATE decision_log SET outcome='rejected' WHERE seq=(SELECT min(seq) FROM decision_log)").run();
  sealRecord(db);
  assert.equal(checkRecord(db).intact, true);
});

test("checking a record that was never sealed says so and writes nothing", async () => {
  const { db } = await accepted();
  const before = allRows<{ c: number }>(db, "SELECT total_changes() c")[0]!.c;
  const check = checkRecord(db);
  assert.deepEqual([check.chained, check.entries, check.head], [false, 0, null]);
  assert.ok(check.unsealed > 0);
  assert.equal(allRows<{ c: number }>(db, "SELECT total_changes() c")[0]!.c, before);
  assert.equal(count(db, "sqlite_master", "name='record_chain'"), 0);
  const noted = checkRecord(db, [{ entries: 3, head: "a".repeat(64) }]);
  assert.equal(noted.intact, false, "a head was noted and there is no chain to hold it");
});

test("the chain itself refuses to be changed by NEXUS's own statements", async () => {
  const { db } = await accepted();
  sealRecord(db);
  assert.throws(() => db.prepare("DELETE FROM record_chain").run(), /append-only/);
  assert.throws(() => db.prepare("UPDATE record_chain SET hash='x'").run(), /append-only/);
});

// The engine can later take the kept work of a cut-off run, which writes its row again. Such a row is not yet history.
test("a run that was cut off is not sealed: taking its work later is no change to the record's history", async () => {
  const { db } = await accepted();
  unguard(db);
  for (const status of ["interrupted", "discarded"]) {
    db.prepare("UPDATE agent_runs SET status=?, output_json=NULL WHERE step='IMPLEMENTATION'").run(status);
    const before = sealRecord(db);
    assert.equal(count(db, "record_chain", "source='agent_runs' AND row_key IN (SELECT json_array(id) FROM agent_runs WHERE step='IMPLEMENTATION')"), 0, status);
    db.prepare("UPDATE agent_runs SET status='completed', output_json='{}' WHERE step='IMPLEMENTATION'").run();
    assert.deepEqual(checkRecord(db, [before]).problems, [], status);
    db.exec("DROP TABLE record_chain");
  }
  for (const status of ["completed", "blocked", "failed", "invalid"]) {
    db.prepare("UPDATE agent_runs SET status=? WHERE step='IMPLEMENTATION'").run(status);
    sealRecord(db);
    assert.ok(count(db, "record_chain", "source='agent_runs' AND row_key IN (SELECT json_array(id) FROM agent_runs WHERE step='IMPLEMENTATION')") > 0, status);
    db.exec("DROP TABLE record_chain");
  }
});

test("halt, stop and recovery after sealing change no sealed row", async () => {
  const w = await accepted();
  const second = w.create("interrupted work").id;
  w.engine.start(w.projectId, second);
  const noted = sealRecord(w.db);
  w.engine.halt(SYNTHETIC_OWNER, "synthetic halt");
  const after = sealRecord(w.db);
  assert.ok(after.entries > noted.entries);
  assert.deepEqual(checkRecord(w.db, [noted, after]).problems, []);
});

test("sealing inside an open transaction joins it and is undone with it", async () => {
  const { db } = await accepted();
  assert.throws(() => withTransaction(db, () => { sealRecord(db); throw new Error("abandoned"); }), /abandoned/);
  assert.equal(checkRecord(db).chained, false);
  assert.ok(sealRecord(db).added > 0);
});

test("every column of every chained table is either hashed or named as one that may change", () => {
  const db = openDb(":memory:");
  for (const s of CHAIN_SOURCES) {
    const columns = allRows<{ name: string }>(db, `PRAGMA table_info(${s.table})`).map((c) => c.name);
    assert.deepEqual([...s.columns, ...s.mutable].sort(), columns.sort(), s.table);
  }
  const triggers = allRows<{ tbl_name: string }>(db, "SELECT tbl_name FROM sqlite_master WHERE type='trigger' AND name LIKE '%\\_no\\_delete' ESCAPE '\\'").map((t) => t.tbl_name);
  for (const table of triggers) assert.ok(CHAIN_SOURCES.some((s) => s.table === table), `${table} is append-only and not chained`);
});
