// NEXUS-08 D11: how long one step may run, per project and role, bounded by the installation's policy. SYNTHETIC.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentRequest } from "../src/agents.ts";
import { openDb, type Db } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { answer } from "../testkit/rig.ts";
import { SYNTHETIC_AGENT, SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";
import { codeOf } from "../testkit/helpers.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function make(db: Db = openDb(":memory:"), config: Record<string, number> = {}, implementerDelayMs = 0) {
  const seen: AgentRequest[] = [];
  const watched = (inner: AgentAdapter): AgentAdapter => ({ ...inner, agentId: inner.agentId, role: inner.role, kind: inner.kind, run: (req) => { seen.push(req); return inner.run(req); } });
  const engine = new Engine({
    db, authenticator: new SyntheticAuthenticator(), now: fixedClock(),
    agents: [watched(new SimulatedArchitect(AGENTS.architect, {})), watched(new SimulatedImplementer(AGENTS.implementer, { delayMs: implementerDelayMs })), watched(new SimulatedReviewer(AGENTS.reviewer, {}))],
  });
  if (!engine.registry.getProject("P-1")) {
    engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1", config });
    engine.freezeRequirements("P-1", REQS);
  }
  const create = () => engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  return { db, engine, seen, create };
}
async function toImplementation(r: ReturnType<typeof make>): Promise<string> {
  const id = r.create();
  r.engine.start("P-1", id);
  await r.engine.runToWait("P-1", id);
  answer(r.engine, "P-1", id);
  return id;
}
const limitsSeen = (r: ReturnType<typeof make>) => r.seen.map((q) => [q.role, q.context.timeLimitMs]);

test("a new project sets no step time, so a step gets the installation's longest, and each run is given its limit and has it on record", async () => {
  const r = make();
  const id = await toImplementation(r);
  await r.engine.step("P-1", id);
  assert.deepEqual(limitsSeen(r), [["architect", 4 * HOUR], ["implementer", 4 * HOUR]]);
  assert.deepEqual(r.engine.history("P-1", id)!.runs.map((run) => run.timeLimitMs), [4 * HOUR, 4 * HOUR]);
});

test("a role has its own limit, the project's where none is set, and neither passes the installation's maximum", async () => {
  const r = make();
  r.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { project: 20 * MINUTE, implementer: 2 * HOUR });
  const limits = r.engine.timeLimits("P-1");
  assert.equal(limits.maxMs, 4 * HOUR);
  assert.deepEqual(limits.roles.architect, { ms: 20 * MINUTE, setBy: "project", requestedMs: 20 * MINUTE });
  assert.deepEqual(limits.roles.implementer, { ms: 2 * HOUR, setBy: "role", requestedMs: 2 * HOUR });
  r.engine.setMaxStepTime(SYNTHETIC_OWNER, HOUR);
  assert.deepEqual(r.engine.timeLimits("P-1").roles.implementer, { ms: HOUR, setBy: "installation", requestedMs: 2 * HOUR });
  const id = await toImplementation(r);
  await r.engine.step("P-1", id);
  assert.deepEqual(limitsSeen(r), [["architect", 20 * MINUTE], ["implementer", HOUR]]);
  r.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { implementer: null });
  assert.deepEqual(r.engine.timeLimits("P-1").roles.implementer, { ms: 20 * MINUTE, setBy: "project", requestedMs: 20 * MINUTE });
});

test("a limit already on record keeps its meaning, within the installation's maximum", () => {
  const r = make(openDb(":memory:"), { runTimeoutMs: 30_000 });
  assert.equal(r.engine.timeLimits("P-1").roles.implementer.ms, 30_000);
  const long = make(openDb(":memory:"), { runTimeoutMs: 12 * HOUR });
  assert.deepEqual(long.engine.timeLimits("P-1").roles.reviewer, { ms: 4 * HOUR, setBy: "installation", requestedMs: 12 * HOUR });
});

test("the ten minutes an earlier version wrote by itself is read as no step time", () => {
  const db = openDb(":memory:");
  const r = make(db);
  db.prepare("UPDATE projects SET config_json=?").run(JSON.stringify({ runTimeoutMs: 600_000 }));
  const limits = r.engine.timeLimits("P-1");
  assert.equal(limits.projectMs, limits.maxMs);
});

test("limits survive a restart", () => {
  const db = openDb(":memory:");
  make(db).engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { reviewer: 30 * MINUTE });
  make(db).engine.setMaxStepTime(SYNTHETIC_OWNER, 2 * HOUR);
  const again = make(db).engine.timeLimits("P-1");
  assert.deepEqual([again.maxMs, again.roles.reviewer.ms], [2 * HOUR, 30 * MINUTE]);
});

test("only the owner sets limits, and only whole values between one second and a day", () => {
  const r = make();
  assert.throws(() => r.engine.setTimeLimits(SYNTHETIC_AGENT, "P-1", { project: HOUR }), (e: unknown) => codeOf(e) === "PRINCIPAL_NOT_PERMITTED");
  assert.throws(() => r.engine.setMaxStepTime("nobody", HOUR), (e: unknown) => codeOf(e) === "UNAUTHENTICATED");
  for (const bad of [{ project: 999 }, { implementer: 25 * HOUR }, { reviewer: 1500.5 }, { architect: "60000" }, { tester: HOUR }, {}, null, []]) {
    assert.throws(() => r.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", bad), (e: unknown) => codeOf(e) === "INVALID_INPUT", JSON.stringify(bad));
  }
  for (const bad of [0, 25 * HOUR, "1", null]) assert.throws(() => r.engine.setMaxStepTime(SYNTHETIC_OWNER, bad), (e: unknown) => codeOf(e) === "INVALID_INPUT", String(bad));
  assert.equal(r.engine.timeLimits("P-1").roles.architect.ms, 4 * HOUR);
});

// NEXUS-09 (owner decision 10): a time-limit stop is recoverable. The run had started, so it used an attempt and may have
// been charged; the owner is told so before retrying, and nothing is retried by itself.
test("a run stopped by its limit says which limit and whose, and waits for the owner to retry it", async () => {
  const r = make(openDb(":memory:"), {}, 1_500);
  r.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { implementer: 1_000 });
  const id = await toImplementation(r);
  const after = await r.engine.step("P-1", id);
  assert.equal(after.assignment.state, "BLOCKED", after.assignment.blockReason ?? "");
  const run = r.engine.history("P-1", id)!.runs.at(-1)!;
  assert.match(run.error ?? "", /^timed out after 1000 ms: the implementer's time limit of 1 s, set for this role in this project/);
  const why = after.assignment.blockReason ?? "";
  assert.match(why, /^execution time bound exceeded: the implementer's time limit of 1 s, set for this role in this project, stopped the run\./);
  assert.match(why, /used one attempt and may have been charged; retrying may be charged again/);
  assert.match(why, /raise the limit/i);
  assert.equal(r.engine.approvals.openRequest("P-1", id)!.requestedDecision, "retry_step");
  assert.equal((await r.engine.step("P-1", id)).ran, false, "nothing is retried by itself");

  r.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { implementer: MINUTE });
  answer(r.engine, "P-1", id);
  // The run that was stopped is still working: a second one does not start beside it.
  const early = await r.engine.step("P-1", id);
  assert.deepEqual([early.ran, early.deferred?.retryable], [false, true], early.deferred?.reason);
  await new Promise((done) => setTimeout(done, 800));
  const again = await r.engine.step("P-1", id);
  assert.equal(again.assignment.state, "VERIFICATION_BRIEFING", again.assignment.blockReason ?? "");
});

test("a time-limit stop on the last attempt of a step asks the owner and ends nothing", async () => {
  const r = make(openDb(":memory:"), { maxStepAttempts: 1 }, 1_500);
  r.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { implementer: 1_000 });
  const id = await toImplementation(r);
  const after = await r.engine.step("P-1", id);
  assert.equal(after.assignment.state, "BLOCKED");
  assert.equal(r.engine.approvals.openRequest("P-1", id)!.requestedDecision, "retry_step");
  await new Promise((done) => setTimeout(done, 800));
});
