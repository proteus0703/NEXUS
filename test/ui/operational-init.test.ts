// NEXUS-07 §9: a first start that is cut short must not leave an installation that can never start, and nothing that
// holds anything, or belongs to the demonstration, is taken over. Every folder is new, under var/operational.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { hasCode } from "../../testkit/helpers.ts";
import { openDb } from "../../src/db.ts";
import { DEMO_MARKER_KEY, OPERATIONAL_MARKER_KEY, OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { isOperational } from "../../src/ui/gate.ts";
import { createOperationalEnv, recordLine } from "../../src/ui/operational-env.ts";
import { DEFAULT_TEAM, listConnections, listPresets, readTeam, saveConnection, savePreset, teamProblems } from "../../src/workspace/config.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

/** A folder with a database as it is left at the moment `left` describes, and the sign-in record beside it. */
function installation(left: (db: ReturnType<typeof openDb>) => void) {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 } });
  cleanups.push(() => { auth.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = openDb(join(dir, "nexus.db"));
  left(db);
  db.close();
  const start = () => {
    const env = createOperationalEnv({ dir, auth, delayMs: 0 });
    cleanups.push(() => env.close());
    return env;
  };
  return { dir, start };
}
const marked = (dir: string): boolean => {
  const db = openDb(join(dir, "nexus.db"));
  try { return isOperational(db); } finally { db.close(); }
};

test("a first start cut short after the database was made, but before it was marked, is finished by the next one", () => {
  const i = installation(() => {});
  const env = i.start();
  assert.equal(isOperational(env.db), true);
  assert.equal(env.seeded, true);
});

test("an unmarked database that holds anything is not taken over", () => {
  for (const left of [
    (db: ReturnType<typeof openDb>) => db.prepare("INSERT INTO meta(key,value) VALUES('something','1')").run(),
    (db: ReturnType<typeof openDb>) => db.prepare("INSERT INTO projects(id,name,workspace_root,config_json,created_at) VALUES('P-1','x','x','{}','x')").run(),
    (db: ReturnType<typeof openDb>) => db.exec("CREATE TABLE someone_elses(value TEXT); INSERT INTO someone_elses VALUES('kept')"),
  ]) {
    const i = installation(left);
    assert.throws(i.start, hasCode("DEMO_MARKER_MISSING"));
    assert.equal(marked(i.dir), false);
  }
});

test("a demonstration database is never made operational, even an empty one", () => {
  const i = installation((db) => { db.prepare("INSERT INTO meta(key,value) VALUES(?,'{}')").run(DEMO_MARKER_KEY); });
  assert.throws(i.start, hasCode("DEMO_MARKER_MISSING"));
  assert.equal(marked(i.dir), false);
});

// R12: before operational mode had stand-ins of its own, saving one connection or preset stored the demonstration's whole
// list with it. Such a database is put right at the next start.
test("a database that had saved the demonstration's connections and presets keeps only the owner's and labelled stand-ins", () => {
  const local = (modelId: string) => ({ providerId: "ollama", connectionId: "ollama-local", modelId, effort: null });
  let mine = "";
  const i = installation((db) => {
    db.prepare("INSERT INTO meta(key,value) VALUES(?,'{}')").run(OPERATIONAL_MARKER_KEY);
    mine = saveConnection(db, { providerId: "ollama", name: "My workshop", method: "local", fields: { endpoint: "http://localhost:11434" } }).id;
    const team = { architect: local("qwen-coder"), implementer: local("qwen-coder"), reviewer: local("mistral-7b") };
    savePreset(db, { name: "Mine", team });
    db.prepare("INSERT INTO meta(key,value) VALUES('ws_team:P-1',?)").run(JSON.stringify({ team, presetName: "Mine" }));
  });
  for (let start = 0; start < 2; start++) {
    const env = i.start();
    const connections = listConnections(env.db);
    assert.deepEqual(connections.map((c) => [c.id, c.name, c.standIn ?? false]), [
      ["openai-personal", "OpenAI (simulated, no account)", true],
      ["anthropic-personal", "Anthropic (simulated, no account)", true],
      ["ollama-local", "Ollama (simulated, no account)", true],
      [mine, "My workshop", false],
    ]);
    for (const c of connections.filter((x) => x.standIn)) assert.match(c.statusDetail, /no account is connected/);
    assert.deepEqual(listPresets(env.db).map((p) => p.name), ["Mine"]);
    assert.deepEqual([teamProblems(env.db, DEFAULT_TEAM), teamProblems(env.db, readTeam(env.db, "P-1").team)], [{}, {}], "what was configured still works");
  }
});

test("a demonstration connection saved by a version with another model list is still recognised", () => {
  const i = installation((db) => {
    db.prepare("INSERT INTO meta(key,value) VALUES(?,'{}')").run(OPERATIONAL_MARKER_KEY);
    saveConnection(db, { providerId: "ollama", name: "My workshop", method: "local", fields: { endpoint: "http://localhost:11434" } });
    const older = listConnections(db).map((c) => ({ ...c, models: c.models.slice(0, 1) }));
    db.prepare("UPDATE meta SET value=? WHERE key='ws_connections'").run(JSON.stringify(older));
  });
  const names = listConnections(i.start().db).map((c) => c.name);
  assert.deepEqual(names, ["OpenAI (simulated, no account)", "Anthropic (simulated, no account)", "My workshop"]);
});

test("what the owner changed is kept, and a fresh installation is as before", () => {
  const i = installation((db) => {
    db.prepare("INSERT INTO meta(key,value) VALUES(?,'{}')").run(OPERATIONAL_MARKER_KEY);
    saveConnection(db, { id: "openai-company", providerId: "openai", name: "Company account", method: "api-key" });
  });
  const names = listConnections(i.start().db).map((c) => c.name);
  assert.ok(names.includes("Company account"), names.join());
  assert.ok(!names.some((n) => / - /.test(n)), names.join());
  const fresh = installation(() => {});
  assert.deepEqual(listConnections(fresh.start().db).map((c) => c.id), ["openai-personal", "anthropic-personal"]);
});

// NEXUS-07 review E, E-9: the launcher said a new operational record held synthetic data, so an owner could think their
// real records did. It holds no project; only the demonstration is seeded.
test("a new operational record is announced as empty, and it is", () => {
  const env = installation(() => {}).start();
  assert.equal((env.db.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n, 0);
  assert.equal(recordLine(env.dbPath, env.seeded, true), `Database:        ${env.dbPath}   (created, empty)`);
  assert.equal(recordLine("x.db", true, false), "Database:        x.db   (created and seeded with synthetic data)");
  for (const operational of [true, false]) assert.equal(recordLine("x.db", false, operational), "Database:        x.db   (existing record reopened)");
  assert.match(readFileSync(new URL("../../src/ui/main.ts", import.meta.url), "utf8"), /console\.log\(recordLine\(env\.dbPath, env\.seeded, operational\)\)/);
});
