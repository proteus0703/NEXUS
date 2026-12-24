// Presentation preferences (NEXUS-04): mode, panel layout and the project list. Presentation data only,
// kept in the one existing database. Saving them must never touch workflow state, approvals or the engineering record.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { defaultPreferences, readPreferences, writePreferences } from "../../src/ui/preferences.ts";
import { count, hasCode } from "../../testkit/helpers.ts";
import { cleanupScratch, demoEnv, scratchDir, startHarness } from "./harness.ts";

after(cleanupScratch);

const RECORD = ["assignments", "transitions", "agent_runs", "approval_requests", "decision_log", "security_events", "candidates", "findings"];

test("the defaults are NORMAL mode, an even four-panel layout and the project list shown", () => {
  // NEXUS-04A: model and effort are no longer presentation preferences. They are each project's team (test/workspace).
  assert.deepEqual(defaultPreferences(), { mode: "normal", col: 50, row: 50, max: null, sidebar: "open" });
});

test("a partial update is merged, survives a restart, and changes nothing in the engineering record", async () => {
  const dir = scratchDir();
  const env = await demoEnv({ dir });
  assert.deepEqual(readPreferences(env.db), defaultPreferences());
  const before = RECORD.map((t) => count(env.db, `SELECT count(*) c FROM ${t}`));
  const states = env.engine.listAssignments("DEMO-1").map((a) => a.state);
  writePreferences(env.db, { mode: "expert", col: 62 });
  writePreferences(env.db, { max: "reviewer", sidebar: "closed" });
  const saved = readPreferences(env.db);
  assert.equal(saved.mode, "expert");
  assert.equal(saved.col, 62);
  assert.equal(saved.row, 50);
  assert.equal(saved.max, "reviewer");
  assert.equal(saved.sidebar, "closed");
  assert.deepEqual(RECORD.map((t) => count(env.db, `SELECT count(*) c FROM ${t}`)), before);
  assert.deepEqual(env.engine.listAssignments("DEMO-1").map((a) => a.state), states);
  env.close();
  const again = await demoEnv({ dir });
  assert.deepEqual(readPreferences(again.db), saved);
  again.close();
});

test("anything that is not presentation data is refused, and nothing is stored", async () => {
  const env = await demoEnv();
  const bad: unknown[] = [
    null, 1, "x", [], { approve: true }, { mode: "auto" }, { col: 24 }, { col: 76 }, { row: 50.5 }, { row: "50" }, { max: "everything" },
    { sidebar: "hidden" }, { models: { architect: { model: "codex", effort: "low" } } }, { team: {} }, { apiKey: "k" }, { credential: "secret" }, { mode: "expert", extra: 1 },
  ];
  for (const b of bad) assert.throws(() => writePreferences(env.db, b), hasCode("INVALID_INPUT"), JSON.stringify(b));
  assert.deepEqual(readPreferences(env.db), defaultPreferences());
  env.close();
});

test("a damaged stored value falls back to the defaults instead of breaking the page", async () => {
  const env = await demoEnv();
  env.db.prepare("INSERT INTO meta(key,value) VALUES('ui_preferences',?)").run("{not json");
  assert.deepEqual(readPreferences(env.db), defaultPreferences());
  env.db.prepare("UPDATE meta SET value=? WHERE key='ui_preferences'").run(JSON.stringify({ mode: "expert", col: 999, max: "nope", models: 3 }));
  assert.deepEqual(readPreferences(env.db), { ...defaultPreferences(), mode: "expert" });
  env.close();
});

test("the server serves and saves preferences with the same token and gate rules as every other request", async () => {
  const h = await startHarness();
  const got = (await h.get("/api/preferences")).json as { ok: boolean; result: { preferences: unknown } };
  assert.equal(got.ok, true);
  assert.deepEqual(got.result.preferences, defaultPreferences());
  assert.equal((await h.post("/api/preferences", { mode: "expert" }, { "x-nexus-ui-token": null })).status, 403);
  assert.equal((await h.post("/api/preferences", { mode: "expert" }, { origin: "http://evil.example" })).status, 403);
  assert.equal((await h.post("/api/preferences", { mode: "nope" })).status, 400);
  assert.equal(readPreferences(h.env.db).mode, "normal");
  assert.equal((await h.post("/api/preferences", { mode: "expert" })).status, 200);
  assert.equal(readPreferences(h.env.db).mode, "expert");
  // Presentation may still be changed while everything is halted; the halt itself is untouched.
  await h.post("/api/halt", { reason: "test" });
  assert.equal((await h.post("/api/preferences", { mode: "normal" })).status, 200);
  assert.equal(h.env.engine.isHalted(), true);
  h.env.db.prepare("DELETE FROM meta WHERE key='ui_disposable_demo'").run();
  assert.equal((await h.post("/api/preferences", { mode: "expert" })).status, 403);
  await h.close();
});
