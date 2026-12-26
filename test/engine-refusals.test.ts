// NEXUS-08 D10: a refused start where no work took place consumes no attempt and no run, and terminates nothing.
// SYNTHETIC agents and owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentRequest, AgentResponse } from "../src/agents.ts";
import { openDb } from "../src/db.ts";
import { Engine, UNATTEMPTED_KEY } from "../src/engine.ts";
import { NexusError } from "../src/errors.ts";
import { fixtureAgent, GREETING_REQUIREMENTS } from "../src/execution/fixtures.ts";
import type { ExecutionSession } from "../src/execution/types.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { saveLimits, saveProjectSettings } from "../src/workspace/config.ts";
import { runHooks } from "../src/workspace/limits.ts";
import { answer } from "../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";

/** An implementer that refuses `refusals` times before anything is done, then does the work. */
async function refusing(refusals: number, config: Record<string, number> = {}, limited?: (db: ReturnType<typeof openDb>) => void, response: Partial<AgentResponse> = {}) {
  const db = openDb(":memory:");
  let left = refusals;
  const real = new SimulatedImplementer(AGENTS.implementer);
  const implementer: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req) => left-- > 0 ? { status: "blocked", turns: 0, reason: "ISOLATION_UNAVAILABLE: nothing was started", unattempted: true, ...response } : real.run(req),
  };
  const engine = new Engine({
    db, authenticator: new SyntheticAuthenticator(), now: fixedClock(), hooks: runHooks(db),
    agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})],
  });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1", config });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id);
  limited?.(db);
  return { db, engine, id };
}

test("refused starts are not counted against the run bound, so they cannot fail an assignment", async () => {
  const r = await refusing(5, { maxAgentRuns: 3 });
  const before = r.engine.get("P-1", r.id)!.runCount;
  for (let i = 0; i < 5; i++) {
    const a = await r.engine.runToWait("P-1", r.id);
    assert.equal(a.state, "BLOCKED", `refusal ${i + 1}: ${a.blockReason ?? ""}`);
    assert.equal(a.runCount, before, "no work took place");
    assert.equal(r.engine.approvals.openRequest("P-1", r.id)!.requestedDecision, "retry_step");
    answer(r.engine, "P-1", r.id);
  }
  const done = await r.engine.step("P-1", r.id);
  assert.equal(done.assignment.state, "VERIFICATION_BRIEFING", done.assignment.blockReason ?? "");
  assert.equal(done.assignment.runCount, before + 1);
  r.db.close();
});

test("refused starts use up no run or budget limit of the workspace or the project", async () => {
  const r = await refusing(3, {}, (db) => { saveLimits(db, { maxRunsTotal: 2 }); saveProjectSettings(db, "P-1", { maxRuns: 2 }); });
  for (let i = 0; i < 3; i++) {
    assert.equal((await r.engine.runToWait("P-1", r.id)).state, "BLOCKED");
    answer(r.engine, "P-1", r.id);
  }
  const done = await r.engine.step("P-1", r.id);
  assert.equal(done.deferred, undefined, done.deferred?.reason);
  assert.equal(done.assignment.state, "VERIFICATION_BRIEFING");
  r.db.close();
});

test("an answer that shows work was done is counted, whatever it says about itself", async () => {
  for (const response of [{ turns: 1 }, { changed: ["src/greet.ts"] }]) {
    const r = await refusing(5, {}, undefined, response);
    const before = r.engine.get("P-1", r.id)!.runCount;
    const a = await r.engine.runToWait("P-1", r.id);
    assert.equal(a.runCount, before + 1, JSON.stringify(response));
    answer(r.engine, "P-1", r.id);
    assert.equal((await r.engine.runToWait("P-1", r.id)).state, "BLOCKED", "two attempts were used: the owner is asked");
    r.db.close();
  }
});

/** A request for one step of the built-in application, as the engine would make it. */
const request = (requirements = GREETING_REQUIREMENTS): AgentRequest => ({
  runId: "RUN-1", sessionId: "SESS-1", projectId: "P-1", assignmentId: "A-1", maxTurns: 20, role: "architect", step: "ARCHITECTURE_ASSESSMENT",
  context: { requirements, workspaceRoot: "C:/synthetic/P-1", allowedPaths: null },
  input: { schema: "nexus.architecture-request/1", assignmentId: "A-1", projectId: "P-1", workspaceRoot: "C:/synthetic/P-1", snapshot: { id: "S-1", version: 1, digest: `sha256:${"a".repeat(64)}`, requirements } },
});

test("a fixture that could not open its session, or will not do the work, says that nothing was attempted", async () => {
  const refused = fixtureAgent("a", "architect", async () => { throw new NexusError("ISOLATION_UNAVAILABLE", "no container can be made"); });
  const answered = await refused.run(request());
  assert.deepEqual([answered.status, answered.unattempted, answered.turns], ["blocked", true, 0]);
  const unsupported = await refused.run(request(REQS));
  assert.deepEqual([unsupported.status, unsupported.unattempted, unsupported.turns], ["blocked", true, 0]);
});

test("a fixture that was stopped by a refusal while working has attempted the step", async () => {
  const session = { listFiles: () => { throw new NexusError("PERMISSION_DENIED", "not allowed"); }, close: async () => {} } as unknown as ExecutionSession;
  const answered = await fixtureAgent("a", "architect", async () => session).run(request());
  assert.deepEqual([answered.status, answered.unattempted ?? false, answered.turns], ["blocked", false, 1]);
});

// The provider's adapter reads the mark as "the engine recorded this answer and asked about it" (its C-N1b).
test("a refused start set aside by a pause counts as nothing and is not marked as recorded", async () => {
  const r = await refusing(0);
  const db = r.db;
  let asked = 0;
  const implementer: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    // Answers on the next turn of the event loop, so that the owner can act while it is "running".
    run: () => new Promise((resolve) => { asked++; setImmediate(() => resolve({ status: "blocked", turns: 0, reason: "UNSETTLED_CHANGES: a.txt", unattempted: true })); }),
  };
  const engine = new Engine({ db, authenticator: new SyntheticAuthenticator(), now: fixedClock(), hooks: runHooks(db), agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})] });
  const before = engine.get("P-1", r.id)!.runCount;
  const running = engine.step("P-1", r.id);
  engine.pause(SYNTHETIC_OWNER, "P-1", r.id);
  assert.equal((await running).discarded, true);
  const run = engine.history("P-1", r.id)!.runs.find((x) => x.step === "IMPLEMENTATION")!;
  assert.equal(run.status, "discarded");
  assert.equal(db.prepare("SELECT 1 FROM meta WHERE key=?").get(UNATTEMPTED_KEY(run.id)), undefined);
  assert.equal(engine.get("P-1", r.id)!.runCount, before, "no work took place");
  saveLimits(db, { maxRunsTotal: before + 1 });
  engine.resume(SYNTHETIC_OWNER, "P-1", r.id);
  assert.equal((await engine.step("P-1", r.id)).deferred, undefined, "the run that was set aside uses no run limit");
  assert.equal(asked, 2);
  db.close();
});

// NEXUS-08 D10: the reviewer's first program is what begins a review. Refused by NEXUS, nothing was reviewed.
test("a fixture reviewer whose first program NEXUS would not start has attempted nothing", async () => {
  const review = { ...request(), role: "reviewer", step: "INDEPENDENT_REVIEW", input: { report: { requirementCoverage: [] }, candidateId: "C-1" } } as unknown as AgentRequest;
  const answer = async (run: () => Promise<unknown>) => {
    const session = { digestAsync: async () => "d", run, startServer: async () => { throw new NexusError("LIMIT_REACHED", "too many"); }, close: async () => {} } as unknown as ExecutionSession;
    const r = await fixtureAgent("a", "reviewer", async () => session).run(review);
    return [r.status, r.unattempted ?? false, r.turns, r.reason];
  };
  for (const code of ["ISOLATION_UNAVAILABLE", "LIMIT_REACHED"] as const) {
    assert.deepEqual(await answer(async () => { throw new NexusError(code, "no program was started"); }), ["blocked", true, 0, `${code}: no program was started`]);
  }
  // Once a program of the review has run, a later refusal does not undo that.
  assert.deepEqual(await answer(async () => ({ outcome: "succeeded" })), ["blocked", false, 1, "LIMIT_REACHED: too many"]);
});
