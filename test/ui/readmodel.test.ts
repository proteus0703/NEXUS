// The read model behind the four panels, seen through real HTTP against the seeded disposable demonstration.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { cleanupScratch, startHarness, type Harness, type Reply } from "./harness.ts";
import type { ApiOk, AssignmentModel, Overview } from "../../src/ui/model.ts";
import { deriveControls } from "../../src/ui/controls.ts";
import { STATES, isAgentStep } from "../../src/workflow.ts";
import type { Assignment } from "../../src/assignments.ts";

let h: Harness;
before(async () => { h = await startHarness(); });
after(async () => { await h.close(); await cleanupScratch(); });

const ok = <T>(r: Reply): T => {
  assert.equal(r.status, 200, r.text);
  return (r.json as ApiOk<T>).result;
};
const overview = async () => ok<Overview>(await h.get("/api/overview"));
const model = async (project: string, id: string) => ok<AssignmentModel>(await h.get(`/api/assignment?project=${project}&id=${id}`));

test("overview: mode labelling, gate, agents, projects, pending approvals", async () => {
  const o = await overview();
  assert.match(o.product, /NEXUS workspace \(NEXUS-04A\)/);
  assert.equal(o.mode.simulatedAgentsOnly, true);
  assert.equal(o.mode.syntheticOwner, true);
  assert.equal(o.mode.label, "SYNTHETIC OWNER - demonstration only, not authentication");
  assert.match(o.mode.notice, /SIMULATED/);
  assert.deepEqual(o.gate, { ok: true, reasons: [] });
  assert.equal(o.halted, null);
  // NEXUS-04A: a registered adapter is no longer tied to a provider or model; a project's team says which is configured.
  assert.deepEqual(o.agents.map((a) => a.label).sort(), ["Architect / simulated", "Implementer / simulated", "Reviewer / simulated"]);
  assert.deepEqual(o.projects.map((p) => p.id), ["DEMO-1", "DEMO-2"]);
  assert.deepEqual(o.projects[0]!.assignments.map((a) => [a.id, a.state]), [["A-1", "REQUIREMENTS_APPROVAL"], ["A-2", "AWAITING_OWNER_APPROVAL"], ["A-3", "ASSIGNED"], ["A-4", "BLOCKED"]]);
  assert.deepEqual(o.projects[1]!.assignments.map((a) => [a.id, a.state]), [["A-1", "ASSIGNED"]], "assignment ids repeat across projects");
  const pending = o.pending.map((p) => [p.projectId, p.assignmentId, p.requestedDecision, p.highImpact]);
  assert.deepEqual(pending, [["DEMO-1", "A-1", "approve_requirements", false], ["DEMO-1", "A-2", "accept_candidate", true], ["DEMO-1", "A-4", "retry_step", false]]);
});

test("architect panel: instructions, requirement snapshot, architect sessions and runs", async () => {
  const m = await model("DEMO-1", "A-2");
  const p = m.panels.architect;
  assert.equal(p.agent?.label, "ChatGPT Codex / simulated");
  assert.equal(p.agent?.agentId, "arch-sim");
  assert.equal(p.requirements.id, "DEMO-1:S1");
  assert.equal(p.requirements.version, 1);
  assert.match(p.requirements.digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(p.requirements.requirements.map((r) => r.id), ["R-1", "R-2", "R-3"]);
  assert.match(p.requirements.requirements[0]!.text, /greeting/);
  assert.ok(p.instructions, "an approved plan exists");
  assert.equal(p.instructions.tasks.length, 3);
  assert.deepEqual(p.instructions.tasks[0]!.requirementIds, ["R-1"]);
  assert.deepEqual(p.runs.map((r) => r.step), ["ARCHITECTURE_ASSESSMENT", "VERIFICATION_BRIEFING", "ARCHITECT_ASSESSMENT", "VERIFICATION_BRIEFING", "ARCHITECT_ASSESSMENT"]);
  assert.ok(p.runs.every((r) => r.role === "architect" && r.status === "completed"));
  assert.ok(p.sessions.every((s) => s.role === "architect" && s.adapter === "simulated"));
  assert.ok(p.runs[0]!.output && typeof p.runs[0]!.output === "object", "session output is available");
});

test("implementer panel: runs, corrections and candidates with their reported changes", async () => {
  const p = (await model("DEMO-1", "A-2")).panels.implementer;
  assert.equal(p.agent?.label, "Claude Sonnet / simulated");
  assert.deepEqual(p.runs.map((r) => r.step), ["IMPLEMENTATION", "CORRECTION"]);
  assert.deepEqual(p.runs.map((r) => r.cycle), [0, 1]);
  assert.equal(p.candidates.length, 2);
  assert.deepEqual(p.candidates.map((c) => c.current), [false, true]);
  assert.ok(p.candidates[1]!.changes.length > 0 && p.candidates[1]!.changes[0]!.path.length > 0);
  assert.match(p.candidates[1]!.summary ?? "", /correction/i);
  assert.match(p.candidates[0]!.digest, /^sha256:[0-9a-f]{64}$/);
});

test("reviewer panel: findings, verdicts, verification history and candidates", async () => {
  const p = (await model("DEMO-1", "A-2")).panels.reviewer;
  assert.equal(p.agent?.label, "Claude Opus / simulated"); // was "Claude Fable" until NEXUS-08 (D9: the default is not chargeable)
  assert.deepEqual(p.runs.map((r) => r.step), ["INDEPENDENT_REVIEW", "INDEPENDENT_REVIEW"]);
  assert.deepEqual(p.verdicts.map((v) => v.verdict), ["fail", "pass"]);
  assert.equal(p.verdicts[0]!.findingCount, 1);
  assert.equal(p.findings.length, 1);
  assert.equal(p.findings[0]!.severity, "blocking");
  assert.deepEqual(p.findings[0]!.requirementIds, ["R-1"]);
  assert.deepEqual(p.verification.map((v) => v.overall), ["fail", "pass"]);
  assert.deepEqual(p.verification[1]!.results.map((r) => r.result), ["met", "met", "met"]);
  assert.equal(p.candidates.length, 2);
});

test("control panel: status, transitions, requests, decisions, approval, controls, activity", async () => {
  const c = (await model("DEMO-1", "A-2")).panels.control;
  assert.equal(c.assignment.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(c.assignment.correctionCycle, 1);
  assert.equal(c.assignment.running, false);
  assert.equal(c.assignment.unrecoveredRun, false);
  assert.equal(c.halted, null);
  assert.deepEqual(c.snapshot, { id: "DEMO-1:S1", version: 1, digest: c.snapshot.digest, frozenAt: c.snapshot.frozenAt, requirementCount: 3 });
  assert.deepEqual(c.transitions.map((t) => t.to), ["ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "AWAITING_OWNER_APPROVAL"]);
  assert.ok(c.transitions.every((t, i) => i === 0 || t.seq > c.transitions[i - 1]!.seq));
  assert.deepEqual(c.requests.map((r) => [r.requestedDecision, r.status]), [["approve_requirements", "approved"], ["accept_candidate", "pending"]]);
  assert.ok(c.decisions.length >= 1 && c.decisions.every((d) => d.assurance === "synthetic" && d.principalId === "ui-synthetic-owner"));
  const a = c.approval!;
  assert.equal(a.kind, "ACCEPTANCE");
  assert.equal(a.highImpact, true);
  assert.equal(a.stage, "decision");
  assert.equal(a.requestedDecision, "accept_candidate");
  assert.equal(a.binding.projectId, "DEMO-1");
  assert.equal(a.binding.assignmentId, "A-2");
  assert.equal(a.binding.requestId, a.requestId);
  assert.equal(a.binding.requirementsDigest, c.snapshot.digest);
  assert.equal(a.binding.candidateId, c.assignment.currentCandidateId);
  assert.ok(a.candidateDigest);
  assert.ok(a.evidence.length > 0 && a.summary.length > 0);
  assert.deepEqual(c.securityEvents, []);
  assert.deepEqual([c.controls.approve, c.controls.reject, c.controls.confirm, c.controls.pause, c.controls.resume, c.controls.start, c.controls.step, c.controls.run, c.controls.halt, c.controls.clearHalt, c.controls.recover],
    [true, true, false, true, false, false, false, false, true, false, false]);
  assert.ok(c.activity.length > c.transitions.length, "activity merges transitions, requests, runs and decisions");
  assert.ok(c.activity.every((x, i) => i === 0 || c.activity[i - 1]!.at <= x.at), "activity is chronological");
  assert.deepEqual(new Set(c.activity.map((x) => x.source)), new Set(["transition", "request", "run", "decision"]));
});

test("blocked assignment: invalid run output is on the record with the retry request pending", async () => {
  const m = await model("DEMO-1", "A-4");
  assert.equal(m.panels.control.assignment.state, "BLOCKED");
  assert.match(m.panels.control.assignment.blockReason ?? "", /invalid IMPLEMENTATION output/);
  assert.equal(m.panels.control.assignment.retryState, "IMPLEMENTATION");
  assert.equal(m.panels.control.approval?.requestedDecision, "retry_step");
  const run = m.panels.implementer.runs.find((r) => r.status === "invalid")!;
  assert.ok(run && run.error);
  assert.deepEqual(m.panels.implementer.candidates, [], "invalid output created no candidate");
});

test("a fresh assignment offers Start and nothing else", async () => {
  const c = (await model("DEMO-1", "A-3")).panels.control;
  assert.equal(c.assignment.state, "ASSIGNED");
  assert.equal(c.approval, null);
  assert.deepEqual([c.controls.start, c.controls.pause, c.controls.step, c.controls.run, c.controls.approve, c.controls.reject], [true, true, false, false, false, false]);
  assert.equal((await model("DEMO-1", "A-3")).panels.architect.instructions, null);
});

test("unknown assignment or project is a structured 404; malformed queries are 400", async () => {
  for (const p of ["/api/assignment?project=DEMO-1&id=A-99", "/api/assignment?project=NOPE&id=A-1"]) {
    const r = await h.get(p);
    assert.equal(r.status, 404, p);
    assert.equal((r.json as { error: { code: string } }).error.code, "ASSIGNMENT_NOT_FOUND");
  }
  assert.equal((await h.get("/api/assignment")).status, 400);
  assert.equal((await h.get("/api/assignment?project=DEMO-1")).status, 400);
});

test("no read response carries the credential, the UI token or confirmation material", async () => {
  const texts = [(await h.get("/api/overview")).text];
  for (const [p, id] of [["DEMO-1", "A-1"], ["DEMO-1", "A-2"], ["DEMO-1", "A-3"], ["DEMO-1", "A-4"], ["DEMO-2", "A-1"]]) texts.push((await h.get(`/api/assignment?project=${p}&id=${id}`)).text);
  for (const t of texts) {
    assert.ok(!t.includes(h.env.credential));
    assert.ok(!t.includes(h.token));
    assert.doesNotMatch(t, /confirmation_hash|confirmationToken|"token"|"credential"/);
  }
});

test("a very large agent output is clipped in the read model, never delivered whole", async () => {
  const big = await startHarness();
  const huge = "x".repeat(50_000);
  big.env.db.prepare("UPDATE agent_runs SET output_json=? WHERE project_id='DEMO-1' AND assignment_id='A-2' AND step='ARCHITECTURE_ASSESSMENT'").run(JSON.stringify({ blob: huge }));
  const m = ok<AssignmentModel>(await big.get("/api/assignment?project=DEMO-1&id=A-2"));
  const run = m.panels.architect.runs[0]!;
  assert.equal(run.outputClipped, true);
  assert.ok(JSON.stringify(run.output).length < 6000);
  await big.close();
});

// ---- controls are derived from the engine's transition table, not re-implemented ------------------------------------------------------

const assignmentIn = (state: Assignment["state"], extra: Partial<Assignment> = {}): Assignment => ({
  id: "A-1", projectId: "P", title: "t", snapshotId: "s", snapshotDigest: "d", state, suspendedFrom: null, pausedBeforeHalt: false, interruptedRunId: null, retryState: null, blockReason: null,
  correctionCycle: 0, maxCorrectionCycles: 2, runCount: 0, agents: { architect: "a", implementer: "i", reviewer: "r" }, plan: null, currentCandidateId: null, createdAt: "", updatedAt: "", ...extra,
});
const base = { halted: false, openRequest: null, unrecoveredRun: false, running: false, confirmable: false };

test("controls per state match the workflow's published rules (independent table)", () => {
  const pausable = new Set(["ASSIGNED", "ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION", "REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL"]);
  for (const s of STATES) {
    const c = deriveControls({ ...base, assignment: assignmentIn(s) });
    assert.equal(c.start, s === "ASSIGNED", `start in ${s}`);
    assert.equal(c.pause, pausable.has(s), `pause in ${s}`);
    assert.equal(c.step, isAgentStep(s), `step in ${s}`);
    assert.equal(c.resume, false, `resume without suspension in ${s}`);
    assert.equal(c.clearHalt, s === "HALTED", `clear halt in ${s}`);
    assert.equal(c.halt, true);
  }
  const paused = deriveControls({ ...base, assignment: assignmentIn("PAUSED", { suspendedFrom: "IMPLEMENTATION" }) });
  assert.deepEqual([paused.resume, paused.pause, paused.step], [true, false, false]);
  const pausedWithInterrupted = deriveControls({ ...base, assignment: assignmentIn("PAUSED", { suspendedFrom: "IMPLEMENTATION", interruptedRunId: "RUN-x" }) });
  assert.equal(pausedWithInterrupted.resume, false);
  assert.ok(pausedWithInterrupted.notes.some((n) => /interrupted/i.test(n)));
});

test("when halted, only clear-halt is offered", () => {
  for (const s of STATES) {
    const c = deriveControls({ ...base, halted: true, assignment: assignmentIn(s) });
    assert.deepEqual([c.start, c.step, c.run, c.halt, c.clearHalt], [false, false, false, false, true], s);
  }
});

test("a run in flight, or an unrecovered run, withdraws Step and Run", () => {
  assert.equal(deriveControls({ ...base, running: true, assignment: assignmentIn("IMPLEMENTATION") }).step, false);
  const stale = deriveControls({ ...base, unrecoveredRun: true, assignment: assignmentIn("IMPLEMENTATION") });
  assert.deepEqual([stale.step, stale.recover], [false, true]);
  assert.equal(deriveControls({ ...base, unrecoveredRun: true, running: true, assignment: assignmentIn("IMPLEMENTATION") }).recover, false);
});
