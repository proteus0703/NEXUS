// A crash while an assignment is paused or halted with a run in flight must never lead to a silent repeat.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { rig, answer, drive, type Rig } from "../testkit/rig.ts";
import { tempDir } from "../testkit/tmp.ts";
import { SYNTHETIC_AGENT, SYNTHETIC_OWNER } from "../testkit/synthetic.ts";
import { count, hasCode as code, oneRow } from "../testkit/helpers.ts";
import { nextState } from "../src/workflow.ts";
import { applyTransition, type Actor } from "../src/assignments.ts";

const OWNER_ACTOR: Actor = { kind: "owner", id: "synthetic-owner", assurance: "synthetic" };

type Mode = "run" | "pause" | "halt" | "pause-halt";

/** Builds a database in which an implementer run was in flight when the process died, then returns a fresh engine on it. */
async function crashed(mode: Mode, config: Partial<Parameters<typeof rig>[0] extends infer O ? (O extends { config?: infer C } ? NonNullable<C> : never) : never> = {}) {
  const path = join(tempDir("recovery").dir, "nexus.db");
  const r1 = rig({ path, config });
  const a = r1.create();
  await drive(r1, a.id, "REQUIREMENTS_APPROVAL");
  answer(r1.engine, r1.projectId, a.id);
  // a second assignment waiting for the owner, to prove its approval record is untouched
  const b = r1.create("bystander");
  await drive(r1, b.id, "REQUIREMENTS_APPROVAL");
  const bystanderBefore = JSON.stringify(r1.engine.approvals.openRequest(r1.projectId, b.id));
  r1.db.close();
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "test/fixtures/crash-child.ts", path, "P-1", a.id, mode], { encoding: "utf8" });
  assert.equal(child.status, 3, `the child must crash with exit code 3, got ${child.status}\n${child.stderr}`);
  const r2 = rig({ path });
  return { r2, a, b, bystanderBefore, path };
}
const stateOf = (r: Rig, id: string) => r.engine.get(r.projectId, id)!.state;
const implRuns = (r: Rig, id: string) => r.engine.history(r.projectId, id)!.runs.filter((x) => x.step === "IMPLEMENTATION");

test("crash while PAUSED: recovery keeps the pause, preserves the interrupted run, and asks the owner", async () => {
  const { r2, a } = await crashed("pause");
  assert.equal(stateOf(r2, a.id), "PAUSED", "the owner's pause was persisted before the crash");
  const transitionsBefore = r2.engine.history(r2.projectId, a.id)!.transitions.length;

  const rec = r2.engine.recover();
  assert.equal(rec.length, 1);
  assert.equal(rec[0]!.outcome, "awaiting-owner-decision");
  assert.equal(stateOf(r2, a.id), "PAUSED", "the paused condition is retained");
  assert.equal(r2.implementer.calls, 0, "recovery never launches an agent");

  const h = r2.engine.history(r2.projectId, a.id)!;
  const run = implRuns(r2, a.id)[0]!;
  assert.equal(run.status, "interrupted");
  assert.ok(run.endedAt, "the interrupted run is closed, not deleted");
  assert.ok(h.assignment.interruptedRunId === run.id, "the assignment identifies the interrupted execution");
  assert.equal(h.transitions.length, transitionsBefore + 1, "the recovery event is on the transition record");
  const req = r2.engine.approvals.openRequest(r2.projectId, a.id)!;
  assert.deepEqual([req.kind, req.requestedDecision], ["INTERVENTION", "acknowledge_interrupted_run"]);
  assert.ok(req.payload.evidence.some((e) => e.ref === `run:${run.id}`), "the request names the interrupted run");
  assert.ok(h.securityEvents.some((e) => e.type === "RUN_INTERRUPTED_WHILE_SUSPENDED"));
});

test("resume is refused until the owner has made the recovery decision", async () => {
  const { r2, a } = await crashed("pause");
  r2.engine.recover();
  assert.throws(() => r2.engine.resume(SYNTHETIC_OWNER, r2.projectId, a.id), code("RECOVERY_DECISION_REQUIRED"));
  assert.equal(stateOf(r2, a.id), "PAUSED");
  assert.equal((await r2.engine.step(r2.projectId, a.id)).ran, false);
  assert.equal(r2.implementer.calls, 0);
});

test("after the owner acknowledges, the pause is still in place; only an explicit resume repeats the step", async () => {
  const { r2, a } = await crashed("pause");
  r2.engine.recover();
  assert.throws(() => answer(r2.engine, r2.projectId, a.id, "approve", SYNTHETIC_AGENT), code("PRINCIPAL_NOT_PERMITTED"));
  assert.equal(r2.engine.get(r2.projectId, a.id)!.interruptedRunId !== null, true, "an agent cannot clear the recovery condition");

  answer(r2.engine, r2.projectId, a.id);
  const after = r2.engine.get(r2.projectId, a.id)!;
  assert.equal(after.state, "PAUSED", "acknowledging does not lift the pause");
  assert.equal(after.interruptedRunId, null);
  assert.equal(r2.engine.approvals.listRequests(r2.projectId, a.id).at(-1)!.status, "approved");
  assert.equal((await r2.engine.step(r2.projectId, a.id)).ran, false, "still nothing runs");
  assert.equal(r2.implementer.calls, 0);

  r2.engine.resume(SYNTHETIC_OWNER, r2.projectId, a.id);
  assert.equal(stateOf(r2, a.id), "IMPLEMENTATION");
  assert.equal(r2.implementer.calls, 0, "resuming does not itself run anything");
  const done = await r2.engine.runToWait(r2.projectId, a.id);
  assert.equal(done.state, "AWAITING_OWNER_APPROVAL");
  assert.deepEqual(implRuns(r2, a.id).map((x) => x.status), ["interrupted", "completed"], "the interrupted run stays on the record beside the explicit retry");
});

test("the owner may instead reject: the assignment is REJECTED and the step never runs again", async () => {
  const { r2, a } = await crashed("pause");
  r2.engine.recover();
  answer(r2.engine, r2.projectId, a.id, "reject");
  assert.equal(stateOf(r2, a.id), "REJECTED");
  assert.equal(r2.implementer.calls, 0);
  assert.equal(implRuns(r2, a.id).length, 1);
});

test("crash while HALTED: the halt survives, and clearing it does not lift the recovery decision", async () => {
  const { r2, a, b, bystanderBefore } = await crashed("halt");
  assert.equal(r2.engine.isHalted(), true);
  assert.equal(stateOf(r2, a.id), "HALTED");
  assert.equal(r2.engine.recover()[0]!.outcome, "awaiting-owner-decision");
  assert.equal(stateOf(r2, a.id), "HALTED");

  r2.engine.clearHalt(SYNTHETIC_OWNER);
  assert.equal(r2.engine.isHalted(), false);
  assert.equal(stateOf(r2, a.id), "HALTED", "the assignment with an unresolved interrupted run stays halted");
  assert.equal(stateOf(r2, b.id), "REQUIREMENTS_APPROVAL", "an unaffected assignment returns to where it was");
  assert.equal(JSON.stringify(r2.engine.approvals.openRequest(r2.projectId, b.id)), bystanderBefore, "its pending approval is unchanged");
  assert.equal((await r2.engine.step(r2.projectId, a.id)).ran, false);

  answer(r2.engine, r2.projectId, a.id);
  assert.equal(stateOf(r2, a.id), "HALTED", "acknowledging does not clear the halt");
  assert.equal(r2.implementer.calls, 0);
  r2.engine.clearHalt(SYNTHETIC_OWNER);
  assert.equal(stateOf(r2, a.id), "IMPLEMENTATION", "only a further explicit owner clear-halt lifts it");
  assert.equal(r2.implementer.calls, 0);
  assert.equal((await r2.engine.runToWait(r2.projectId, a.id)).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(implRuns(r2, a.id).length, 2);
});

test("crash after pause then halt: the pause is retained through recovery and clear-halt", async () => {
  const { r2, a } = await crashed("pause-halt");
  r2.engine.recover();
  r2.engine.clearHalt(SYNTHETIC_OWNER);
  answer(r2.engine, r2.projectId, a.id);
  r2.engine.clearHalt(SYNTHETIC_OWNER);
  assert.equal(stateOf(r2, a.id), "PAUSED", "the earlier pause was never lifted");
  assert.equal(r2.implementer.calls, 0);
  r2.engine.resume(SYNTHETIC_OWNER, r2.projectId, a.id);
  assert.equal(stateOf(r2, a.id), "IMPLEMENTATION");
});

test("approval records are preserved: a bystander's pending request survives crash, recovery and every decision", async () => {
  const { r2, a, b, bystanderBefore } = await crashed("pause");
  r2.engine.recover();
  answer(r2.engine, r2.projectId, a.id);
  assert.equal(JSON.stringify(r2.engine.approvals.openRequest(r2.projectId, b.id)), bystanderBefore);
  assert.equal(stateOf(r2, b.id), "REQUIREMENTS_APPROVAL");
});

test("resume or clear-halt before recover() still cannot repeat the run silently", async () => {
  const paused = await crashed("pause");
  paused.r2.engine.resume(SYNTHETIC_OWNER, paused.r2.projectId, paused.a.id); // owner acts before anyone ran recover()
  await assert.rejects(() => paused.r2.engine.step(paused.r2.projectId, paused.a.id), code("RECOVERY_REQUIRED"));
  assert.equal(paused.r2.implementer.calls, 0);
  assert.equal(paused.r2.engine.recover()[0]!.outcome, "interrupted", "once recovered it takes the ordinary interrupted-step path");
  assert.equal(stateOf(paused.r2, paused.a.id), "INTERRUPTED");

  const halted = await crashed("halt");
  halted.r2.engine.clearHalt(SYNTHETIC_OWNER);
  await assert.rejects(() => halted.r2.engine.step(halted.r2.projectId, halted.a.id), code("RECOVERY_REQUIRED"));
  assert.equal(halted.r2.implementer.calls, 0);
});

test("recovery is idempotent and creates exactly one request per interrupted run", async () => {
  const { r2, a } = await crashed("pause");
  assert.equal(r2.engine.recover().length, 1);
  assert.deepEqual(r2.engine.recover(), []);
  assert.equal(r2.engine.approvals.listRequests(r2.projectId, a.id).filter((q) => q.requestedDecision === "acknowledge_interrupted_run").length, 1);
});

test("an acknowledged interrupted step that had used all its attempts runs once more on the owner's word, and ends nothing", async () => {
  const { r2, a } = await crashed("pause", { maxStepAttempts: 1 });
  r2.engine.recover();
  answer(r2.engine, r2.projectId, a.id);
  r2.engine.resume(SYNTHETIC_OWNER, r2.projectId, a.id);
  const out = await r2.engine.step(r2.projectId, a.id);
  assert.notEqual(out.assignment.state, "FAILED");
  assert.equal(r2.implementer.calls, 1, "resuming is the owner's decision to run it, and it is one run");
});

test("the acknowledgement is bound: wrong decision name, unknown run, or no interrupted run are all refused", async () => {
  const { r2, a } = await crashed("pause");
  assert.throws(() => r2.engine.approvals.createRequest({ projectId: r2.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "acknowledge_interrupted_run", summary: "x", evidence: [{ kind: "log", ref: "run:RUN-none" }] }), code("INVALID_REQUEST_STATE"));
  r2.engine.recover();
  const req = r2.engine.approvals.openRequest(r2.projectId, a.id)!;
  const base = { requestId: req.id, projectId: r2.projectId, assignmentId: a.id, requirementsDigest: req.requirementsSnapshotDigest, candidateId: null, verdict: "approve" };
  assert.throws(() => r2.engine.approvals.submitDecision(SYNTHETIC_OWNER, { ...base, requestedDecision: "retry_step" }), code("DECISION_MISMATCH"));
  assert.equal(r2.engine.get(r2.projectId, a.id)!.interruptedRunId !== null, true);
  assert.equal(count(r2.db, "SELECT count(*) c FROM decision_log WHERE reject_code='DECISION_MISMATCH'"), 1);
  assert.equal(oneRow<{ status: string }>(r2.db, "SELECT status FROM approval_requests WHERE id=?", req.id).status, "pending");
});

test("workflow table: recovery acknowledgement only from PAUSED or HALTED, owner rejection allowed there", () => {
  for (const from of ["PAUSED", "HALTED"] as const) {
    assert.deepEqual(nextState(from, "RECOVERY_ACKNOWLEDGED"), { ok: true, to: from });
    assert.deepEqual(nextState(from, "OWNER_REJECTED"), { ok: true, to: "REJECTED" });
  }
  for (const from of ["ASSIGNED", "IMPLEMENTATION", "BLOCKED", "INTERRUPTED", "ACCEPTED", "FAILED"] as const) {
    assert.equal(nextState(from, "RECOVERY_ACKNOWLEDGED").ok, false, from);
  }
  assert.equal(nextState("IMPLEMENTATION", "OWNER_REJECTED").ok, false);
});

// The broker re-checks the recovery binding itself, so a damaged or inconsistent record cannot be answered into a state change.
// These tests put the database into states the engine would never produce and confirm the broker still refuses.
test("a recovery request that no longer matches the assignment's interrupted run is stale and changes nothing", async () => {
  const { r2, a } = await crashed("pause");
  r2.engine.recover();
  const req = r2.engine.approvals.openRequest(r2.projectId, a.id)!;
  r2.db.prepare("UPDATE assignments SET interrupted_run_id='RUN-other' WHERE project_id=? AND id=?").run(r2.projectId, a.id);
  assert.throws(() => answer(r2.engine, r2.projectId, a.id), code("STALE_REQUEST"));
  assert.equal(r2.engine.get(r2.projectId, a.id)!.interruptedRunId, "RUN-other");
  assert.equal(oneRow<{ status: string }>(r2.db, "SELECT status FROM approval_requests WHERE id=?", req.id).status, "pending");
});

test("a recovery request cannot be answered once the assignment has left PAUSED or HALTED", async () => {
  const { r2, a } = await crashed("pause");
  r2.engine.recover();
  const req = r2.engine.approvals.openRequest(r2.projectId, a.id)!;
  r2.db.prepare("UPDATE assignments SET state='IMPLEMENTATION' WHERE project_id=? AND id=?").run(r2.projectId, a.id);
  assert.throws(() => answer(r2.engine, r2.projectId, a.id), code("STALE_REQUEST"));
  assert.equal(oneRow<{ status: string }>(r2.db, "SELECT status FROM approval_requests WHERE id=?", req.id).status, "pending");
  assert.equal(r2.engine.get(r2.projectId, a.id)!.state, "IMPLEMENTATION");
});

test("an acknowledgement request cannot be created outside a suspension, or citing a different run", async () => {
  const { r2, a } = await crashed("pause");
  r2.engine.recover();
  const flagged = r2.engine.get(r2.projectId, a.id)!.interruptedRunId!;
  r2.engine.approvals.openRequest(r2.projectId, a.id); // exists; resolve it so a new one may be created
  answer(r2.engine, r2.projectId, a.id);
  const make = (ref: string) => () => r2.engine.approvals.createRequest({ projectId: r2.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "acknowledge_interrupted_run", summary: "x", evidence: [{ kind: "log", ref }] });
  assert.throws(make(`run:${flagged}`), code("INVALID_REQUEST_STATE"), "nothing is interrupted any more");
  r2.db.prepare("UPDATE assignments SET interrupted_run_id=? WHERE project_id=? AND id=?").run(flagged, r2.projectId, a.id);
  assert.throws(make("run:RUN-other"), code("INVALID_REQUEST"), "the request must cite the interrupted run");
  r2.db.prepare("UPDATE assignments SET state='IMPLEMENTATION' WHERE project_id=? AND id=?").run(r2.projectId, a.id);
  assert.throws(make(`run:${flagged}`), code("INVALID_REQUEST_STATE"), "not answerable in an agent step");
});

test("owner rejection from PAUSED or HALTED is only possible while an interrupted run awaits a decision", async () => {
  const { r2, a } = await crashed("pause");
  // before recover() nothing is flagged, so there is nothing to decide and a rejection must not be applied at the transition level either
  assert.throws(() => applyTransition(r2.db, () => "2026-12-17T00:00:00.000Z", { projectId: r2.projectId, assignmentId: a.id, event: "OWNER_REJECTED", actor: OWNER_ACTOR }), code("ILLEGAL_TRANSITION"));
  assert.equal(stateOf(r2, a.id), "PAUSED");
  r2.engine.recover();
  answer(r2.engine, r2.projectId, a.id, "reject"); // with the flag set the same event is allowed
  assert.equal(stateOf(r2, a.id), "REJECTED");
});

test("the transition layer itself refuses RESUME and CLEAR_HALT on a flagged assignment, independent of the engine's filtering", async () => {
  for (const [mode, event] of [["pause", "RESUME"], ["halt", "CLEAR_HALT"]] as const) {
    const { r2, a } = await crashed(mode);
    r2.engine.recover();
    assert.throws(() => applyTransition(r2.db, () => "2026-12-17T00:00:00.000Z", { projectId: r2.projectId, assignmentId: a.id, event, actor: OWNER_ACTOR }), code("RECOVERY_DECISION_REQUIRED"), event);
    assert.equal(stateOf(r2, a.id), mode === "pause" ? "PAUSED" : "HALTED");
  }
});
