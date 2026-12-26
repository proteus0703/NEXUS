import { test } from "node:test";
import assert from "node:assert/strict";
import { codeOf, hostile } from "../testkit/helpers.ts";
import type { Event } from "../src/workflow.ts";
import { createAssignment, getAssignment, applyTransition, patchAssignment, listTransitions, type Actor } from "../src/assignments.ts";
import { world, AGENTS } from "../testkit/world.ts";

const ENGINE: Actor = { kind: "engine", id: "engine" };
const OWNER: Actor = { kind: "owner", id: "owner-1", assurance: "synthetic" };

function setup() {
  const w = world();
  const a = createAssignment(w.db, w.now, { projectId: w.projectId, snapshot: w.snapshot, title: "t", agents: AGENTS, maxCorrectionCycles: 2 });
  const go = (event: Event, actor: Actor = ENGINE, extra: object = {}) => applyTransition(w.db, w.now, { projectId: w.projectId, assignmentId: a.id, event, actor, ...extra });
  return { ...w, a, go };
}

test("a new assignment starts in ASSIGNED bound to its snapshot digest", () => {
  const { a, snapshot } = setup();
  assert.equal(a.state, "ASSIGNED");
  assert.equal(a.snapshotDigest, snapshot.digest);
  assert.equal(a.id, "A-1");
  assert.equal(a.correctionCycle, 0);
});

test("assignment ids are sequential per project", () => {
  const w = world();
  const mk = () => createAssignment(w.db, w.now, { projectId: w.projectId, snapshot: w.snapshot, title: "t", agents: AGENTS, maxCorrectionCycles: 2 }).id;
  assert.deepEqual([mk(), mk(), mk()], ["A-1", "A-2", "A-3"]);
});

test("the three roles must be played by three different agents", () => {
  const w = world();
  for (const agents of [
    { architect: "x", implementer: "x", reviewer: "y" },
    { architect: "x", implementer: "y", reviewer: "y" },
    { architect: "x", implementer: "y", reviewer: "x" },
  ]) {
    assert.throws(() => createAssignment(w.db, w.now, { projectId: w.projectId, snapshot: w.snapshot, title: "t", agents, maxCorrectionCycles: 2 }),
      (e: unknown) => codeOf(e) === "ROLE_INDEPENDENCE");
  }
});

test("a snapshot from another project cannot be used", () => {
  const w = world();
  const other = world({ projectId: "P-2" });
  w.registry.registerProject({ id: "P-9", name: "n", workspaceRoot: "C:/synthetic/p9" });
  assert.throws(() => createAssignment(w.db, w.now, { projectId: "P-9", snapshot: w.snapshot, title: "t", agents: AGENTS, maxCorrectionCycles: 2 }),
    (e: unknown) => codeOf(e) === "SNAPSHOT_NOT_FOUND");
  void other;
});

test("a legal transition updates state and appends an audit row", () => {
  const { go, db, projectId, a } = setup();
  const after = go("START");
  assert.equal(after.state, "ARCHITECTURE_ASSESSMENT");
  const rows = listTransitions(db, projectId, a.id);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.from, rows[0]!.to, rows[0]!.event, rows[0]!.actor], ["ASSIGNED", "ARCHITECTURE_ASSESSMENT", "START", "engine:engine"]);
});

test("an illegal transition throws, changes nothing and records nothing", () => {
  const { go, db, projectId, a } = setup();
  assert.throws(() => go("OWNER_ACCEPTED", OWNER), (e: unknown) => codeOf(e) === "ILLEGAL_TRANSITION");
  assert.throws(() => go("REVIEW_PASSED"), (e: unknown) => codeOf(e) === "ILLEGAL_TRANSITION");
  assert.equal(getAssignment(db, projectId, a.id)!.state, "ASSIGNED");
  assert.equal(listTransitions(db, projectId, a.id).length, 0);
});

test("owner-only events refuse the engine actor; engine events refuse the owner actor", () => {
  const { go } = setup();
  go("START");
  go("ARCHITECTURE_COMPLETED");
  assert.throws(() => go("REQUIREMENTS_APPROVED", ENGINE), (e: unknown) => codeOf(e) === "ACTOR_NOT_PERMITTED");
  assert.throws(() => go("PAUSE", ENGINE), (e: unknown) => codeOf(e) === "ACTOR_NOT_PERMITTED");
  assert.throws(() => go("START", OWNER), (e: unknown) => codeOf(e) === "ACTOR_NOT_PERMITTED");
  assert.throws(() => go("REQUIREMENTS_APPROVED", hostile<Actor>({ kind: "agent", id: "impl-sim" })), (e: unknown) => codeOf(e) === "ACTOR_NOT_PERMITTED");
  assert.equal(go("REQUIREMENTS_APPROVED", OWNER).state, "IMPLEMENTATION");
});

test("pause and resume return to the exact prior state", () => {
  const { go } = setup();
  go("START");
  const p = go("PAUSE", OWNER);
  assert.equal(p.state, "PAUSED");
  assert.equal(p.suspendedFrom, "ARCHITECTURE_ASSESSMENT");
  const r = go("RESUME", OWNER);
  assert.equal(r.state, "ARCHITECTURE_ASSESSMENT");
  assert.equal(r.suspendedFrom, null);
});

test("halting a paused assignment keeps both the pause and the pre-pause state: clear-halt returns to PAUSED", () => {
  const { go } = setup();
  go("START"); go("PAUSE", OWNER);
  const h = go("HALT", OWNER);
  assert.equal(h.state, "HALTED");
  assert.equal(h.suspendedFrom, "ARCHITECTURE_ASSESSMENT");
  assert.throws(() => go("RESUME", OWNER), (e: unknown) => codeOf(e) === "ILLEGAL_TRANSITION");
  const c = go("CLEAR_HALT", OWNER);
  assert.equal(c.state, "PAUSED", "a halt being cleared must not un-pause");
  assert.equal(c.suspendedFrom, "ARCHITECTURE_ASSESSMENT");
  assert.equal(go("RESUME", OWNER).state, "ARCHITECTURE_ASSESSMENT");
});

test("blocked records its retry step and reason; unblock-retry returns to that step", () => {
  const { go } = setup();
  go("START");
  const b = go("OUTPUT_INVALID", ENGINE, { blockReason: "malformed" });
  assert.equal(b.state, "BLOCKED");
  assert.equal(b.retryState, "ARCHITECTURE_ASSESSMENT");
  assert.equal(b.blockReason, "malformed");
  const r = go("UNBLOCK_RETRY", OWNER);
  assert.equal(r.state, "ARCHITECTURE_ASSESSMENT");
  assert.equal(r.retryState, null);
  assert.equal(r.blockReason, null);
});

test("a blocking event requires a reason", () => {
  const { go } = setup();
  go("START");
  assert.throws(() => go("AGENT_BLOCKED", ENGINE), (e: unknown) => codeOf(e) === "INVALID_INPUT");
});

test("halting a blocked assignment preserves its retry step through clear-halt", () => {
  const { go } = setup();
  go("START"); go("AGENT_BLOCKED", ENGINE, { blockReason: "x" });
  const h = go("HALT", OWNER);
  assert.equal(h.suspendedFrom, "BLOCKED");
  assert.equal(h.retryState, "ARCHITECTURE_ASSESSMENT");
  assert.equal(go("CLEAR_HALT", OWNER).state, "BLOCKED");
  assert.equal(go("UNBLOCK_RETRY", OWNER).state, "ARCHITECTURE_ASSESSMENT");
});

function toReview(go: (e: Event, a?: Actor, x?: object) => unknown) {
  go("START"); go("ARCHITECTURE_COMPLETED"); go("REQUIREMENTS_APPROVED", OWNER); go("IMPLEMENTATION_COMPLETED");
}

test("review failure enters correction and counts the cycle; the limit blocks instead", () => {
  const { go } = setup();
  toReview(go);
  go("REVIEW_BRIEFED");
  go("REVIEW_FAILED");
  assert.equal(go("ASSESSMENT_CORRECTION").correctionCycle, 1);
  go("CORRECTION_COMPLETED"); go("REVIEW_BRIEFED"); go("REVIEW_FAILED");
  assert.equal(go("ASSESSMENT_CORRECTION").correctionCycle, 2);
  go("CORRECTION_COMPLETED"); go("REVIEW_BRIEFED"); go("REVIEW_FAILED");
  assert.throws(() => go("ASSESSMENT_CORRECTION"), (e: unknown) => codeOf(e) === "CORRECTION_LIMIT");
  const b = go("CORRECTION_LIMIT_REACHED", ENGINE, { blockReason: "limit" });
  assert.equal(b.state, "BLOCKED");
});

test("the limit event is refused while correction budget remains", () => {
  const { go } = setup();
  toReview(go);
  go("REVIEW_BRIEFED"); go("REVIEW_FAILED");
  assert.throws(() => go("CORRECTION_LIMIT_REACHED", ENGINE, { blockReason: "x" }), (e: unknown) => codeOf(e) === "CORRECTION_LIMIT");
});

test("extending the correction limit grants exactly one more cycle", () => {
  const { go, db, projectId, a } = setup();
  toReview(go);
  for (let i = 0; i < 2; i++) { go("REVIEW_BRIEFED"); go("REVIEW_FAILED"); go("ASSESSMENT_CORRECTION"); go("CORRECTION_COMPLETED"); }
  go("REVIEW_BRIEFED"); go("REVIEW_FAILED");
  go("CORRECTION_LIMIT_REACHED", ENGINE, { blockReason: "limit" });
  const ext = go("EXTEND_CORRECTION_LIMIT", OWNER);
  assert.equal(ext.state, "CORRECTION");
  assert.equal(ext.maxCorrectionCycles, 3);
  assert.equal(ext.correctionCycle, 3);
  assert.equal(getAssignment(db, projectId, a.id)!.maxCorrectionCycles, 3);
});

test("terminal states accept nothing further", () => {
  const { go } = setup();
  go("START"); go("AGENT_FAILED", ENGINE, { reason: "boom" });
  for (const event of ["START", "PAUSE", "HALT", "UNBLOCK_RETRY", "OWNER_REJECTED"] as const) {
    assert.throws(() => go(event, event === "START" ? ENGINE : OWNER), (e: unknown) => codeOf(e) === "ILLEGAL_TRANSITION", event);
  }
});

test("assignments are scoped to their project", () => {
  const { db, a } = setup();
  assert.equal(getAssignment(db, "P-2", a.id), null);
  assert.throws(() => applyTransition(db, () => "t", { projectId: "P-2", assignmentId: a.id, event: "START", actor: ENGINE }), (e: unknown) => codeOf(e) === "ASSIGNMENT_NOT_FOUND");
});

test("patching cannot alter the workflow state", () => {
  const { db, projectId, a } = setup();
  assert.throws(() => patchAssignment(db, () => "t", projectId, a.id, hostile<Parameters<typeof patchAssignment>[4]>({ state: "ACCEPTED" })), (e: unknown) => codeOf(e) === "INVALID_INPUT");
  patchAssignment(db, () => "t", projectId, a.id, { currentCandidateId: "A-1:c1" });
  assert.equal(getAssignment(db, projectId, a.id)!.currentCandidateId, "A-1:c1");
  assert.equal(getAssignment(db, projectId, a.id)!.state, "ASSIGNED");
});

test("the transition log is append-only", () => {
  const { go, db } = setup();
  go("START");
  assert.throws(() => db.prepare("UPDATE transitions SET to_state='ACCEPTED'").run(), /append-only/);
  assert.throws(() => db.prepare("DELETE FROM transitions").run(), /append-only/);
});

test("patchAssignment refuses inherited and unknown field names", () => {
  const { db, now, projectId, a } = setup();
  for (const key of ["state", "toString", "constructor", "__proto__"]) {
    const bad = JSON.parse(`{"${key}": "x"}`) as Parameters<typeof patchAssignment>[4];
    assert.throws(() => patchAssignment(db, now, projectId, a.id, bad), (e: unknown) => (e as { code?: string }).code === "INVALID_INPUT", key);
  }
});
