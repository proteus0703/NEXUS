import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG, PROGRAM_TURN_LIMIT } from "../src/registry.ts";
import { hasCode as code, count as countWhere, oneRow } from "../testkit/helpers.ts";
import { rig, answer, drive, type RigOptions } from "../testkit/rig.ts";
import type { AgentRequest, AgentResponse } from "../src/agents.ts";
import type { ImplementationAssignment, ImplementationReport, ReviewFindings } from "../src/documents.ts";
import type { Engine } from "../src/engine.ts";
import { SYNTHETIC_OWNER, SYNTHETIC_AGENT } from "../testkit/synthetic.ts";
import { listTransitions } from "../src/assignments.ts";
import { AGENTS } from "../testkit/world.ts";

const states = (r: ReturnType<typeof rig>, id: string) => listTransitions(r.db, r.projectId, id).map((t) => t.to);
const count = (r: ReturnType<typeof rig>, table: string, where = "1=1") => countWhere(r.db, `SELECT count(*) c FROM ${table} WHERE ${where}`);

test("happy path stops at owner approval; a passing review is not acceptance", async () => {
  const r = rig();
  const a = r.create();
  assert.equal(a.state, "ASSIGNED");
  r.engine.start(r.projectId, a.id);
  let cur = await r.engine.runToWait(r.projectId, a.id);
  assert.equal(cur.state, "REQUIREMENTS_APPROVAL");
  answer(r.engine, r.projectId, a.id);
  cur = await r.engine.runToWait(r.projectId, a.id);
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL");
  assert.deepEqual(states(r, a.id), ["ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL", "IMPLEMENTATION", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "AWAITING_OWNER_APPROVAL"]);
  assert.notEqual(cur.state, "ACCEPTED");
  const again = await r.engine.step(r.projectId, a.id);
  assert.equal(again.ran, false, "nothing runs while awaiting the owner");
  answer(r.engine, r.projectId, a.id);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "ACCEPTED");
});

test("agents are not invoked while a human decision is pending", async () => {
  const r = rig();
  const a = r.create();
  await drive(r, a.id, "REQUIREMENTS_APPROVAL");
  const calls = [r.architect.calls, r.implementer.calls, r.reviewer.calls];
  for (let i = 0; i < 3; i++) assert.equal((await r.engine.step(r.projectId, a.id)).ran, false);
  assert.deepEqual([r.architect.calls, r.implementer.calls, r.reviewer.calls], calls);
});

test("requirements approval is bound: the plan must be approved before implementation runs", async () => {
  const r = rig();
  const a = r.create();
  await drive(r, a.id, "REQUIREMENTS_APPROVAL");
  assert.equal(r.implementer.calls, 0);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "REQUIREMENTS_APPROVAL");
});

test("review failure, correction by the same implementer session, and a fresh reviewer session on re-review", async () => {
  const r = rig({ rev: { verdicts: ["fail", "pass"] } });
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL");
  assert.deepEqual(states(r, a.id).slice(2), ["IMPLEMENTATION", "INDEPENDENT_REVIEW", "CORRECTION", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "AWAITING_OWNER_APPROVAL"]);
  const sessions = r.engine.history(r.projectId, a.id)!.sessions;
  const roles = (x: string) => sessions.filter((s) => s.role === x).length;
  assert.equal(roles("implementer"), 1, "implementer keeps one session across correction");
  assert.equal(roles("reviewer"), 2, "each independent review gets its own reviewer session");
  assert.equal(roles("architect"), 1);
  assert.equal(count(r, "candidates"), 2);
  assert.equal(r.engine.get(r.projectId, a.id)!.currentCandidateId, `${a.id}:c2`);
  assert.equal(count(r, "findings", "severity='blocking'"), 1);
  assert.equal(r.engine.get(r.projectId, a.id)!.correctionCycle, 1);
});

test("the acceptance request names the latest candidate, not the rejected one", async () => {
  const r = rig({ rev: { verdicts: ["fail", "pass"] } });
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  const req = r.engine.approvals.openRequest(r.projectId, a.id)!;
  assert.equal(req.kind, "ACCEPTANCE");
  assert.equal(req.candidateId, `${a.id}:c2`);
  assert.equal(req.highImpact, true);
});

test("correction cycles are bounded: the limit blocks for human intervention", async () => {
  const r = rig({ rev: { verdicts: ["fail", "fail", "fail"] }, config: { maxCorrectionCycles: 2 } });
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.match(cur.blockReason!, /correction limit/);
  assert.equal(cur.correctionCycle, 2);
  assert.equal(r.reviewer.calls, 3);
  assert.equal(r.implementer.calls, 3, "one implementation plus two corrections, no more");
  const req = r.engine.approvals.openRequest(r.projectId, a.id)!;
  assert.deepEqual([req.kind, req.requestedDecision], ["INTERVENTION", "extend_correction_limit"]);
  const stuck = await r.engine.step(r.projectId, a.id);
  assert.equal(stuck.ran, false);
  assert.equal(r.reviewer.calls, 3);
});

test("the owner may extend the limit by exactly one cycle; the engine never does so itself", async () => {
  const r = rig({ rev: { verdicts: ["fail", "fail", "fail", "pass"] }, config: { maxCorrectionCycles: 2 } });
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  answer(r.engine, r.projectId, a.id);
  const cur = await r.engine.runToWait(r.projectId, a.id);
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.maxCorrectionCycles, 3);
});

test("declining intervention rejects the assignment", async () => {
  const r = rig({ rev: { verdicts: ["fail", "fail", "fail"] }, config: { maxCorrectionCycles: 2 } });
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  answer(r.engine, r.projectId, a.id, "reject");
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "REJECTED");
});

test("zero allowed corrections blocks at the first failed review", async () => {
  const r = rig({ rev: { verdicts: ["fail"] }, config: { maxCorrectionCycles: 0 } });
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "BLOCKED");
  assert.equal(r.implementer.calls, 1);
});

test("malformed output does not advance the workflow and records nothing as a candidate", async () => {
  const r = rig({ impl: { override: (req) => (req.step === "IMPLEMENTATION" ? { status: "completed", turns: 1, output: { schema: "nexus.implementation-report/1", summary: "oops" } } : undefined) } });
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.equal(cur.retryState, "IMPLEMENTATION");
  assert.equal(count(r, "candidates"), 0);
  assert.equal(r.reviewer.calls, 0);
  const run = oneRow<{ status: string; output_json: string; error: string }>(r.db, "SELECT status, output_json, error FROM agent_runs WHERE step='IMPLEMENTATION'");
  assert.equal(run.status, "invalid");
  assert.match(run.output_json, /oops/);
  assert.match(run.error, /MISSING/);
  assert.deepEqual(r.engine.approvals.openRequest(r.projectId, a.id)!.requestedDecision, "retry_step");
});

test("non-object and unparsable outputs are malformed too", async () => {
  for (const output of [null, "text", 42, [], undefined]) {
    const r = rig({ arch: { override: () => ({ status: "completed", turns: 1, output }) } });
    const a = r.create();
    r.engine.start(r.projectId, a.id);
    const cur = await r.engine.runToWait(r.projectId, a.id);
    assert.equal(cur.state, "BLOCKED", String(output));
  }
});

test("a retry after malformed output is bounded by maxStepAttempts", async () => {
  const bad = { status: "completed" as const, turns: 1, output: { nope: true } };
  const r = rig({ impl: { override: (req) => (req.step === "IMPLEMENTATION" ? bad : undefined) }, config: { maxStepAttempts: 2 } });
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "BLOCKED");
  answer(r.engine, r.projectId, a.id);
  const cur = await r.engine.runToWait(r.projectId, a.id);
  assert.equal(cur.state, "FAILED");
  assert.equal(r.implementer.calls, 2);
});

test("a retry can succeed after a transient malformed output", async () => {
  const r = rig({ impl: { override: (req, n) => (req.step === "IMPLEMENTATION" && n === 0 ? { status: "completed", turns: 1, output: { nope: 1 } } : undefined) } });
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  answer(r.engine, r.projectId, a.id);
  const cur = await r.engine.runToWait(r.projectId, a.id);
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL");
});

test("an agent that reports itself blocked blocks the workflow with its reason", async () => {
  const r = rig({ impl: { override: (req) => (req.step === "IMPLEMENTATION" ? { status: "blocked", turns: 1, reason: "needs a decision about X" } : undefined) } });
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.equal(cur.blockReason, "needs a decision about X");
  assert.equal(r.db.prepare("SELECT status FROM agent_runs WHERE step='IMPLEMENTATION'").get()!.status, "blocked");
});

test("an agent that reports failure, or throws, fails the assignment", async () => {
  const behaviours: Array<() => AgentResponse> = [
    () => ({ status: "failed", turns: 1, reason: "cannot build" }),
    () => { throw new Error("adapter exploded"); },
  ];
  for (const override of behaviours) {
    const r = rig({ impl: { override: (req) => (req.step === "IMPLEMENTATION" ? override() : undefined) } });
    const a = r.create();
    const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    assert.equal(cur.state, "FAILED");
    assert.equal(oneRow<{ status: string }>(r.db, "SELECT status FROM agent_runs WHERE step='IMPLEMENTATION'").status, "failed");
  }
});

test("task execution is bounded: turns, wall-clock time and total agent runs", async () => {
  const turns = rig({ impl: { override: (req) => (req.step === "IMPLEMENTATION" ? { status: "completed", turns: 999, output: {} } : undefined) }, config: { maxTurnsPerRun: 5 } });
  const t = turns.create();
  assert.equal((await drive(turns, t.id, "AWAITING_OWNER_APPROVAL")).state, "FAILED");

  const slow = rig({ impl: { delayMs: 200 }, config: { runTimeoutMs: 30 } });
  const s = slow.create();
  assert.equal((await drive(slow, s.id, "AWAITING_OWNER_APPROVAL")).state, "BLOCKED"); // and waits for the owner
  assert.equal(slow.engine.approvals.openRequest(slow.projectId, s.id)!.requestedDecision, "retry_step");
  assert.match(oneRow<{ error: string }>(slow.db, "SELECT error FROM agent_runs WHERE step='IMPLEMENTATION'").error, /timed out/);

  const runs = rig({ rev: { verdicts: ["fail", "fail", "fail", "fail"] }, config: { maxAgentRuns: 4, maxCorrectionCycles: 5 } });
  const x = runs.create();
  assert.equal((await drive(runs, x.id, "AWAITING_OWNER_APPROVAL")).state, "FAILED");
  assert.equal(runs.architect.calls + runs.implementer.calls + runs.reviewer.calls, 4);
});

test("an agent supplying its own acceptance is rejected, flagged, and does not advance", async () => {
  for (const [key, who] of [["accepted", "impl"], ["approved", "rev"], ["decision", "arch"]] as const) {
    const bad = (req: AgentRequest): AgentResponse | undefined => {
      if (who === "impl" && req.step === "IMPLEMENTATION") return { status: "completed" as const, turns: 1, output: { ...goodReport(req), accepted: true } };
      return undefined;
    };
    const r = rig({
      impl: { override: bad },
      rev: { override: (req) => (who === "rev" && req.step === "INDEPENDENT_REVIEW" ? { status: "completed", turns: 1, output: { ...reviewPass(req), approved: true } } : undefined) },
      arch: { override: (req) => (who === "arch" && req.step === "ARCHITECTURE_ASSESSMENT" ? { status: "completed", turns: 1, output: { ...planFrom(req), decision: "approve" } } : undefined) },
    });
    const a = r.create();
    // drive() would approve the retry request of a blocked architect step, so start the architect case by hand.
    let cur: Awaited<ReturnType<Engine["runToWait"]>>;
    if (who === "arch") { r.engine.start(r.projectId, a.id); cur = await r.engine.runToWait(r.projectId, a.id); }
    else cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    assert.equal(cur.state, "BLOCKED", `${who}.${key}`);
    assert.ok(count(r, "security_events", "type='SELF_APPROVAL_ATTEMPT'") >= 1, `${who}.${key}`);
    assert.equal(count(r, "candidates", who === "impl" ? "1=1" : "0=1"), 0);
  }
});

function goodReport(req: AgentRequest): ImplementationReport {
  return { schema: "nexus.implementation-report/1", assignmentId: req.assignmentId, sessionId: req.sessionId, status: "completed", summary: "ok",
    changes: [{ path: "src/x.ts", description: "d" }],
    requirementCoverage: [
      { requirementId: "R-1", status: "implemented", evidence: [{ kind: "file", ref: "src/x.ts" }] },
      { requirementId: "R-2", status: "implemented", evidence: [{ kind: "test", ref: "test/x.test.ts" }] }] };
}
function reviewPass(req: AgentRequest): ReviewFindings {
  // For a request that is not a review (a deliberately misrouted document) the candidate id is simply a plausible one.
  const candidateId = req.step === "INDEPENDENT_REVIEW" ? req.input.candidateId : `${req.assignmentId}:c1`;
  return { schema: "nexus.review-findings/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId, verdict: "pass", findings: [] };
}
function planFrom(req: AgentRequest): ImplementationAssignment {
  if (req.step !== "ARCHITECTURE_ASSESSMENT") throw new Error(`planFrom needs an architecture request, got ${req.step}`);
  const s = req.input.snapshot;
  return { schema: "nexus.implementation-assignment/1", assignmentId: req.assignmentId, projectId: req.projectId, requirementsSnapshot: { id: s.id, version: s.version, digest: s.digest },
    summary: "plan", tasks: s.requirements.map((q) => ({ id: `T-${q.id}`, description: q.text, requirementIds: [q.id] })),
    workspace: { root: req.input.workspaceRoot, allowedPaths: ["src/", "test/"] } };
}

test("an implementer touching files outside the workspace is rejected as a boundary violation", async () => {
  for (const path of ["../P-2/secret.ts", "C:/synthetic/P-2/x.ts", "docs/readme.md"]) {
    const r = rig({ impl: { override: (req) => (req.step === "IMPLEMENTATION" ? { status: "completed", turns: 1, output: { ...goodReport(req), changes: [{ path, description: "d" }] } } : undefined) } });
    const a = r.create();
    const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    assert.equal(cur.state, "BLOCKED", path);
    assert.equal(count(r, "candidates"), 0);
    assert.ok(count(r, "security_events", "type='BOUNDARY_VIOLATION'") >= 1, path);
  }
});

test("a plan that widens the workspace or leaves a requirement uncovered is rejected", async () => {
  const widen = rig({ arch: { override: (req) => ({ status: "completed", turns: 1, output: { ...planFrom(req), workspace: { root: "C:/synthetic", allowedPaths: ["src/"] } } }) } });
  const w = widen.create(); widen.engine.start(widen.projectId, w.id);
  assert.equal((await widen.engine.runToWait(widen.projectId, w.id)).state, "BLOCKED");
  const gap = rig({ arch: { override: (req) => { const p = planFrom(req); p.tasks = p.tasks.slice(0, 1); return { status: "completed", turns: 1, output: p }; } } });
  const g = gap.create(); gap.engine.start(gap.projectId, g.id);
  const cur = await gap.engine.runToWait(gap.projectId, g.id);
  assert.equal(cur.state, "BLOCKED");
  assert.match(cur.blockReason!, /R-2/);
});

test("outputs must be bound to the assignment, the session and the current candidate", async () => {
  const cases: Array<[string, RigOptions]> = [
    ["wrong assignment", { impl: { override: (req) => (req.step === "IMPLEMENTATION" ? { status: "completed", turns: 1, output: { ...goodReport(req), assignmentId: "A-99" } } : undefined) } }],
    ["wrong session", { impl: { override: (req) => (req.step === "IMPLEMENTATION" ? { status: "completed", turns: 1, output: { ...goodReport(req), sessionId: "SESS-other" } } : undefined) } }],
    ["review of another candidate", { rev: { override: (req) => (req.step === "INDEPENDENT_REVIEW" ? { status: "completed", turns: 1, output: { ...reviewPass(req), candidateId: "A-1:c9" } } : undefined) } }],
    ["review from another session", { rev: { override: (req) => (req.step === "INDEPENDENT_REVIEW" ? { status: "completed", turns: 1, output: { ...reviewPass(req), sessionId: "SESS-other" } } : undefined) } }],
    ["review citing an unknown requirement", { rev: { override: (req) => (req.step === "INDEPENDENT_REVIEW" ? { status: "completed", turns: 1, output: { ...reviewPass(req), verdict: "fail", findings: [{ id: "F", severity: "blocking", requirementIds: ["R-404"], description: "d", evidence: [{ kind: "note", ref: "n" }] }] } } : undefined) } }],
    ["implementer returning a review document", { impl: { override: (req) => (req.step === "IMPLEMENTATION" ? { status: "completed", turns: 1, output: reviewPass(req) } : undefined) } }],
  ];
  for (const [name, opts] of cases) {
    const r = rig(opts);
    const a = r.create();
    const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    assert.equal(cur.state, "BLOCKED", name);
  }
});

test("a correction must answer every blocking finding", async () => {
  const r = rig({
    rev: { verdicts: ["fail", "pass"] },
    impl: { override: (req) => (req.step === "CORRECTION" ? { status: "completed", turns: 1, output: { ...goodReport(req), findingResponses: [] } } : undefined) },
  });
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "BLOCKED");
  assert.equal(count(r, "candidates"), 1);
});

test("the same agent cannot play two roles, so an agent cannot review its own work", () => {
  const r = rig();
  assert.throws(() => r.engine.createAssignment(r.projectId, { title: "t", agents: { architect: AGENTS.architect, implementer: AGENTS.implementer, reviewer: AGENTS.implementer } }), code("ROLE_INDEPENDENCE"));
  assert.throws(() => r.engine.createAssignment(r.projectId, { title: "t", agents: { architect: "ghost", implementer: AGENTS.implementer, reviewer: AGENTS.reviewer } }), code("AGENT_NOT_REGISTERED"));
  assert.throws(() => r.engine.createAssignment(r.projectId, { title: "t", agents: { architect: AGENTS.reviewer, implementer: AGENTS.implementer, reviewer: AGENTS.architect } }), code("ROLE_MISMATCH"));
});

test("pause stops execution; resume continues from the same step; both need the owner", async () => {
  const r = rig();
  const a = r.create();
  r.engine.start(r.projectId, a.id);
  assert.throws(() => r.engine.pause("forged", r.projectId, a.id), code("UNAUTHENTICATED"));
  assert.throws(() => r.engine.pause(SYNTHETIC_AGENT, r.projectId, a.id), code("PRINCIPAL_NOT_PERMITTED"));
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "ARCHITECTURE_ASSESSMENT");
  assert.equal(count(r, "security_events", "type='CONTROL_REJECTED'"), 2);
  r.engine.pause(SYNTHETIC_OWNER, r.projectId, a.id);
  const s = await r.engine.step(r.projectId, a.id);
  assert.equal(s.ran, false);
  assert.equal(r.architect.calls, 0);
  assert.throws(() => r.engine.resume("forged", r.projectId, a.id), code("UNAUTHENTICATED"));
  r.engine.resume(SYNTHETIC_OWNER, r.projectId, a.id);
  assert.equal((await r.engine.runToWait(r.projectId, a.id)).state, "REQUIREMENTS_APPROVAL");
  assert.equal(r.architect.calls, 1);
});

test("HALT stops all execution everywhere, persists, and needs the owner to clear", async () => {
  const r = rig();
  const a = r.create();
  r.engine.start(r.projectId, a.id);
  assert.throws(() => r.engine.halt("forged", "x"), code("UNAUTHENTICATED"));
  r.engine.halt(SYNTHETIC_OWNER, "synthetic emergency");
  assert.equal(r.engine.isHalted(), true);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "HALTED");
  await assert.rejects(() => r.engine.step(r.projectId, a.id), code("HALTED"));
  await assert.rejects(() => r.engine.runToWait(r.projectId, a.id), code("HALTED"));
  assert.throws(() => r.create(), code("HALTED"));
  assert.throws(() => r.engine.start(r.projectId, a.id), code("HALTED"));
  assert.equal(r.architect.calls, 0);
  assert.throws(() => r.engine.clearHalt("forged"), code("UNAUTHENTICATED"));
  r.engine.clearHalt(SYNTHETIC_OWNER);
  assert.equal(r.engine.isHalted(), false);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "ARCHITECTURE_ASSESSMENT");
  assert.equal(r.architect.calls, 0, "clearing a halt does not itself run anything");
  assert.equal((await r.engine.runToWait(r.projectId, a.id)).state, "REQUIREMENTS_APPROVAL");
});

test("HALT leaves terminal assignments alone and keeps approvals pending", async () => {
  const r = rig();
  const done = r.create(); const waiting = r.create();
  await drive(r, done.id, "AWAITING_OWNER_APPROVAL");
  answer(r.engine, r.projectId, done.id);
  await drive(r, waiting.id, "REQUIREMENTS_APPROVAL");
  r.engine.halt(SYNTHETIC_OWNER, "x");
  assert.equal(r.engine.get(r.projectId, done.id)!.state, "ACCEPTED");
  assert.equal(r.engine.get(r.projectId, waiting.id)!.state, "HALTED");
  assert.equal(r.engine.approvals.openRequest(r.projectId, waiting.id)!.status, "pending");
  assert.throws(() => answer(r.engine, r.projectId, waiting.id), code("ASSIGNMENT_SUSPENDED"));
  r.engine.clearHalt(SYNTHETIC_OWNER);
  answer(r.engine, r.projectId, waiting.id);
  assert.equal(r.engine.get(r.projectId, waiting.id)!.state, "IMPLEMENTATION");
});

test("a HALT issued while an agent is running discards that run's result", async () => {
  let engineRef: Engine | undefined;
  const r = rig({ impl: { override: (req) => { if (req.step === "IMPLEMENTATION") { if (!engineRef) throw new Error("engine not wired"); engineRef.halt(SYNTHETIC_OWNER, "mid-run"); } return undefined; } } });
  engineRef = r.engine;
  const a = r.create();
  await drive(r, a.id, "REQUIREMENTS_APPROVAL");
  answer(r.engine, r.projectId, a.id);
  const out = await r.engine.step(r.projectId, a.id);
  assert.equal(out.discarded, true);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "HALTED");
  assert.equal(count(r, "candidates"), 0);
  assert.equal(r.db.prepare("SELECT status FROM agent_runs WHERE step='IMPLEMENTATION'").get()!.status, "discarded");
});

test("separate projects keep independent assignments, records and controls", async () => {
  const r1 = rig({ projectId: "P-1" });
  const r2 = rig({ db: r1.db, projectId: "P-2" });
  const a1 = r1.create(); const a2 = r2.create();
  assert.equal(a1.id, "A-1"); assert.equal(a2.id, "A-1");
  await drive(r1, a1.id, "AWAITING_OWNER_APPROVAL");
  await drive(r2, a2.id, "REQUIREMENTS_APPROVAL");
  r1.engine.pause(SYNTHETIC_OWNER, "P-1", a1.id);
  assert.equal(r1.engine.get("P-1", a1.id)!.state, "PAUSED");
  assert.equal(r2.engine.get("P-2", a2.id)!.state, "REQUIREMENTS_APPROVAL");
  const extra = r1.create("second");
  assert.equal(r2.engine.get("P-2", extra.id), null, "an id from one project does not resolve in another");
  await assert.rejects(() => r2.engine.step("P-2", extra.id), code("ASSIGNMENT_NOT_FOUND"));
  assert.notEqual(r1.engine.approvals.openRequest("P-1", a1.id), null);
  assert.equal(r1.engine.approvals.openRequest("P-2", extra.id), null);
  const transitionCount = (p: string) => countWhere(r1.db, "SELECT count(*) c FROM transitions WHERE project_id=?", p);
  assert.ok(transitionCount("P-1") > transitionCount("P-2"));
  assert.deepEqual(r1.engine.history("P-2", a2.id)!.transitions.map((t) => t.to), ["ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL"]);
});

test("every session has a distinct identifier and every run is recorded", async () => {
  const r = rig({ rev: { verdicts: ["fail", "pass"] } });
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  const h = r.engine.history(r.projectId, a.id)!;
  assert.equal(new Set(h.sessions.map((s) => s.id)).size, h.sessions.length);
  assert.equal(h.runs.length, 6, "plan, implement, review, correct, re-review, assess");
  assert.ok(h.runs.every((x) => x.status === "completed" && x.startedAt && x.endedAt));
  assert.ok(h.sessions.every((s) => s.adapter === "simulated"));
  assert.ok(h.requests.length === 2 && h.findings.length === 1 && h.candidates.length === 2);
});

test("history reports the full engineering record for an assignment", async () => {
  const r = rig();
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  answer(r.engine, r.projectId, a.id);
  const h = r.engine.history(r.projectId, a.id)!;
  assert.equal(h.assignment.state, "ACCEPTED");
  assert.ok(h.transitions.length >= 7);
  assert.equal(h.decisions.filter((d) => d.outcome === "accepted").length, 3, "requirements decision, acceptance decision and confirmation");
  assert.ok(h.decisions.every((d) => d.assurance === "synthetic"));
});

// Found preparing Q7: a provider's own program is started with a limit of PROGRAM_TURN_LIMIT turns. A new project must accept a run of that
// length; with a lower bound the engine refused work the program had been allowed to finish, and ended the assignment.
test("a new project accepts a run of as many turns as a provider's program is started with, and refuses one turn more", async () => {
  assert.equal(DEFAULT_CONFIG.maxTurnsPerRun, PROGRAM_TURN_LIMIT);
  assert.match(readFileSync(new URL("../src/runner/service.ts", import.meta.url), "utf8"), /maxTurns: PROGRAM_TURN_LIMIT,/, "the launch and the bound are the same number");
  for (const [turns, expected] of [[PROGRAM_TURN_LIMIT, "AWAITING_OWNER_APPROVAL"], [PROGRAM_TURN_LIMIT + 1, "FAILED"]] as const) {
    const r = rig();
    assert.equal(r.engine.registry.getProject(r.projectId)!.config.maxTurnsPerRun, PROGRAM_TURN_LIMIT);
    const run = r.implementer.run.bind(r.implementer);
    r.implementer.run = async (...args) => ({ ...(await run(...args)), turns });
    assert.equal((await drive(r, r.create().id, "AWAITING_OWNER_APPROVAL")).state, expected, `${turns} turns`);
  }
});
