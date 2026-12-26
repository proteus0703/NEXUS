// Requirement B5: what NEXUS takes up again by itself after an interruption, and what it leaves to the owner. SYNTHETIC agents and owner.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentRequest, AgentResponse } from "../src/agents.ts";
import { openDb, type Db } from "../src/db.ts";
import { Engine, type EngineHooks } from "../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { AutoRecovery, driveMarks, recoveryNote, RETRY_DELAYS_MS } from "../src/workspace/auto-recovery.ts";
import { intentNow, Scheduler } from "../src/workspace/scheduler.ts";
import { answer } from "../testkit/rig.ts";
import { stopViews } from "../src/ui/stops.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";

/** An implementer that counts its calls; while `hold` is set it does not return. `tell`: it reports finished work at once. */
function implementer() {
  const real = new SimulatedImplementer(AGENTS.implementer);
  const state = { calls: 0, hold: false, tell: false, blocked: false, started: () => {}, release: () => {} };
  const agent: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req: AgentRequest): Promise<AgentResponse> => {
      state.calls++;
      if (state.blocked) return { status: "blocked", turns: 0, unattempted: true, reason: "START_REFUSED: the provider program was not started" };
      const response = await real.run(req);
      if (state.tell) req.context.record?.completed(response);
      if (state.hold) { const gate = new Promise<void>((r) => { state.release = r; }); state.started(); await gate; }
      return response;
    },
  };
  return { agent, state };
}

/** Engines whose run was left hanging, as a process that ended would leave it: told to stop when the file is done, to end their timers. */
const abandoned: Array<[Engine, () => void]> = [];
after(() => { for (const [engine, release] of abandoned) { engine.shutDown(); release(); } });

interface Facts { never: boolean; refuse: string | null; retryable?: boolean }
function setup(more: { maxStepAttempts?: number } = {}) {
  const db = openDb(":memory:");
  const impl = implementer();
  const facts: Facts = { never: false, refuse: null };
  const hooks: EngineHooks = {
    neverExecuted: () => facts.never,
    admit: () => (facts.refuse === null ? { ok: true } : { ok: false, reason: facts.refuse, retryable: facts.retryable === true }),
  };
  const engineOn = () => new Engine({ db, hooks, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), impl.agent, new SimulatedReviewer(AGENTS.reviewer, {})] });
  const engine = engineOn();
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1", config: { maxStepAttempts: more.maxStepAttempts ?? 3, maxAgentRuns: 20 } });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  return { db, engine, engineOn, id, impl, facts };
}
type Rig = ReturnType<typeof setup>;

async function toImplementation(r: Rig): Promise<void> {
  r.engine.start("P-1", r.id);
  await r.engine.runToWait("P-1", r.id);
  answer(r.engine, "P-1", r.id);
}
/** NEXUS ends while the implementer is at work, and starts again: a new engine and scheduler over the same record. */
async function cutOff(r: Rig, how: "crash" | "stop" = "crash") {
  await toImplementation(r);
  r.impl.state.hold = true;
  const started = new Promise<void>((resolve) => { r.impl.state.started = resolve; });
  const scheduler = new Scheduler(r.engine, driveMarks(r.db));
  scheduler.kick("P-1", r.id);
  await started;
  if (how === "stop") { scheduler.close(); r.engine.shutDown(); r.impl.state.release(); await scheduler.idle(); }
  if (how === "crash") abandoned.push([r.engine, r.impl.state.release]);
  r.impl.state.hold = false;
  return restarted(r);
}
function restarted(r: Rig, now: () => number = Date.now) {
  const engine = r.engineOn();
  engine.recover();
  const scheduler = new Scheduler(engine, driveMarks(r.db));
  return { engine, scheduler, recovery: new AutoRecovery({ engine, db: r.db, scheduler, now }) };
}
const state = (engine: Engine, id: string) => engine.get("P-1", id)!.state;

test("a run that was never sent is run again by itself, and the work goes on to the next decision", async () => {
  const r = setup();
  const next = await cutOff(r);
  r.facts.never = true;
  assert.equal(state(next.engine, r.id), "INTERRUPTED");
  next.recovery.sweep();
  await next.scheduler.idle();
  assert.equal(state(next.engine, r.id), "AWAITING_OWNER_APPROVAL");
  assert.equal(r.impl.state.calls, 2);
  assert.equal(next.engine.approvals.openRequest("P-1", r.id)!.requestedDecision, "accept_candidate", "acceptance is still the owner's");
  assert.ok(next.engine.history("P-1", r.id)!.transitions.some((t) => t.event === "AUTO_RESUME" && t.actor.startsWith("engine:")));
});

test("a run that may have been sent is not repeated: the owner is told why, and decides", async () => {
  const r = setup();
  const next = await cutOff(r);
  next.recovery.sweep();
  next.recovery.sweep();
  await next.scheduler.idle();
  assert.equal(state(next.engine, r.id), "INTERRUPTED");
  assert.equal(r.impl.state.calls, 1);
  assert.match(recoveryNote(r.db, "P-1", r.id)!.why, /cannot tell whether .* was carried out.*not repeated.*approve/i);
  const shown = stopViews(next.engine, next.engine.history("P-1", r.id)!, false, recoveryNote(r.db, "P-1", r.id));
  assert.ok(shown.some((s) => s.what === "Not taken up again by itself." && /cannot tell whether/.test(s.next)), "the owner is shown why");
});

test("work that had finished is used without another call, also after a clean stop", async () => {
  for (const how of ["crash", "stop"] as const) {
    const r = setup();
    r.impl.state.tell = true;
    const next = await cutOff(r, how);
    next.recovery.sweep();
    await next.scheduler.idle();
    assert.equal(state(next.engine, r.id), "AWAITING_OWNER_APPROVAL", how);
    assert.equal(r.impl.state.calls, 1, how);
    next.recovery.sweep();
    await next.scheduler.idle();
    assert.equal(r.impl.state.calls, 1, "a second look repeats nothing");
    assert.equal(next.engine.history("P-1", r.id)!.runs.filter((x) => x.step === "IMPLEMENTATION" && x.status === "completed").length, 1);
  }
});

test("pause, emergency halt, project halt, rejection and withdrawn consent are never overridden", async () => {
  const cases: Array<[string, (r: Rig, n: ReturnType<typeof restarted>) => void, string]> = [
    ["project pause", (_r, n) => n.engine.pauseProject(SYNTHETIC_OWNER, "P-1"), "INTERRUPTED"],
    ["emergency halt", (_r, n) => n.engine.halt(SYNTHETIC_OWNER, "stop"), "HALTED"],
    ["project halt", (_r, n) => n.engine.haltProject(SYNTHETIC_OWNER, "P-1", "stop"), "HALTED"],
    ["rejected", (r, n) => { answer(n.engine, "P-1", r.id, "reject"); }, "REJECTED"],
    ["consent withdrawn or limit used up", (r) => { r.facts.refuse = "you have taken back your consent"; }, "INTERRUPTED"],
  ];
  for (const [name, act, expected] of cases) {
    const r = setup();
    const next = await cutOff(r);
    r.facts.never = true;
    act(r, next);
    next.recovery.sweep();
    await next.scheduler.idle();
    assert.equal(state(next.engine, r.id), expected, name);
    assert.equal(r.impl.state.calls, 1, name);
  }
});

test("an assignment with no attempt left is left for the owner, never failed by recovery", async () => {
  const r = setup({ maxStepAttempts: 2 });
  const next = await cutOff(r);
  r.facts.never = true;
  r.db.prepare("UPDATE assignments SET run_count=1000 WHERE id=?").run(r.id);
  next.recovery.sweep();
  assert.equal(state(next.engine, r.id), "INTERRUPTED");
  assert.match(recoveryNote(r.db, "P-1", r.id)!.why, /run limit/);
});

test("a provider program that could not be started is tried again later, a bounded number of times", async () => {
  const r = setup();
  await toImplementation(r);
  r.impl.state.blocked = true;
  r.facts.never = true;
  await new Scheduler(r.engine, driveMarks(r.db)).drive("P-1", r.id);
  assert.equal(state(r.engine, r.id), "BLOCKED");
  let clock = 1_000_000;
  const next = restarted(r, () => clock);
  const sweep = async () => { next.recovery.sweep(); await next.scheduler.idle(); };
  await sweep();
  assert.equal(r.impl.state.calls, 1, "not at once");
  assert.match(recoveryNote(r.db, "P-1", r.id)!.why, /try again/);
  for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
    clock += delay;
    await sweep();
    assert.equal(r.impl.state.calls, i + 2);
  }
  clock += 24 * 3_600_000;
  await sweep();
  assert.equal(r.impl.state.calls, RETRY_DELAYS_MS.length + 1, "then it stops trying");
  assert.match(recoveryNote(r.db, "P-1", r.id)!.why, /gave up/);
  assert.equal(state(next.engine, r.id), "BLOCKED");
});

test("work that was being continued when NEXUS ended between two steps is continued; a single step is not", async () => {
  const r = setup();
  await toImplementation(r);
  const fresh = restarted(r);
  fresh.recovery.sweep();
  await fresh.scheduler.idle();
  assert.equal(r.impl.state.calls, 0, "nothing was asked to run continuously");
  driveMarks(r.db).set("P-1", r.id, intentNow(fresh.engine, "P-1", r.id, false));
  fresh.recovery.sweep();
  await fresh.scheduler.idle();
  assert.equal(state(fresh.engine, r.id), "AWAITING_OWNER_APPROVAL");
  assert.equal(driveMarks(r.db).get("P-1", r.id), null);
});

test("what was interrupted before NEXUS could take work up by itself is left to the owner", async () => {
  const r = setup();
  await toImplementation(r);
  r.impl.state.hold = true;
  const started = new Promise<void>((resolve) => { r.impl.state.started = resolve; });
  void r.engine.runToWait("P-1", r.id);
  await started;
  abandoned.push([r.engine, r.impl.state.release]);
  r.impl.state.hold = false;
  r.facts.never = true;
  const next = restarted(r);
  next.recovery.sweep();
  await next.scheduler.idle();
  assert.equal(state(next.engine, r.id), "INTERRUPTED");
  assert.equal(r.impl.state.calls, 1);
  assert.match(recoveryNote(r.db, "P-1", r.id)!.why, /before NEXUS took work up by itself/);
});

test("finished work of a single step is used, and nothing further is run that the owner did not ask for", async () => {
  const r = setup();
  await toImplementation(r);
  r.impl.state.tell = true;
  r.impl.state.hold = true;
  const started = new Promise<void>((resolve) => { r.impl.state.started = resolve; });
  new Scheduler(r.engine, driveMarks(r.db)).kick("P-1", r.id, true);
  await started;
  abandoned.push([r.engine, r.impl.state.release]);
  r.impl.state.hold = false;
  const next = restarted(r);
  next.recovery.sweep();
  await next.scheduler.idle();
  assert.equal(state(next.engine, r.id), "VERIFICATION_BRIEFING");
  assert.equal(next.engine.history("P-1", r.id)!.runs.filter((x) => x.step === "INDEPENDENT_REVIEW").length, 0);
});

// B-F2: what was asked for survives an automatic retry.
for (const single of [false, true]) {
  test(`after an automatic retry ${single ? "a single step stops after that step" : "work asked to run on goes on to the next owner decision"}`, async () => {
    const r = setup();
    await toImplementation(r);
    r.impl.state.blocked = true;
    r.facts.never = true;
    await new Scheduler(r.engine, driveMarks(r.db)).drive("P-1", r.id, single);
    assert.equal(state(r.engine, r.id), "BLOCKED");
    let clock = 1_000_000;
    const next = restarted(r, () => clock);
    next.recovery.sweep();
    await next.scheduler.idle();
    r.impl.state.blocked = false;
    clock += RETRY_DELAYS_MS[0]!;
    next.recovery.sweep();
    await next.scheduler.idle();
    assert.equal(state(next.engine, r.id), single ? "VERIFICATION_BRIEFING" : "AWAITING_OWNER_APPROVAL");
    assert.equal(r.impl.state.calls, 2);
    next.recovery.sweep();
    await next.scheduler.idle();
    assert.equal(state(next.engine, r.id), single ? "VERIFICATION_BRIEFING" : "AWAITING_OWNER_APPROVAL", "a later look adds nothing");
  });
}

// B-F3: a stop the owner imposed and later removed leaves nothing authorised behind it.
const STOPS: Array<[string, (e: Engine, id: string) => void]> = [
  ["project pause and resume", (e) => { e.pauseProject(SYNTHETIC_OWNER, "P-1"); e.resumeProject(SYNTHETIC_OWNER, "P-1"); }],
  ["pause all and resume all", (e) => { e.pauseAll(SYNTHETIC_OWNER); e.resumeEligible(SYNTHETIC_OWNER); }],
  ["emergency halt and clear", (e) => { e.halt(SYNTHETIC_OWNER, "stop"); e.clearHalt(SYNTHETIC_OWNER); }],
  ["project halt and clear", (e) => { e.haltProject(SYNTHETIC_OWNER, "P-1", "stop"); e.clearProjectHalt(SYNTHETIC_OWNER, "P-1"); }],
  ["consent withdrawn", (e) => { e.supersedeExecution(); }],
];
for (const [name, stop] of STOPS) {
  test(`${name}: an interrupted or blocked run is not taken up again by itself`, async () => {
    const cut = setup();
    const next = await cutOff(cut);
    cut.facts.never = true;
    stop(next.engine, cut.id);
    next.recovery.sweep();
    await next.scheduler.idle();
    assert.equal(cut.impl.state.calls, 1, "interrupted");

    const r = setup();
    await toImplementation(r);
    r.impl.state.blocked = true;
    r.facts.never = true;
    await new Scheduler(r.engine, driveMarks(r.db)).drive("P-1", r.id);
    stop(r.engine, r.id);
    r.impl.state.blocked = false;
    let clock = 1_000_000;
    const later = restarted(r, () => clock);
    for (let i = 0; i < 3; i++) { later.recovery.sweep(); await later.scheduler.idle(); clock += RETRY_DELAYS_MS.at(-1)!; }
    assert.equal(r.impl.state.calls, 1, "blocked");
  });

  test(`${name}: work that was queued is dropped, and neither the queue nor a later look starts it`, async () => {
    const r = setup();
    await toImplementation(r);
    r.facts.refuse = "waiting for room";
    r.facts.retryable = true;
    const scheduler = new Scheduler(r.engine, driveMarks(r.db));
    await scheduler.drive("P-1", r.id);
    assert.equal(scheduler.queued().length, 1);
    stop(r.engine, r.id);
    r.facts.refuse = null;
    scheduler.reconsider();
    await scheduler.idle();
    new AutoRecovery({ engine: r.engine, db: r.db, scheduler }).sweep();
    await scheduler.idle();
    assert.equal(r.impl.state.calls, 0);
  });
}

test("a stop between two steps of work NEXUS was carrying on is not undone by removing it", async () => {
  const r = setup();
  await toImplementation(r);
  driveMarks(r.db).set("P-1", r.id, intentNow(r.engine, "P-1", r.id, false));
  r.engine.pauseProject(SYNTHETIC_OWNER, "P-1");
  r.engine.resumeProject(SYNTHETIC_OWNER, "P-1");
  const next = restarted(r);
  next.recovery.sweep();
  await next.scheduler.idle();
  assert.equal(r.impl.state.calls, 0);
});
