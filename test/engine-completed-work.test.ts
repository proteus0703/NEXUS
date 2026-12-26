// NEXUS-08: work that was finished when a run was cut off is on record, is never repeated by itself, and counts once.
// Also: security events survive whatever cuts a run off, and what happened after a stop was asked for is on record.
// SYNTHETIC agents and owner.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentRequest, AgentResponse } from "../src/agents.ts";
import { openDb, type Db } from "../src/db.ts";
import { Engine, type EngineHooks } from "../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { answer } from "../testkit/rig.ts";
import { SYNTHETIC_AGENT, SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";
import { codeOf } from "../testkit/helpers.ts";

// A run still held when a test ends, a failing one included, is let go: its step timer would otherwise keep the file running.
const holding: Array<{ release: () => void }> = [];
afterEach(() => { for (const s of holding.splice(0)) s.release(); });

/** An implementer that does its work when asked and returns it only when released. */
function held(more: Partial<AgentResponse> = {}, during?: (req: AgentRequest, response: AgentResponse) => void) {
  const real = new SimulatedImplementer(AGENTS.implementer);
  const state = { calls: 0, release: () => {}, started: Promise.resolve() };
  let begun!: () => void;
  const reset = () => { state.started = new Promise<void>((r) => { begun = r; }); };
  reset();
  holding.push(state);
  const agent: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req) => {
      state.calls++;
      const response = { ...(await real.run(req)), ...more };
      during?.(req, response);
      const gate = new Promise<void>((r) => { state.release = r; });
      begun(); reset();
      await gate;
      return response;
    },
  };
  return { agent, state };
}

function engineOn(db: Db, implementer: AgentAdapter, hooks: EngineHooks = {}) {
  return new Engine({ db, hooks, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})] });
}

async function atImplementation(implementer: AgentAdapter) {
  const db = openDb(":memory:");
  const engine = engineOn(db, implementer);
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1", config: { maxStepAttempts: 1 } });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id);
  return { db, engine, id };
}
const implementations = (engine: Engine, id: string) => engine.history("P-1", id)!.runs.filter((r) => r.step === "IMPLEMENTATION");

test("work finished when NEXUS stopped is kept, the owner is told, and taking it uses that one run", async () => {
  // Like a provider agent, it tells of its finished work as soon as it has it.
  const h = held({}, (req, response) => req.context.record?.completed(response));
  const r = await atImplementation(h.agent);
  const running = r.engine.step("P-1", r.id);
  await h.state.started;
  r.engine.shutDown();
  h.state.release();
  await running;

  const next = engineOn(r.db, h.agent);
  next.recover();
  const question = next.approvals.openRequest("P-1", r.id)!;
  assert.equal(question.requestedDecision, "resume_interrupted_step");
  assert.match(question.payload.summary, /had finished its work.*use it or run the step again/i);
  answer(next, "P-1", r.id);
  const waiting = await next.step("P-1", r.id);
  assert.equal(waiting.ran, false);
  assert.match(waiting.deferred?.reason ?? "", /^COMPLETED_WORK_WAITING/);
  await next.runToWait("P-1", r.id);
  assert.equal(h.state.calls, 1, "nothing was repeated by itself");

  const [work] = next.completedWork("P-1", r.id);
  assert.deepEqual([work!.step, work!.usable, work!.turns], ["IMPLEMENTATION", true, 1]);
  const taken = next.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, work!.runId);
  assert.equal(taken.state, "VERIFICATION_BRIEFING");
  assert.deepEqual(implementations(next, r.id).map((x) => [x.id, x.status, x.turns]), [[work!.runId, "completed", 1]]);
  assert.equal(taken.runCount, 2, "the plan's run and this one: the work counts once");
  assert.equal(next.history("P-1", r.id)!.candidates.at(-1)!.runId, work!.runId);
  assert.deepEqual(next.completedWork("P-1", r.id), []);
  assert.ok(next.approvals.decisionLog("P-1", r.id).some((d) => d.phase === "completed-work: used" && d.outcome === "accepted"));
});

test("work told of just before NEXUS ended without stopping is kept", async () => {
  const h = held({}, (req, response) => req.context.record?.completed(response));
  const r = await atImplementation(h.agent);
  void r.engine.step("P-1", r.id);
  await h.state.started; // and the process ends here

  const next = engineOn(r.db, h.agent);
  next.recover();
  assert.equal(next.get("P-1", r.id)!.state, "INTERRUPTED", "the kept work does not use the step's only attempt up");
  answer(next, "P-1", r.id);
  assert.equal(next.completedWork("P-1", r.id)[0]!.usable, true);
  assert.equal(next.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, next.completedWork("P-1", r.id)[0]!.runId).state, "VERIFICATION_BRIEFING");
  h.state.release(); // so that the first process's run, never ended here, does not keep the test process
});

test("work that was charged but never read can only be run again, and only the owner says so", async () => {
  for (const [told, finished] of [[true, false], [false, true]] as const) {
    const h = held({}, (req) => { if (told) req.context.record?.spent(3); });
    const db = openDb(":memory:");
    const first = engineOn(db, h.agent);
    first.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
    first.freezeRequirements("P-1", REQS);
    const id = first.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
    first.start("P-1", id);
    await first.runToWait("P-1", id);
    answer(first, "P-1", id);
    void first.step("P-1", id);
    await h.state.started;
    const endFirst = h.state.release;

    const next = engineOn(db, h.agent, { finished: () => finished });
    next.recover();
    answer(next, "P-1", id);
    const [work] = next.completedWork("P-1", id);
    assert.deepEqual([work!.usable, work!.why !== undefined], [false, true]);
    assert.throws(() => next.takeCompletedWork(SYNTHETIC_OWNER, "P-1", id, work!.runId), (e: unknown) => codeOf(e) === "COMPLETED_WORK_UNUSABLE");
    assert.match((await next.step("P-1", id)).deferred?.reason ?? "", /^COMPLETED_WORK_WAITING.*charged/);
    assert.throws(() => next.discardCompletedWork(SYNTHETIC_AGENT, "P-1", id, work!.runId), (e: unknown) => codeOf(e) === "PRINCIPAL_NOT_PERMITTED");
    next.discardCompletedWork(SYNTHETIC_OWNER, "P-1", id, work!.runId);
    assert.deepEqual(next.completedWork("P-1", id), []);
    void next.step("P-1", id);
    await h.state.started;
    assert.equal(h.state.calls, 2);
    h.state.release();
    endFirst();
  }
});

test("work that finished as a halt landed is not repeated after the halt is cleared", async () => {
  const h = held();
  const r = await atImplementation(h.agent);
  const running = r.engine.step("P-1", r.id);
  await h.state.started;
  r.engine.halt(SYNTHETIC_OWNER, "stop");
  const before = r.engine.history("P-1", r.id)!.runs.at(-1)!;
  assert.ok(before.stop?.requestedAt, "a stop was asked for");
  assert.equal(before.stop?.returnedAt, null, "and the agent had not returned");
  h.state.release();
  assert.equal((await running).discarded, true);
  assert.ok(implementations(r.engine, r.id)[0]!.stop?.returnedAt, "now it has");

  r.engine.clearHalt(SYNTHETIC_OWNER);
  assert.match((await r.engine.step("P-1", r.id)).deferred?.reason ?? "", /^COMPLETED_WORK_WAITING/);
  assert.equal(h.state.calls, 1);
  const [work] = r.engine.completedWork("P-1", r.id);
  assert.equal(r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, work!.runId).state, "VERIFICATION_BRIEFING");
  assert.equal(implementations(r.engine, r.id).length, 1);
});

test("kept work cannot be used while the assignment is elsewhere, halted or paused", async () => {
  const h = held();
  const r = await atImplementation(h.agent);
  const running = r.engine.step("P-1", r.id);
  await h.state.started;
  r.engine.pause(SYNTHETIC_OWNER, "P-1", r.id);
  h.state.release();
  await running;
  const [work] = r.engine.completedWork("P-1", r.id);
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, work!.runId), (e: unknown) => codeOf(e) === "COMPLETED_WORK_UNUSABLE");
  r.engine.resume(SYNTHETIC_OWNER, "P-1", r.id);
  r.engine.halt(SYNTHETIC_OWNER, "stop");
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, work!.runId), (e: unknown) => codeOf(e) === "HALTED");
});

const securityTypes = (engine: Engine, id: string) => engine.history("P-1", id)!.securityEvents.map((e) => e.type).sort();
const CUTS: Array<[string, (engine: Engine, id: string) => void]> = [
  ["halt", (e) => e.halt(SYNTHETIC_OWNER, "stop")],
  ["pause", (e, id) => { e.pause(SYNTHETIC_OWNER, "P-1", id); }],
  ["stop of NEXUS", (e) => e.shutDown()],
];

test("what a cut-off run did that it may not is recorded, once, whatever cut it off", async () => {
  for (const [name, cut] of CUTS) {
    const h = held({ security: "PROVIDER_TOOL_NOT_ALLOWED", changed: ["secrets/outside.txt"] });
    const r = await atImplementation(h.agent);
    const running = r.engine.step("P-1", r.id);
    await h.state.started;
    cut(r.engine, r.id);
    h.state.release();
    await running;
    assert.deepEqual(securityTypes(r.engine, r.id), ["BOUNDARY_VIOLATION", "PROVIDER_TOOL_NOT_ALLOWED"], name);
  }
});

test("a violation told of while the run is going is on record at once and not twice", async () => {
  const h = held({ security: "PROVIDER_UNMEDIATED_TOOL" }, (req) => req.context.record?.violation("PROVIDER_UNMEDIATED_TOOL", "used a tool of its own"));
  const r = await atImplementation(h.agent);
  const running = r.engine.step("P-1", r.id);
  await h.state.started;
  assert.deepEqual(securityTypes(r.engine, r.id), ["PROVIDER_UNMEDIATED_TOOL"]);
  h.state.release();
  await running;
  assert.deepEqual(securityTypes(r.engine, r.id), ["PROVIDER_UNMEDIATED_TOOL"]);
});

test("a run stopped by its time limit still has what it did that it may not on record, however late it says so", async () => {
  const h = held({ status: "blocked", security: "PROVIDER_OUTSIDE_PLAN", changed: ["secrets/outside.txt"] });
  const db = openDb(":memory:");
  const engine = engineOn(db, h.agent);
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1", config: { runTimeoutMs: 30 } });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id);
  const result = await engine.step("P-1", id); // the agent has not returned
  assert.equal(result.assignment.state, "BLOCKED");
  assert.equal(engine.history("P-1", id)!.runs.at(-1)!.stop?.returnedAt, null);
  h.state.release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(securityTypes(engine, id), ["BOUNDARY_VIOLATION", "PROVIDER_OUTSIDE_PLAN"]);
  assert.ok(engine.history("P-1", id)!.runs.at(-1)!.stop?.returnedAt);
});

test("something a run could not be confirmed to have ended stays on record", async () => {
  const h = held({}, (req) => req.context.record?.stillRunning("the provider program did not confirm that it ended"));
  const r = await atImplementation(h.agent);
  const running = r.engine.step("P-1", r.id);
  await h.state.started;
  h.state.release();
  await running;
  assert.equal(implementations(r.engine, r.id)[0]!.stop?.unconfirmed, "the provider program did not confirm that it ended");
});

// NEXUS-09 (R-B4 remainder): a run that had reached a provider may have been charged, whatever ended it. Every offer to
// run the step again says so.
for (const asked of [true, false]) {
  test(`a blocked step whose run ${asked ? "had reached a provider says a retry may be charged again" : "had reached nobody says nothing about charges"}`, async () => {
    const db = openDb(":memory:");
    const agent: AgentAdapter = { agentId: AGENTS.implementer, role: "implementer", kind: "simulated", run: async () => ({ status: "blocked", reason: "synthetic ".repeat(80), turns: 1 }) };
    const engine = engineOn(db, agent, { asked: () => asked });
    engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
    engine.freezeRequirements("P-1", REQS);
    const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
    engine.start("P-1", id);
    await engine.runToWait("P-1", id);
    answer(engine, "P-1", id);
    await engine.step("P-1", id);
    const summary = engine.approvals.openRequest("P-1", id)!.payload.summary;
    assert.equal(/may be charged again/.test(summary), asked, summary);
    db.close();
  });
}

test("a step interrupted after its run reached a provider says, when offered again, that it may be charged again", async () => {
  const h = held();
  const db = openDb(":memory:");
  const first = engineOn(db, h.agent);
  first.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  first.freezeRequirements("P-1", REQS);
  const id = first.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  first.start("P-1", id);
  await first.runToWait("P-1", id);
  answer(first, "P-1", id);
  void first.step("P-1", id);
  await h.state.started;
  const next = engineOn(db, h.agent, { asked: () => true });
  next.recover();
  assert.match(next.approvals.openRequest("P-1", id)!.payload.summary, /may have been charged.*may be charged again/);
  h.state.release(); // or the first engine's step timer keeps the test process alive
});
