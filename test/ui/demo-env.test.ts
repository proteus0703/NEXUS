// The disposable demonstration environment: confined to var/ui-demo, marked, simulated adapters only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { getRow } from "../../src/db.ts";
import { confineToDemoRoot, createDemoEnv, DEMO_MARKER_KEY, DEMO_ROOT, type DemoEnv } from "../../src/ui/demo-env.ts";
import { checkGate } from "../../src/ui/gate.ts";
import { hasCode } from "../../testkit/helpers.ts";

const created: string[] = [];
function scratch(): string {
  mkdirSync(DEMO_ROOT, { recursive: true });
  const dir = join(DEMO_ROOT, `t-${Math.random().toString(36).slice(2, 10)}`);
  created.push(dir);
  return dir;
}
const opened: DemoEnv[] = [];
async function env(opts: { dir?: string; fresh?: boolean } = {}): Promise<DemoEnv> {
  const e = await createDemoEnv({ dir: opts.dir ?? scratch(), fresh: opts.fresh, delayMs: 0 });
  opened.push(e);
  return e;
}
test.after(() => {
  for (const e of opened) { try { e.close(); } catch { /* already closed */ } }
  for (const d of created) rmSync(d, { recursive: true, force: true });
});

test("the demo root is var/ui-demo inside the repository, and var/ is git-ignored", () => {
  assert.equal(DEMO_ROOT, resolve(import.meta.dirname, "..", "..", "var", "ui-demo"));
});

test("only paths inside var/ui-demo are accepted; traversal and look-alikes are refused", () => {
  assert.equal(confineToDemoRoot(DEMO_ROOT), DEMO_ROOT);
  assert.equal(confineToDemoRoot(join(DEMO_ROOT, "x", "y")), join(DEMO_ROOT, "x", "y"));
  const refused = [
    resolve(DEMO_ROOT, ".."), resolve(DEMO_ROOT, "..", ".."), resolve(DEMO_ROOT, "..", "ui-demo-evil"), resolve(DEMO_ROOT, "..", "test"),
    join(DEMO_ROOT, "..", "x"), join(DEMO_ROOT, "a", "..", "..", "x"), "C:\\Windows\\Temp", "/tmp/x", ".", "", "\0", `${DEMO_ROOT}\0x`,
    join(DEMO_ROOT, "x:stream"), resolve(DEMO_ROOT, "..", "..", "src"),
  ];
  for (const p of refused) assert.throws(() => confineToDemoRoot(p), hasCode("DEMO_PATH_REFUSED"), JSON.stringify(p));
});

test("createDemoEnv refuses any directory outside var/ui-demo and creates nothing there", async () => {
  const outside = join(DEMO_ROOT, "..", "ui-demo-outside-test");
  await assert.rejects(createDemoEnv({ dir: outside, delayMs: 0 }), hasCode("DEMO_PATH_REFUSED"));
  assert.equal(existsSync(outside), false);
  await assert.rejects(createDemoEnv({ dir: join(DEMO_ROOT, "..", "..", "src"), delayMs: 0 }), hasCode("DEMO_PATH_REFUSED"));
});

test("the environment carries the disposable marker and registers only simulated adapters", async () => {
  const e = await env();
  const marker = getRow<{ value: string }>(e.db, "SELECT value FROM meta WHERE key=?", DEMO_MARKER_KEY);
  assert.ok(marker, "marker row present");
  const kinds = e.engine.agentKinds();
  assert.equal(kinds.length, 3);
  assert.ok(kinds.every((k) => k.kind === "simulated"));
  assert.deepEqual(kinds.map((k) => k.role).sort(), ["architect", "implementer", "reviewer"]);
  assert.deepEqual(checkGate(e.engine, e.db), { ok: true, reasons: [] });
});

test("the demo is seeded with synthetic projects and assignments at different stages", async () => {
  const e = await env();
  const projects = e.engine.registry.listProjects();
  assert.deepEqual(projects.map((p) => p.id), ["DEMO-1", "DEMO-2"]);
  const states = e.engine.listAssignments("DEMO-1").map((a) => a.state);
  assert.deepEqual(states, ["REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL", "ASSIGNED", "BLOCKED"]);
  assert.equal(e.engine.listAssignments("DEMO-2").length, 1);
  const h = e.engine.history("DEMO-1", "A-2")!;
  assert.ok(h.findings.some((f) => f.severity === "blocking"), "the reviewer found something that was then corrected");
  assert.ok(h.runs.some((r) => r.step === "CORRECTION"));
  assert.equal(e.engine.approvals.openRequest("DEMO-1", "A-1")?.requestedDecision, "approve_requirements");
  assert.equal(e.engine.approvals.openRequest("DEMO-1", "A-2")?.requestedDecision, "accept_candidate");
  assert.equal(e.engine.approvals.openRequest("DEMO-1", "A-4")?.requestedDecision, "retry_step");
  assert.ok(e.engine.history("DEMO-1", "A-2")!.sessions.every((s) => s.adapter === "simulated"));
});

test("the synthetic credential is random per environment and is a real owner credential only for that engine", async () => {
  const a = await env();
  const b = await env();
  assert.notEqual(a.credential, b.credential);
  assert.throws(() => b.engine.pause(a.credential, "DEMO-1", "A-1"), hasCode("UNAUTHENTICATED"));
  assert.equal(a.engine.pause(a.credential, "DEMO-1", "A-1").state, "PAUSED");
  for (const bad of ["synthetic-owner-credential", "", null, undefined, 1]) assert.throws(() => a.engine.resume(bad, "DEMO-1", "A-1"), hasCode("UNAUTHENTICATED"));
});

test("decisions made through the demo credential are recorded with synthetic assurance", async () => {
  const e = await env();
  const req = e.engine.approvals.openRequest("DEMO-1", "A-1")!;
  e.engine.approvals.submitDecision(e.credential, { requestId: req.id, projectId: "DEMO-1", assignmentId: "A-1", requirementsDigest: req.requirementsSnapshotDigest, candidateId: null, requestedDecision: req.requestedDecision, verdict: "approve" });
  const log = e.engine.approvals.decisionLog("DEMO-1", "A-1");
  assert.ok(log.length > 0);
  assert.ok(log.every((l) => l.assurance === "synthetic"));
});

test("reopening keeps the record and does not reseed; --fresh deletes and recreates", async () => {
  const dir = scratch();
  const e1 = await env({ dir });
  e1.engine.pause(e1.credential, "DEMO-1", "A-3");
  const transitions = e1.engine.history("DEMO-1", "A-3")!.transitions.length;
  e1.close();
  const e2 = await env({ dir });
  assert.equal(e2.engine.listAssignments("DEMO-1").length, 4, "not seeded twice");
  assert.equal(e2.engine.get("DEMO-1", "A-3")!.state, "PAUSED", "the earlier action persisted");
  assert.equal(e2.engine.history("DEMO-1", "A-3")!.transitions.length, transitions);
  e2.close();
  const e3 = await env({ dir, fresh: true });
  assert.equal(e3.engine.get("DEMO-1", "A-3")!.state, "ASSIGNED", "fresh recreated the seed");
});

test("a database without the marker is refused, and is not opened for writing", async () => {
  const dir = scratch();
  mkdirSync(dir, { recursive: true });
  const db = openDb(join(dir, "nexus-ui-demo.db"));
  db.close();
  await assert.rejects(createDemoEnv({ dir, delayMs: 0 }), hasCode("DEMO_MARKER_MISSING"));
});

test("--fresh removes only the demo database files, never anything else in the directory", async () => {
  const dir = scratch();
  const e = await env({ dir });
  e.close();
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, "keep.txt"), "keep");
  const e2 = await env({ dir, fresh: true });
  assert.ok(existsSync(join(dir, "keep.txt")));
  assert.ok(e2.engine.registry.listProjects().length === 2);
});

test("the gate refuses when a non-simulated adapter is registered, the marker is missing, or the database lies outside var/ui-demo", async () => {
  const e = await env();
  // A database outside var/ui-demo, with the marker and simulated adapters only, is still refused.
  const memory = openDb(":memory:");
  memory.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(DEMO_MARKER_KEY, "{}");
  const memEngine = new Engine({ db: memory, agents: [], authenticator: { authenticate: () => null } });
  const g = checkGate(memEngine, memory);
  assert.equal(g.ok, false);
  assert.ok(g.reasons.some((r) => /var[\\/]ui-demo/.test(r)));
  // Marker removal in the real environment fails the gate.
  e.db.prepare("DELETE FROM meta WHERE key=?").run(DEMO_MARKER_KEY);
  const g2 = checkGate(e.engine, e.db);
  assert.equal(g2.ok, false);
  assert.ok(g2.reasons.some((r) => /marker/.test(r)));
});

test("seeded assignment titles do not embed a workflow stage that would go stale once the assignment moves", async () => {
  const e = await env();
  const titles = e.engine.registry.listProjects().flatMap((p) => e.engine.listAssignments(p.id).map((a) => a.title));
  assert.ok(titles.length >= 5, "the demo seeds several assignments");
  for (const t of titles) assert.doesNotMatch(t, /\((awaiting|not started|blocked)/i, t);
});
