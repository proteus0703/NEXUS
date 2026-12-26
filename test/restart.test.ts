import { test } from "node:test";
import assert from "node:assert/strict";
import { hasCode as code, codeOf, count } from "../testkit/helpers.ts";
import { spawnSync } from "node:child_process";
import { rig, answer, drive } from "../testkit/rig.ts";
import { tempDir } from "../testkit/tmp.ts";
import { SYNTHETIC_AGENT } from "../testkit/synthetic.ts";
import { join } from "node:path";

const dbPath = () => join(tempDir("restart").dir, "nexus.db");

test("scenario 5: restart while awaiting approval keeps the original pending request, unchanged", async () => {
  const path = dbPath();
  const first = rig({ path });
  const a = first.create();
  await drive(first, a.id, "AWAITING_OWNER_APPROVAL");
  const before = first.engine.approvals.openRequest(first.projectId, a.id)!;
  const historyBefore = first.engine.history(first.projectId, a.id)!;
  first.db.close();

  const second = rig({ path });
  assert.deepEqual(second.engine.recover(), [], "nothing was running, so recovery changes nothing");
  const after = second.engine.approvals.openRequest(second.projectId, a.id)!;
  assert.deepEqual(after, before);
  const h = second.engine.history(second.projectId, a.id)!;
  assert.deepEqual(h.transitions, historyBefore.transitions, "history survives restart without new entries");
  assert.equal(h.assignment.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(second.architect.calls + second.implementer.calls + second.reviewer.calls, 0, "no agent action is repeated after restart");
  assert.equal((await second.engine.step(second.projectId, a.id)).ran, false);
  assert.equal(second.engine.approvals.decisionLog(second.projectId, a.id).filter((d) => d.outcome === "accepted").length, 1, "only the earlier requirements decision exists; nothing is auto-approved");
  answer(second.engine, second.projectId, a.id);
  assert.equal(second.engine.get(second.projectId, a.id)!.state, "ACCEPTED");
});

test("restart preserves halt, pause and the full engineering record", async () => {
  const path = dbPath();
  const r1 = rig({ path });
  const a = r1.create(); const b = r1.create();
  await drive(r1, a.id, "REQUIREMENTS_APPROVAL");
  r1.engine.start(r1.projectId, b.id);
  r1.engine.pause(SYNTHETIC_OWNER_FOR(), r1.projectId, b.id);
  r1.engine.halt(SYNTHETIC_OWNER_FOR(), "before restart");
  r1.db.close();
  const r2 = rig({ path });
  assert.equal(r2.engine.isHalted(), true);
  assert.equal(r2.engine.get("P-1", a.id)!.state, "HALTED");
  await assert.rejects(() => r2.engine.step("P-1", a.id), code("HALTED"));
  assert.ok(r2.engine.history("P-1", a.id)!.runs.length >= 1);
});
import { SYNTHETIC_OWNER } from "../testkit/synthetic.ts";
function SYNTHETIC_OWNER_FOR() { return SYNTHETIC_OWNER; }

test("crash mid-run: restart detects the interrupted run, does not relaunch it, and asks the owner", async () => {
  const path = dbPath();
  const r1 = rig({ path });
  const a = r1.create();
  await drive(r1, a.id, "REQUIREMENTS_APPROVAL");
  answer(r1.engine, r1.projectId, a.id);
  assert.equal(r1.engine.get(r1.projectId, a.id)!.state, "IMPLEMENTATION");
  r1.db.close();

  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "test/fixtures/crash-child.ts", path, "P-1", a.id], { encoding: "utf8" });
  assert.equal(child.status, 3, `child should crash with exit code 3, got ${child.status}\n${child.stderr}`);

  const r2 = rig({ path });
  const before = r2.engine.get("P-1", a.id)!;
  assert.equal(before.state, "IMPLEMENTATION", "the crash left the assignment mid-step");
  await assert.rejects(() => r2.engine.step("P-1", a.id), code("RECOVERY_REQUIRED"));
  assert.equal(r2.implementer.calls, 0, "nothing is silently repeated");

  const rec = r2.engine.recover();
  assert.equal(rec.length, 1);
  assert.equal(rec[0]!.outcome, "interrupted");
  assert.equal(r2.engine.get("P-1", a.id)!.state, "INTERRUPTED");
  assert.equal(r2.implementer.calls, 0, "recovery does not relaunch the agent");
  assert.deepEqual(r2.engine.recover(), [], "recovery is idempotent");
  const run = r2.engine.history("P-1", a.id)!.runs.find((x) => x.step === "IMPLEMENTATION")!;
  assert.equal(run.status, "interrupted");
  const req = r2.engine.approvals.openRequest("P-1", a.id)!;
  assert.deepEqual([req.kind, req.requestedDecision], ["INTERVENTION", "resume_interrupted_step"]);
  assert.equal((await r2.engine.step("P-1", a.id)).ran, false, "an interrupted assignment does not run until the owner decides");
  assert.equal(r2.implementer.calls, 0);

  assert.throws(() => answer(r2.engine, "P-1", a.id, "approve", SYNTHETIC_AGENT), code("PRINCIPAL_NOT_PERMITTED"));
  answer(r2.engine, "P-1", a.id);
  assert.equal(r2.engine.get("P-1", a.id)!.state, "IMPLEMENTATION");
  const done = await r2.engine.runToWait("P-1", a.id);
  assert.equal(done.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(r2.engine.history("P-1", a.id)!.runs.filter((x) => x.step === "IMPLEMENTATION").length, 2, "interrupted attempt and the explicitly approved retry are both on record");
});

test("an interrupted step that has exhausted its attempts waits for the owner instead of failing", async () => {
  const path = dbPath();
  const r1 = rig({ path, config: { maxStepAttempts: 1 } });
  const a = r1.create();
  await drive(r1, a.id, "REQUIREMENTS_APPROVAL");
  answer(r1.engine, r1.projectId, a.id);
  r1.db.close();
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "test/fixtures/crash-child.ts", path, "P-1", a.id], { encoding: "utf8" });
  assert.equal(child.status, 3);
  const r2 = rig({ path });
  assert.equal(r2.engine.recover()[0]!.outcome, "interrupted");
  assert.equal(r2.engine.get("P-1", a.id)!.state, "INTERRUPTED", "nothing runs until the owner answers");
  assert.equal(r2.implementer.calls, 0);
});

test("scenario 6: decisions bound to an outdated candidate, request or requirements digest are rejected", async () => {
  const r = rig({ rev: { verdicts: ["fail", "pass"] } });
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  const req = r.engine.approvals.openRequest(r.projectId, a.id)!;
  assert.equal(req.candidateId, `${a.id}:c2`);
  const base = { requestId: req.id, projectId: r.projectId, assignmentId: a.id, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision, verdict: "approve" as const };
  const owner = (await import("../testkit/synthetic.ts")).SYNTHETIC_OWNER;
  const stale = r.engine.get(r.projectId, a.id)!;

  // outdated candidate (the first, rejected one)
  assert.throws(() => r.engine.approvals.submitDecision(owner, { ...base, candidateId: `${a.id}:c1` }), code("CANDIDATE_MISMATCH"));
  // outdated requirements digest: a newer snapshot is frozen later, the owner answers with the old digest of another version
  const v2 = r.engine.freezeRequirements(r.projectId, [{ id: "R-1", text: "changed" }, { id: "R-2", text: "also" }]);
  assert.throws(() => r.engine.approvals.submitDecision(owner, { ...base, requirementsDigest: v2.digest }), code("DIGEST_MISMATCH"));
  assert.throws(() => r.engine.approvals.submitDecision(owner, { ...base, requirementsDigest: "sha256:" + "0".repeat(64) }), code("DIGEST_MISMATCH"));
  // wrong decision, wrong request id
  assert.throws(() => r.engine.approvals.submitDecision(owner, { ...base, requestedDecision: "approve_requirements" }), code("DECISION_MISMATCH"));
  assert.throws(() => r.engine.approvals.submitDecision(owner, { ...base, requestId: "REQ-unknown" }), code("REQUEST_NOT_FOUND"));
  // the earlier, already-decided requirements request cannot be replayed
  const first = r.engine.approvals.listRequests(r.projectId, a.id).find((x) => x.kind === "REQUIREMENTS")!;
  assert.throws(() => r.engine.approvals.submitDecision(owner, { ...base, requestId: first.id, requirementsDigest: first.requirementsSnapshotDigest, candidateId: null, requestedDecision: "approve_requirements" }), (e: unknown) => ["DUPLICATE_DECISION", "STALE_REQUEST"].includes(codeOf(e) ?? ""));

  assert.deepEqual(r.engine.get(r.projectId, a.id), stale, "no rejected decision changed the assignment");
  assert.equal(r.engine.approvals.openRequest(r.projectId, a.id)!.status, "pending");
  const rejected = r.engine.history(r.projectId, a.id)!.decisions.filter((d) => d.outcome === "rejected");
  assert.ok(rejected.length >= 5, "every rejected attempt that names a request is on the assignment record");
  assert.equal(count(r.db, "SELECT count(*) c FROM decision_log WHERE reject_code=?", "REQUEST_NOT_FOUND"), 1, "an unattributable attempt is still durably logged");
  answer(r.engine, r.projectId, a.id);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "ACCEPTED");
});

test("scenario 9: an agent credential cannot accept, even on its own assignment", async () => {
  const r = rig();
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.throws(() => answer(r.engine, r.projectId, a.id, "approve", SYNTHETIC_AGENT), code("PRINCIPAL_NOT_PERMITTED"));
  assert.throws(() => answer(r.engine, r.projectId, a.id, "approve", "not-a-credential"), code("UNAUTHENTICATED"));
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "AWAITING_OWNER_APPROVAL");
});
