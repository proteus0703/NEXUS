// Stopping the workspace (rel 9.2), with the real engine and scheduler and simulated agents.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { stopWorkspace } from "../../src/ui/shutdown.ts";
import { saveLimits } from "../../src/workspace/config.ts";
import { runHooks } from "../../src/workspace/limits.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { AGENTS, REQS } from "../../testkit/world.ts";

test("stopping closes the scheduler first: a run that ends while NEXUS closes hands its slot to nothing", async () => {
  const db = openDb(":memory:");
  let now = 0;
  let asked: () => void = () => undefined;
  const working = new Promise<void>((r) => { asked = r; });
  let finish: () => void = () => undefined;
  const gate = new Promise<void>((r) => { finish = r; });
  const override = async () => { asked(); await gate; return undefined; };
  const engine = new Engine({ db, hooks: runHooks(db), authenticator: new SyntheticAuthenticator(), now: () => new Date(1_000_000 + now++).toISOString(),
    agents: [new SimulatedArchitect(AGENTS.architect, { override }), new SimulatedImplementer(AGENTS.implementer, { override }), new SimulatedReviewer(AGENTS.reviewer, { override })] });
  const ids = ["P-1", "P-2"].map((p) => {
    engine.registerProject({ id: p, name: p, workspaceRoot: `C:/synthetic/${p}` });
    engine.freezeRequirements(p, REQS);
    const id = engine.createAssignment(p, { title: p, agents: AGENTS }).id;
    engine.start(p, id);
    return id;
  });
  saveLimits(db, { maxAgentSlots: 1 });
  const scheduler = new Scheduler(engine);
  scheduler.kick("P-1", ids[0]!);
  await working;
  scheduler.kick("P-2", ids[1]!);
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduler.queued().length, 1, "the second assignment waits for the slot");

  const done: string[] = [];
  await stopWorkspace({
    // As in the launcher, the runs under way end while the execution layer closes.
    env: { engine, scheduler, closeExecution: async () => { finish(); await scheduler.idle(); done.push("execution"); }, close: () => { done.push("records"); } },
    server: { close: async () => { done.push("server"); } },
    instance: { release: () => { done.push("instance"); } },
  });
  await scheduler.idle();
  assert.deepEqual(done, ["server", "execution", "records", "instance"]);
  assert.equal(engine.history("P-2", ids[1]!)!.runs.length, 0, "nothing new was started");
  assert.ok(engine.history("P-1", ids[0]!)!.runs.length > 0);
});

test("the launcher stops through it", () => {
  assert.match(readFileSync(new URL("../../src/ui/main.ts", import.meta.url), "utf8"), /await stopWorkspace\(\{ env, server, auth, instance \}\)/);
});

// A clean stop during a run (review D, D-3). The record is a file, so that it can be opened again as at the next start.

/** An implementer's program: while held, its run lasts until it is ended, and then says what one that was cut off says. */
function program() {
  let started: () => void = () => undefined;
  let finish: () => void = () => undefined;
  let running: Promise<void> | null = null;
  let ended: Promise<void> | null = null;
  return {
    /** The next implementer run is held. Resolves when it has started. */
    hold(): Promise<void> {
      running = new Promise<void>((r) => { started = r; });
      ended = new Promise<void>((r) => { finish = r; });
      return running;
    },
    end(): void { finish(); },
    override: async (req: { step: string }) => {
      if (req.step !== "IMPLEMENTATION" || ended === null) return undefined;
      const until = ended;
      ended = null; // the run after this one is not held
      started();
      await until;
      return { status: "blocked" as const, turns: 1, reason: "the application's tests did not pass: cancelled" };
    },
  };
}

function open(path: string, held: ReturnType<typeof program>) {
  const db = openDb(path);
  const engine = new Engine({ db, hooks: runHooks(db), authenticator: new SyntheticAuthenticator(),
    agents: [new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer, { override: held.override }), new SimulatedReviewer(AGENTS.reviewer)] });
  return { db, engine, scheduler: new Scheduler(engine) };
}
type Opened = ReturnType<typeof open>;

function approve(engine: Engine, assignmentId: string): void {
  const req = engine.approvals.openRequest("P-1", assignmentId)!;
  engine.approvals.submitDecision(SYNTHETIC_OWNER, { requestId: req.id, projectId: "P-1", assignmentId, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision, verdict: "approve" });
}

/** A record with one assignment whose implementation is next. */
async function planned(t: TestContext) {
  const folder = tempDir("stop-");
  const path = join(folder.dir, "nexus.db");
  const held = program();
  const w = open(path, held);
  t.after(() => folder.cleanup());
  w.engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  w.engine.freezeRequirements("P-1", REQS);
  const id = w.engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  w.engine.start("P-1", id);
  await w.engine.runToWait("P-1", id);
  approve(w.engine, id);
  return { path, held, w, id };
}

/** Stops as the launcher does. With `ends`, the program ends while NEXUS closes; without, it has not when the record closes. */
async function stop(w: Opened, held: ReturnType<typeof program>, ends: boolean): Promise<void> {
  await stopWorkspace({
    env: { engine: w.engine, scheduler: w.scheduler, closeExecution: async () => { if (ends) { held.end(); await w.scheduler.idle(); } }, close: () => { w.db.close(); } },
    server: { close: async () => {} }, instance: { release() {} },
  });
  held.end();
  await w.scheduler.idle();
}

/** The next start of the same record. */
function restart(path: string, held: ReturnType<typeof program>): Opened {
  const w = open(path, held);
  w.engine.recover();
  return w;
}

const implementations = (w: Opened, id: string): string[] => w.engine.history("P-1", id)!.runs.filter((r) => r.step === "IMPLEMENTATION").map((r) => r.status);

for (const [when, ends] of [["ends while NEXUS closes", true], ["has not ended when the record closes", false]] as const) {
  test(`a clean stop during a run leaves it interrupted, twice over, when its program ${when}`, async (t) => {
    const { path, held, w: first, id } = await planned(t);
    let w = first;
    for (const round of [1, 2]) {
      const running = held.hold();
      w.scheduler.kick("P-1", id);
      await running;
      await stop(w, held, ends);
      w = restart(path, held);
      assert.equal(w.engine.get("P-1", id)!.state, "INTERRUPTED", `after stop ${round}`);
      assert.equal(w.engine.approvals.openRequest("P-1", id)!.requestedDecision, "resume_interrupted_step");
      assert.deepEqual(implementations(w, id), Array(round).fill("interrupted"));
      assert.equal(w.engine.history("P-1", id)!.runs.at(-1)!.output, null, "no result is on record");
      approve(w.engine, id);
    }
    // Two stops have used no attempt: of the two the step has, the first is still to be made.
    w.scheduler.kick("P-1", id);
    await w.scheduler.idle();
    assert.deepEqual(implementations(w, id), ["interrupted", "interrupted", "completed"]);
    assert.equal(w.engine.history("P-1", id)!.runs.at(-1)!.attempt, 1);
    assert.equal(w.engine.get("P-1", id)!.state, "AWAITING_OWNER_APPROVAL");
    w.db.close();
  });

  for (const [hold, apply, lift] of [
    ["a halt", (e: Engine) => e.halt(SYNTHETIC_OWNER, "stop"), (e: Engine) => e.clearHalt(SYNTHETIC_OWNER)],
    ["a pause", (e: Engine) => e.pauseProject(SYNTHETIC_OWNER, "P-1"), (e: Engine) => e.resumeProject(SYNTHETIC_OWNER, "P-1")],
  ] as const) {
    test(`${hold} and then a clean stop leave the run discarded and ${hold} in place, when its program ${when}`, async (t) => {
      const { path, held, w: first, id } = await planned(t);
      const running = held.hold();
      first.scheduler.kick("P-1", id);
      await running;
      apply(first.engine);
      const suspended = first.engine.get("P-1", id)!.state;
      await stop(first, held, ends);
      const w = restart(path, held);
      assert.equal(w.engine.get("P-1", id)!.state, suspended);
      assert.equal(w.engine.get("P-1", id)!.interruptedRunId, null);
      assert.equal(w.engine.approvals.openRequest("P-1", id), null);
      assert.deepEqual(implementations(w, id), ["discarded"]);
      lift(w.engine);
      w.scheduler.kick("P-1", id);
      await w.scheduler.idle();
      assert.deepEqual(implementations(w, id), ["discarded", "completed"]);
      w.db.close();
    });
  }
}

test("once NEXUS is stopping, nothing more is started", async (t) => {
  const { w, id } = await planned(t);
  w.engine.shutDown();
  await assert.rejects(w.engine.step("P-1", id), { code: "STOPPING" });
  w.scheduler.kick("P-1", id);
  await w.scheduler.idle();
  assert.deepEqual(implementations(w, id), []);
  w.db.close();
});
