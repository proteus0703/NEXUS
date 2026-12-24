// NEXUS-14 Q4, as observed: a reviewer's evidence may name lines of a file, and an answer that was refused is not paid for
// twice when the judgement as it is now accepts that same answer. SYNTHETIC agents and owner; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentResponse } from "../src/agents.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { evidenceFile, isInsideBoundary } from "../src/registry.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { answer } from "../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";

const ROOT = "C:/synthetic/P-1";

test("an evidence reference may end in a line or a range of lines, and the path before it is judged like every other", () => {
  assert.equal(evidenceFile("src/tally.js:8-10"), "src/tally.js");
  assert.equal(evidenceFile("src/tally.js:8"), "src/tally.js");
  assert.equal(evidenceFile("C:/synthetic/P-1/src/tally.js:12"), "C:/synthetic/P-1/src/tally.js");
  for (const kept of ["src/tally.js", "src/tally.js:", "src/tally.js:0", "src/tally.js:x", "src/tally.js:8-", "src/tally.js:8-10-12", "src/tally.js:stream:8x", ":8", "src/:8"]) {
    assert.equal(evidenceFile(kept), kept, `${kept} is left as it is`);
  }
  const inside = (ref: string) => isInsideBoundary(ROOT, evidenceFile(ref));
  for (const ok of ["src/tally.js:8-10", "src/tally.js:8", "test/tally.test.js:1-200", "C:/synthetic/P-1/src/tally.js:3", "src\\tally.js:8"]) assert.equal(inside(ok), true, ok);
  // Astra F1: a drive letter with no separator after it is drive-relative. It is never read as "file C, line 8".
  for (const drive of ["C:8", "C:8-10", "c:8", "Z:1", "C:tally.js:8", "C:src/tally.js:8-10", "C:..\\x.js:3"]) {
    assert.equal(evidenceFile(drive), drive, `${drive} stays whole`);
    assert.equal(inside(drive), false, drive);
  }
  assert.equal(inside("C"), true, "a file that is really named C is still a file");
  assert.equal(inside("C/a.js:8"), true);
  // Whatever the ending, a path that leaves the workspace or is not a plain path is refused as before.
  for (const bad of ["../outside.js:8", "..\\..\\Windows\\win.ini:1-2", "C:/other/a.js:8", "D:/synthetic/P-1/a.js:8", "//server/share/a.js:8", "/rooted.js:8",
    "src/tally.js:stream", "src/tally.js:stream:8", "src/tally.js::8", "C:tally.js:8", "src/tally.js:8:3", "src/tally.js :8", "src/a.:8"]) {
    assert.equal(inside(bad), false, bad);
  }
});

/** A reviewer that passes the candidate with one non-blocking finding whose evidence is the given reference. */
function reviewerCiting(ref: () => string) {
  const real = new SimulatedReviewer(AGENTS.reviewer, {});
  const state = { calls: 0 };
  const agent: AgentAdapter = {
    agentId: AGENTS.reviewer, role: "reviewer", kind: "simulated",
    run: async (req) => {
      state.calls++;
      const r = await real.run(req);
      const output = r.output as { findings: unknown[] };
      output.findings = [{ id: "F-1", severity: "non_blocking", requirementIds: [REQS[0]!.id], description: "A remark.", evidence: [{ kind: "file", ref: ref() }] }];
      return r;
    },
  };
  return { agent, state };
}

async function toReview(reviewer: AgentAdapter, implementer: AgentAdapter = new SimulatedImplementer(AGENTS.implementer)) {
  const db = openDb(":memory:");
  const engine = new Engine({ db, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, reviewer] });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: ROOT });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id);
  const a = await engine.runToWait("P-1", id);
  return { db, engine, id, state: a.state };
}
const lastRun = (engine: Engine, id: string, step: string) => engine.history("P-1", id)!.runs.filter((r) => r.step === step).at(-1)!;

test("a review whose evidence names lines of a workspace file is accepted; one that names a file outside is still refused", async () => {
  const ok = await toReview(reviewerCiting(() => "src/tally.js:8-10").agent);
  assert.equal(ok.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(lastRun(ok.engine, ok.id, "INDEPENDENT_REVIEW").status, "completed");
  const bad = await toReview(reviewerCiting(() => "../outside.js:8-10").agent);
  assert.equal(bad.state, "BLOCKED");
  assert.match(lastRun(bad.engine, bad.id, "INDEPENDENT_REVIEW").error ?? "", /BOUNDARY_VIOLATION@findings: evidence file \.\.\/outside\.js:8-10 is outside the workspace/);
  assert.deepEqual(bad.engine.completedWork("P-1", bad.id), [], "an answer that is still refused is not offered");
});

/**
 * Puts the record as Q4 left it: a review run that is on record as refused, holding an answer that the judgement as it is
 * now accepts. The judgement cannot be changed from a test, so the kept answer is: only its reference is rewritten.
 */
async function refusedThenAcceptable() {
  const reviewer = reviewerCiting(() => "../outside.js:8-10");
  const r = await toReview(reviewer.agent);
  const run = lastRun(r.engine, r.id, "INDEPENDENT_REVIEW");
  const kept = (r.db.prepare("SELECT output_json FROM agent_runs WHERE id=?").get(run.id) as { output_json: string }).output_json;
  r.db.prepare("UPDATE agent_runs SET output_json=? WHERE id=?").run(kept.replace("../outside.js:8-10", "src/tally.js:8-10"), run.id);
  return { ...r, reviewer, runId: run.id };
}

test("Q4: a refused review that would now be accepted is offered to the owner, and using it judges that answer without running the reviewer again", async () => {
  const r = await refusedThenAcceptable();
  const [work] = r.engine.completedWork("P-1", r.id);
  assert.equal(work?.runId, r.runId);
  assert.equal(work?.usable, true);
  assert.match(work?.refused ?? "", /outside the workspace/);
  // It is the owner's to take, at the step itself: the retry is approved first, and that alone starts nothing.
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId), /resume it to INDEPENDENT_REVIEW first/);
  assert.throws(() => r.engine.takeCompletedWork("not-the-owner", "P-1", r.id, r.runId));
  answer(r.engine, "P-1", r.id);
  const waiting = await r.engine.step("P-1", r.id);
  assert.equal(waiting.ran, false);
  assert.match(waiting.deferred?.reason ?? "", /^COMPLETED_WORK_WAITING: the answer of run .* was refused .* Use that answer, or run the step again/);
  await r.engine.runToWait("P-1", r.id);
  assert.equal(r.reviewer.state.calls, 1, "nothing ran again by itself");

  const after = r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId);
  assert.equal(after.state, "ARCHITECT_ASSESSMENT");
  assert.equal(r.reviewer.state.calls, 1, "the reviewer was not run again");
  const run = lastRun(r.engine, r.id, "INDEPENDENT_REVIEW");
  assert.equal(run.id, r.runId);
  assert.equal(run.status, "completed");
  assert.equal(r.engine.history("P-1", r.id)!.runs.filter((x) => x.step === "INDEPENDENT_REVIEW").length, 1);
  // What happened first stays on record: the refusal, its security event and the block.
  const noted = r.db.prepare("SELECT value v FROM meta WHERE key=?").get(`run_rejudged:${r.runId}`) as { v: string } | undefined;
  assert.match(noted?.v ?? "", /outside the workspace/);
  const h = r.engine.history("P-1", r.id)!;
  assert.ok(h.securityEvents.some((e) => e.type === "BOUNDARY_VIOLATION"));
  assert.ok(h.transitions.some((t) => t.event === "OUTPUT_INVALID"));
  assert.deepEqual(r.engine.completedWork("P-1", r.id), []);
  assert.equal((await r.engine.runToWait("P-1", r.id)).state, "AWAITING_OWNER_APPROVAL");
});

test("Q4: the owner may instead say the refused review is to be run again, and then it is", async () => {
  const r = await refusedThenAcceptable();
  answer(r.engine, "P-1", r.id);
  r.engine.discardCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId);
  assert.deepEqual(r.engine.completedWork("P-1", r.id), []);
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId), /no such finished work/);
  await r.engine.step("P-1", r.id);
  assert.equal(r.reviewer.state.calls, 2);
});

test("Q4: a refused implementation is never offered again, since what its run changed was judged too and is not kept", async () => {
  const real = new SimulatedImplementer(AGENTS.implementer);
  const implementer: AgentAdapter = { agentId: AGENTS.implementer, role: "implementer", kind: "simulated", run: async (req): Promise<AgentResponse> => ({ ...(await real.run(req)), changed: ["../outside.txt"] }) };
  const r = await toReview(new SimulatedReviewer(AGENTS.reviewer, {}), implementer);
  assert.equal(r.state, "BLOCKED");
  const run = lastRun(r.engine, r.id, "IMPLEMENTATION");
  assert.equal(run.status, "invalid");
  assert.match(run.error ?? "", /changes outside the authorised paths/);
  assert.deepEqual(r.engine.completedWork("P-1", r.id), [], "its report alone would pass, and that is not enough");
});
