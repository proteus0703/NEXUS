import { test } from "node:test";
import assert from "node:assert/strict";
import { hasCode as code, rows } from "../testkit/helpers.ts";
import { join } from "node:path";
import { ApprovalBroker, type DecisionResult } from "../src/approvals.ts";
import { getAssignment, patchAssignment } from "../src/assignments.ts";
import { world, newAssignment, fire, addCandidate } from "../testkit/world.ts";
import { SyntheticAuthenticator, SYNTHETIC_OWNER, SYNTHETIC_OWNER_2, SYNTHETIC_AGENT } from "../testkit/synthetic.ts";
import { tempDir } from "../testkit/tmp.ts";
import { openDb } from "../src/db.ts";

const broker = (w: ReturnType<typeof world>) => new ApprovalBroker(w.db, { authenticator: new SyntheticAuthenticator(), now: w.now });

function atRequirements() {
  const w = world(); const b = broker(w);
  const a = fire(w, newAssignment(w), "START", "ARCHITECTURE_COMPLETED");
  const req = b.createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "REQUIREMENTS", requestedDecision: "approve_requirements", summary: "approve reqs", evidence: [] });
  const decision = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ requestId: req.id, projectId: w.projectId, assignmentId: a.id, requirementsDigest: a.snapshotDigest, candidateId: null, requestedDecision: "approve_requirements", verdict: "approve", ...over });
  return { w, b, a, req, decision, state: () => getAssignment(w.db, w.projectId, a.id)!.state };
}

function atAcceptance() {
  const w = world(); const b = broker(w);
  let a = fire(w, newAssignment(w), "START", "ARCHITECTURE_COMPLETED", "REQUIREMENTS_APPROVED", "IMPLEMENTATION_COMPLETED");
  const cand = addCandidate(w, a, 1);
  a = fire(w, a, "REVIEW_PASSED", "ASSESSMENT_PASSED");
  const req = b.createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "ACCEPTANCE", requestedDecision: "accept_candidate", candidate: cand, summary: "accept", evidence: [] });
  const decision = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ requestId: req.id, projectId: w.projectId, assignmentId: a.id, requirementsDigest: a.snapshotDigest, candidateId: cand.id, requestedDecision: "accept_candidate", verdict: "approve", ...over });
  return { w, b, a, req, cand, decision, state: () => getAssignment(w.db, w.projectId, a.id)!.state };
}

const logRows = (w: ReturnType<typeof world>) => rows<{ seq: number; outcome: string; reject_code: string | null; claimed_json: string; principal_json: string; assurance: string }>(w.db, "SELECT * FROM decision_log ORDER BY seq");

/** The one-time confirmation token of a first-step acceptance. */
function tokenOf(r: DecisionResult): string {
  if (r.outcome !== "awaiting_confirmation") throw new Error(`expected awaiting_confirmation, got ${r.outcome}`);
  return r.confirmationToken;
}

test("a request is bound to project, assignment, digest, candidate and exact decision", () => {
  const { req, a, w } = atRequirements();
  assert.equal(req.status, "pending");
  assert.equal(req.projectId, w.projectId);
  assert.equal(req.assignmentId, a.id);
  assert.equal(req.requirementsSnapshotDigest, a.snapshotDigest);
  assert.equal(req.candidateId, null);
  assert.equal(req.requestedDecision, "approve_requirements");
  assert.equal(req.highImpact, false);
  assert.equal(req.payload.schema, "nexus.owner-approval-request/1");
});

test("acceptance requests are high-impact and bound to the current candidate", () => {
  const { req, cand } = atAcceptance();
  assert.equal(req.highImpact, true);
  assert.equal(req.candidateId, cand.id);
  assert.equal(req.candidateDigest, cand.digest);
});

test("an approved requirements decision moves the assignment on and is logged as synthetic", () => {
  const { b, decision, state, req } = atRequirements();
  const r = b.submitDecision(SYNTHETIC_OWNER, decision());
  assert.equal(r.outcome, "applied");
  assert.equal(state(), "IMPLEMENTATION");
  assert.equal(b.getRequest(req.id)!.status, "approved");
  const log = b.decisionLog(req.projectId);
  assert.equal(log.length, 1);
  assert.deepEqual([log[0]!.outcome, log[0]!.assurance, log[0]!.phase], ["accepted", "synthetic", "decision"]);
});

test("a rejecting verdict ends the assignment as REJECTED", () => {
  const { b, decision, state, req } = atRequirements();
  b.submitDecision(SYNTHETIC_OWNER, decision({ verdict: "reject" }));
  assert.equal(state(), "REJECTED");
  assert.equal(b.getRequest(req.id)!.status, "rejected");
});

test("unauthenticated credentials are rejected, logged, and change nothing", () => {
  const { b, decision, state } = atRequirements();
  for (const cred of ["forged", "", null, undefined, 42, { kind: "owner" }]) {
    assert.throws(() => b.submitDecision(cred, decision()), code("UNAUTHENTICATED"));
  }
  assert.equal(state(), "REQUIREMENTS_APPROVAL");
  assert.ok(b.decisionLog("P-1").every((r) => r.outcome === "rejected" && r.rejectCode === "UNAUTHENTICATED"));
});

test("an agent principal can never decide, even with a valid agent credential", () => {
  const { b, decision, state, req } = atRequirements();
  assert.throws(() => b.submitDecision(SYNTHETIC_AGENT, decision()), code("PRINCIPAL_NOT_PERMITTED"));
  assert.equal(state(), "REQUIREMENTS_APPROVAL");
  assert.equal(b.getRequest(req.id)!.status, "pending");
});

test("mismatched project, assignment, digest, candidate, decision or verdict are rejected", () => {
  const { b, decision, state, req } = atRequirements();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ projectId: "P-2" }, "PROJECT_MISMATCH"],
    [{ assignmentId: "A-99" }, "ASSIGNMENT_MISMATCH"],
    [{ requirementsDigest: "sha256:" + "f".repeat(64) }, "DIGEST_MISMATCH"],
    [{ candidateId: "A-1:c1" }, "CANDIDATE_MISMATCH"],
    [{ requestedDecision: "accept_candidate" }, "DECISION_MISMATCH"],
    [{ verdict: "maybe" }, "INVALID_DECISION"],
    [{ requestId: "REQ-unknown" }, "REQUEST_NOT_FOUND"],
    [{ verdict: undefined }, "INVALID_DECISION"],
  ];
  for (const [over, expected] of cases) assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, decision(over)), code(expected), expected);
  assert.equal(state(), "REQUIREMENTS_APPROVAL");
  assert.equal(b.getRequest(req.id)!.status, "pending");
  assert.equal(b.decisionLog("P-1").length, cases.length - 1, "unknown-request attempts are logged without a project");
});

test("a decision replayed after resolution is a duplicate and does nothing", () => {
  const { b, decision, state } = atRequirements();
  b.submitDecision(SYNTHETIC_OWNER, decision());
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, decision()), code("DUPLICATE_DECISION"));
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER_2, decision({ verdict: "reject" })), code("DUPLICATE_DECISION"));
  assert.equal(state(), "IMPLEMENTATION");
});

test("two projects in one database: a decision cannot cross the project boundary", () => {
  const w1 = world({ projectId: "P-1" });
  const w2 = world({ db: w1.db, projectId: "P-2" });
  const b = broker(w1);
  const a1 = fire(w1, newAssignment(w1), "START", "ARCHITECTURE_COMPLETED");
  const a2 = fire(w2, newAssignment(w2), "START", "ARCHITECTURE_COMPLETED");
  const mk = (w: typeof w1, a: typeof a1) => b.createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "REQUIREMENTS", requestedDecision: "approve_requirements", summary: "s", evidence: [] });
  const r1 = mk(w1, a1), r2 = mk(w2, a2);
  const claim = (r: typeof r1, projectId: string, a: typeof a1): Record<string, unknown> => ({ requestId: r.id, projectId, assignmentId: a.id, requirementsDigest: a.snapshotDigest, candidateId: null, requestedDecision: "approve_requirements", verdict: "approve" });
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, claim(r2, "P-1", a2)), code("PROJECT_MISMATCH"));
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, { ...claim(r2, "P-2", a2), assignmentId: "A-2" }), code("ASSIGNMENT_MISMATCH"));
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, { ...claim(r2, "P-2", a2), requirementsDigest: a1.snapshotDigest }), code("DIGEST_MISMATCH"));
  b.submitDecision(SYNTHETIC_OWNER, claim(r1, "P-1", a1));
  assert.equal(getAssignment(w1.db, "P-1", a1.id)!.state, "IMPLEMENTATION");
  assert.equal(getAssignment(w1.db, "P-2", a2.id)!.state, "REQUIREMENTS_APPROVAL", "the other project is untouched");
  assert.equal(b.getRequest(r2.id)!.status, "pending");
});

test("acceptance needs a separate confirmation with a one-time token", () => {
  const { b, decision, state, req } = atAcceptance();
  const first = b.submitDecision(SYNTHETIC_OWNER, decision());
  assert.equal(first.outcome, "awaiting_confirmation");
  assert.match(tokenOf(first), /^[0-9a-f]{32}$/);
  assert.equal(state(), "AWAITING_OWNER_APPROVAL", "first approval alone must not accept");
  assert.equal(b.getRequest(req.id)!.status, "awaiting_confirmation");
  const { verdict: _v, ...confirmBase } = decision();
  assert.throws(() => b.confirmDecision(SYNTHETIC_OWNER, { ...confirmBase, token: "0".repeat(32) }), code("CONFIRMATION_INVALID"));
  assert.equal(state(), "AWAITING_OWNER_APPROVAL");
  const done = b.confirmDecision(SYNTHETIC_OWNER, { ...confirmBase, token: tokenOf(first) });
  assert.equal(done.outcome, "applied");
  assert.equal(state(), "ACCEPTED");
  assert.throws(() => b.confirmDecision(SYNTHETIC_OWNER, { ...confirmBase, token: tokenOf(first) }), code("DUPLICATE_DECISION"));
  assert.deepEqual(b.decisionLog("P-1").filter((r) => r.outcome === "accepted").map((r) => r.phase), ["decision", "confirmation"]);
});

test("confirming without a prior approval, or with a forged credential, is refused", () => {
  const { b, decision } = atAcceptance();
  const { verdict: _v, ...base } = decision();
  assert.throws(() => b.confirmDecision(SYNTHETIC_OWNER, { ...base, token: "a".repeat(32) }), code("CONFIRMATION_NOT_PENDING"));
  const first = b.submitDecision(SYNTHETIC_OWNER, decision());
  assert.throws(() => b.confirmDecision("forged", { ...base, token: tokenOf(first) }), code("UNAUTHENTICATED"));
  assert.throws(() => b.confirmDecision(SYNTHETIC_AGENT, { ...base, token: tokenOf(first) }), code("PRINCIPAL_NOT_PERMITTED"));
});

test("confirmation is bound too: wrong candidate or digest is refused", () => {
  const { b, decision } = atAcceptance();
  const first = b.submitDecision(SYNTHETIC_OWNER, decision());
  const { verdict: _v, ...base } = decision();
  assert.throws(() => b.confirmDecision(SYNTHETIC_OWNER, { ...base, candidateId: "A-1:c0", token: tokenOf(first) }), code("CANDIDATE_MISMATCH"));
  assert.throws(() => b.confirmDecision(SYNTHETIC_OWNER, { ...base, requirementsDigest: "sha256:" + "1".repeat(64), token: tokenOf(first) }), code("DIGEST_MISMATCH"));
});

test("a pending acceptance may still be rejected before confirmation", () => {
  const { b, decision, state } = atAcceptance();
  b.submitDecision(SYNTHETIC_OWNER, decision());
  b.submitDecision(SYNTHETIC_OWNER, decision({ verdict: "reject" }));
  assert.equal(state(), "REJECTED");
});

test("the confirmation token is never stored in clear", () => {
  const { b, decision, w } = atAcceptance();
  const first = b.submitDecision(SYNTHETIC_OWNER, decision());
  const dump = JSON.stringify([
    rows<object>(w.db, "SELECT * FROM approval_requests"), rows<object>(w.db, "SELECT * FROM decision_log"),
  ]);
  assert.equal(dump.includes(tokenOf(first)), false);
});

test("a request whose assignment moved on (new candidate) is stale", () => {
  const { b, decision, w, a } = atAcceptance();
  patchAssignment(w.db, w.now, w.projectId, a.id, { currentCandidateId: "A-1:c2" });
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, decision()), code("STALE_REQUEST"));
});

test("decisions are refused while the assignment is paused or halted, and survive intact", () => {
  const { b, decision, w, a, state, req } = atAcceptance();
  fire(w, a, "PAUSE");
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, decision()), code("ASSIGNMENT_SUSPENDED"));
  fire(w, a, "RESUME", "HALT");
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, decision()), code("ASSIGNMENT_SUSPENDED"));
  fire(w, a, "CLEAR_HALT");
  assert.equal(state(), "AWAITING_OWNER_APPROVAL");
  assert.equal(b.getRequest(req.id)!.status, "pending");
  assert.equal(b.submitDecision(SYNTHETIC_OWNER, decision()).outcome, "awaiting_confirmation");
});

test("request creation guards: right state, one open request, valid kind/decision pairs", () => {
  const w = world(); const b = broker(w);
  const a = newAssignment(w);
  const mk = (over: Partial<Parameters<typeof b.createRequest>[0]>) => b.createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "REQUIREMENTS", requestedDecision: "approve_requirements", summary: "s", evidence: [], ...over });
  assert.throws(() => mk({}), code("INVALID_REQUEST_STATE"));
  fire(w, a, "START", "ARCHITECTURE_COMPLETED");
  assert.throws(() => mk({ requestedDecision: "accept_candidate" }), code("INVALID_REQUEST"));
  assert.throws(() => mk({ kind: "ACCEPTANCE", requestedDecision: "accept_candidate" }), code("INVALID_REQUEST_STATE"));
  mk({});
  assert.throws(() => mk({}), code("OPEN_REQUEST_EXISTS"));
});

test("intervention approvals map to the right resume events", () => {
  const w = world(); const b = broker(w);
  const a = fire(w, newAssignment(w), "START", ["OUTPUT_INVALID", { blockReason: "malformed" }]);
  const req = b.createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "retry_step", summary: "retry?", evidence: [] });
  assert.equal(req.highImpact, false);
  b.submitDecision(SYNTHETIC_OWNER, { requestId: req.id, projectId: w.projectId, assignmentId: a.id, requirementsDigest: a.snapshotDigest, candidateId: null, requestedDecision: "retry_step", verdict: "approve" });
  assert.equal(getAssignment(w.db, w.projectId, a.id)!.state, "ARCHITECTURE_ASSESSMENT");
});

test("an interrupted step is resumed only through an approved intervention", () => {
  const w = world(); const b = broker(w);
  const a = fire(w, newAssignment(w), "START", ["INTERRUPT_DETECTED", { blockReason: "process died" }]);
  const req = b.createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "resume_interrupted_step", summary: "resume?", evidence: [] });
  assert.equal(getAssignment(w.db, w.projectId, a.id)!.state, "INTERRUPTED");
  b.submitDecision(SYNTHETIC_OWNER, { requestId: req.id, projectId: w.projectId, assignmentId: a.id, requirementsDigest: a.snapshotDigest, candidateId: null, requestedDecision: "resume_interrupted_step", verdict: "approve" });
  assert.equal(getAssignment(w.db, w.projectId, a.id)!.state, "ARCHITECTURE_ASSESSMENT");
});

test("the request binding is immutable in the database", () => {
  const { w, req } = atRequirements();
  for (const col of ["snapshot_digest", "candidate_id", "requested_decision", "payload_json", "project_id", "assignment_id"]) {
    assert.throws(() => w.db.prepare(`UPDATE approval_requests SET ${col}='x' WHERE id=?`).run(req.id), /immutable|constraint|FOREIGN/i, col);
  }
  assert.throws(() => w.db.prepare("DELETE FROM approval_requests").run(), /append-only/);
});

test("a resolved request cannot be reopened", () => {
  const { b, decision, w, req } = atRequirements();
  b.submitDecision(SYNTHETIC_OWNER, decision());
  assert.throws(() => w.db.prepare("UPDATE approval_requests SET status='pending' WHERE id=?").run(req.id), /cannot change status/);
});

test("a pending request survives a restart unchanged", () => {
  const t = tempDir();
  try {
    const path = join(t.dir, "n.db");
    const w = world({ path });
    const b = broker(w);
    const a = fire(w, newAssignment(w), "START", "ARCHITECTURE_COMPLETED");
    const req = b.createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "REQUIREMENTS", requestedDecision: "approve_requirements", summary: "s", evidence: [] });
    const before = JSON.stringify(w.db.prepare("SELECT * FROM approval_requests").all());
    w.db.close();
    const db2 = openDb(path);
    const b2 = new ApprovalBroker(db2, { authenticator: new SyntheticAuthenticator(), now: () => "later" });
    assert.equal(JSON.stringify(db2.prepare("SELECT * FROM approval_requests").all()), before);
    assert.equal(b2.getRequest(req.id)!.status, "pending");
    const r = b2.submitDecision(SYNTHETIC_OWNER, { requestId: req.id, projectId: "P-1", assignmentId: a.id, requirementsDigest: a.snapshotDigest, candidateId: null, requestedDecision: "approve_requirements", verdict: "approve" });
    assert.equal(r.outcome, "applied");
    db2.close();
  } finally { t.cleanup(); }
});

test("rejected attempts are durable records even though they throw", () => {
  const { b, decision, w } = atRequirements();
  assert.throws(() => b.submitDecision("forged", decision()));
  assert.throws(() => b.submitDecision(SYNTHETIC_OWNER, decision({ requirementsDigest: "sha256:" + "e".repeat(64) })));
  const rows = logRows(w);
  assert.deepEqual(rows.map((r) => r.reject_code), ["UNAUTHENTICATED", "DIGEST_MISMATCH"]);
  assert.ok(rows.every((r) => r.outcome === "rejected"));
});

// NEXUS-07 §9 (R10): a signed-in owner's password is asked for again before an acceptance is final or the correction
// limit is raised. The server's routes ask; the broker refuses as well, so that no other route can leave it out.
test("a signed-in owner cannot finish an acceptance or raise the correction limit without a fresh confirmation", () => {
  const signedIn = (stepUp: string | null) => ({ authenticate: () => ({ kind: "owner" as const, id: "local-owner", assurance: "authenticated" as const, stepUp }) });
  const { w, decision, state, req } = atAcceptance();
  const plain = new ApprovalBroker(w.db, { authenticator: signedIn(null), now: w.now });
  const token = tokenOf(plain.submitDecision("grant", decision()));
  const { verdict: _verdict, ...binding } = decision();
  for (const stepUp of [null, "halt.clear", "correction.extend"]) {
    assert.throws(() => new ApprovalBroker(w.db, { authenticator: signedIn(stepUp), now: w.now }).confirmDecision("grant", { ...binding, token }), code("STEP_UP_REQUIRED"), String(stepUp));
  }
  assert.equal(state(), "AWAITING_OWNER_APPROVAL");
  assert.equal(plain.getRequest(req.id)!.status, "awaiting_confirmation");
  new ApprovalBroker(w.db, { authenticator: signedIn("approval.confirm"), now: w.now }).confirmDecision("grant", { ...binding, token });
  assert.equal(state(), "ACCEPTED");
});

test("raising the correction limit needs its own confirmation from a signed-in owner", () => {
  const signedIn = (stepUp: string | null) => ({ authenticate: () => ({ kind: "owner" as const, id: "local-owner", assurance: "authenticated" as const, stepUp }) });
  const w = world();
  let a = newAssignment(w, 0);
  a = fire(w, a, "START", "ARCHITECTURE_COMPLETED", "REQUIREMENTS_APPROVED", "IMPLEMENTATION_COMPLETED");
  addCandidate(w, a, 1);
  a = fire(w, a, "REVIEW_FAILED", ["CORRECTION_LIMIT_REACHED", { blockReason: "limit" }]);
  const req = new ApprovalBroker(w.db, { authenticator: signedIn(null), now: w.now }).createRequest({ projectId: w.projectId, assignmentId: a.id, kind: "INTERVENTION", requestedDecision: "extend_correction_limit", summary: "one more", evidence: [] });
  const decision = { requestId: req.id, projectId: w.projectId, assignmentId: a.id, requirementsDigest: a.snapshotDigest, candidateId: null, requestedDecision: "extend_correction_limit", verdict: "approve" };
  for (const stepUp of [null, "approval.confirm"]) {
    assert.throws(() => new ApprovalBroker(w.db, { authenticator: signedIn(stepUp), now: w.now }).submitDecision("grant", decision), code("STEP_UP_REQUIRED"), String(stepUp));
  }
  assert.equal(getAssignment(w.db, w.projectId, a.id)!.maxCorrectionCycles, 0);
  new ApprovalBroker(w.db, { authenticator: signedIn("correction.extend"), now: w.now }).submitDecision("grant", decision);
  assert.equal(getAssignment(w.db, w.projectId, a.id)!.maxCorrectionCycles, 1);
});
