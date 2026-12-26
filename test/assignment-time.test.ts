// NEXUS-09: how long the runs of one assignment may take in all. It bounds a run that starts and, once used up, refuses
// the next. SYNTHETIC: run times are written into the record.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { writeLimitSetting } from "../src/isolation/limits.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { runHooks } from "../src/workspace/limits.ts";
import { answer } from "../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";

async function atImplementation(implementerDelayMs = 0) {
  const db = openDb(":memory:");
  const engine = new Engine({
    db, hooks: runHooks(db), authenticator: new SyntheticAuthenticator(), now: fixedClock(),
    agents: [new SimulatedArchitect(AGENTS.architect, {}), new SimulatedImplementer(AGENTS.implementer, { delayMs: implementerDelayMs }), new SimulatedReviewer(AGENTS.reviewer, {})],
  });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id);
  writeLimitSetting(db, { projectId: "P-1" }, { assignmentMinutes: 1 });
  /** As if the runs so far had taken `ms` in all. */
  const took = (ms: number) => db.prepare("UPDATE agent_runs SET started_at=?, ended_at=? WHERE assignment_id=?")
    .run("2026-01-01T00:00:00.000Z", new Date(Date.parse("2026-01-01T00:00:00.000Z") + ms).toISOString(), id);
  return { db, engine, id, took };
}

test("once an assignment's runs have taken what they may, no further run starts", async () => {
  const r = await atImplementation();
  r.took(61_000);
  const result = await r.engine.step("P-1", r.id);
  assert.equal(result.ran, false);
  assert.match(result.deferred!.reason, /run time limit of 1 minute for this assignment is used up/);
  r.db.close();
});

test("a run is given no more than what is left of the assignment's run time, and says which limit stopped it", async () => {
  const r = await atImplementation(2_500);
  r.took(58_500);
  const result = await r.engine.step("P-1", r.id);
  assert.equal(result.assignment.state, "BLOCKED", result.assignment.blockReason ?? "");
  assert.match(result.assignment.blockReason ?? "", /what was left of the assignment's run time limit/);
  await new Promise((done) => setTimeout(done, 1_500));
  r.db.close();
});

// A run cut off by a crash is closed when NEXUS next starts: the time between is not time the run took.
test("a run counts no longer than its own time limit, however late it was recorded as ended", async () => {
  const r = await atImplementation();
  writeLimitSetting(r.db, { projectId: "P-1" }, { assignmentMinutes: 300 }); // more than one run's own limit of four hours, less than the time gone by
  r.took(10 * 3_600_000);
  const result = await r.engine.step("P-1", r.id);
  assert.equal(result.ran, true, result.deferred?.reason);
  r.db.close();
});
