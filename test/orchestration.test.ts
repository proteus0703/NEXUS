// Live assignment orchestration corrections (NXR-2, NXR-3, NXR-5), from what NEXUS-L01 showed. SYNTHETIC agents and owner; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../src/schemas.ts";
import { providerTask } from "../src/runner/task.ts";
import { documentSchemaForTask } from "../src/adapters/claude-code/envelope.ts";
import { SimulatedArchitect, SimulatedReviewer } from "../src/simulated.ts";
import type { AgentRequest, AgentResponse } from "../src/agents.ts";
import { answer, rig, SYNTHETIC_OWNER, type Rig } from "../testkit/rig.ts";

type Doc = Record<string, unknown>;
/** A stand-in's own answer with its document changed. */
const altered = (agent: { run(q: AgentRequest): Promise<AgentResponse> }, q: AgentRequest, change: (doc: Doc) => void): Promise<AgentResponse> =>
  agent.run(q).then((r) => { const doc = structuredClone(r.output) as Doc; change(doc); return { ...r, output: doc }; });

/** An Architect that finds the first requirement unmet, `times` times, giving these notes. */
function unmetArchitect(times: number, notes: string[], extra: Doc = {}) {
  const real = new SimulatedArchitect("real", { assessments: ["fail"] });
  const passing = new SimulatedArchitect("passing");
  const seen: AgentRequest[] = [];
  let n = 0;
  return {
    seen,
    override: (q: AgentRequest) => {
      if (q.step !== "ARCHITECT_ASSESSMENT") return undefined;
      seen.push(q);
      if (n++ >= times) return passing.run(q);
      return altered(real, q, (d) => { (d.results as Array<{ evidence: unknown }>)[0]!.evidence = notes.map((ref) => ({ kind: "note", ref })); Object.assign(d, extra); });
    },
  };
}

async function toWait(r: Rig): Promise<string> {
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  return id;
}
const stepsOf = (r: Rig, id: string): string[] => r.engine.history(r.projectId, id)!.runs.map((x) => x.step);
const inputOf = (r: Rig, id: string, step: string, nth = 0): Doc =>
  JSON.parse((r.db.prepare("SELECT input_json j FROM agent_runs WHERE assignment_id=? AND step=? ORDER BY rowid").all(id, step) as Array<{ j: string }>)[nth]!.j) as Doc;
type Review = { candidateId: string; verdict: string; findings: Array<{ id: string; description: string; severity: string }> };
type Correction = { findingId: string; raisedOn: string; description: string; response: string; rationale: string };

test("NXR-3: the assessment is given the Reviewer's verdict and findings on this candidate, and how earlier findings were answered", async () => {
  const reviewer = new SimulatedReviewer("real", { verdicts: ["fail", "pass"] });
  let reviews = 0;
  const r = rig({ rev: { override: (q) => (q.step !== "INDEPENDENT_REVIEW" ? undefined : altered(reviewer, q, (d) => {
    if (reviews++ === 1) d.findings = [{ id: "NB-2", severity: "non_blocking", requirementIds: ["R-1"], description: "a second candidate note", evidence: [{ kind: "note", ref: "seen" }] }];
  })) } });
  const id = await toWait(r);
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL");
  const input = inputOf(r, id, "ARCHITECT_ASSESSMENT", 1);
  const review = input.review as Review;
  assert.equal(review.candidateId, `${id}:c2`);
  assert.equal(review.verdict, "pass");
  assert.deepEqual(review.findings.map((f) => f.id), ["NB-2"], "only the findings on the candidate under assessment");
  const corrections = input.corrections as Correction[];
  assert.ok(corrections.length > 0);
  assert.ok(corrections.every((c) => c.raisedOn === `${id}:c1` && c.response === "fixed" && c.description.length > 0 && c.rationale.length > 0));
  // The Architect is told to judge for itself: a passing review does not oblige it.
  const task = providerTask({ step: "ARCHITECT_ASSESSMENT", role: "architect", runId: "R", sessionId: "S", projectId: r.projectId, assignmentId: id, maxTurns: 5, input, context: { requirements: [], allowedPaths: null } } as unknown as AgentRequest);
  assert.match(task, /does not oblige you to pass/);
});

test("NXR-3: a finding of an earlier candidate is not attributed to a later one", async () => {
  const r = rig({ rev: { verdicts: ["fail", "fail", "pass"] } });
  const id = await toWait(r);
  const input = inputOf(r, id, "ARCHITECT_ASSESSMENT", 2);
  assert.equal((input.review as Review).candidateId, `${id}:c3`);
  assert.deepEqual((input.corrections as Correction[]).map((c) => c.raisedOn), (input.corrections as Correction[]).map(() => `${id}:c2`));
});

test("NXR-5: a failed assessment goes to the Implementer with the Architect's full reasons, then review and assessment again", async () => {
  const long = ["A".repeat(500), "B".repeat(500), "C".repeat(500), "D".repeat(500), "E".repeat(500), "the last thing to correct"];
  const arch = unmetArchitect(1, long);
  const r = rig({ arch: { override: arch.override }, config: { maxCorrectionCycles: 2 } });
  const id = await toWait(r);
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL", r.engine.get(r.projectId, id)!.blockReason ?? "");
  assert.deepEqual(stepsOf(r, id).slice(-5), ["ARCHITECT_ASSESSMENT", "CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]);
  assert.equal(r.engine.get(r.projectId, id)!.correctionCycle, 1);
  const findings = inputOf(r, id, "CORRECTION").blockingFindings as Array<{ id: string; description: string }>;
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.id, /^VERIFY-/);
  for (const note of long) assert.ok(findings[0]!.description.includes(note), "nothing the Architect said is cut");
  // The second assessment sees how the Architect's own findings were answered.
  assert.deepEqual((inputOf(r, id, "ARCHITECT_ASSESSMENT", 1).corrections as Correction[]).map((c) => c.findingId), [findings[0]!.id]);
});

test("NXR-5: at the correction limit a failed assessment asks the owner instead of going on", async () => {
  const arch = unmetArchitect(99, ["still not right"]);
  const r = rig({ arch: { override: arch.override }, config: { maxCorrectionCycles: 2 } });
  const id = await toWait(r);
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.state, "BLOCKED");
  assert.equal(a.correctionCycle, a.maxCorrectionCycles);
  assert.equal(r.engine.approvals.openRequest(r.projectId, id)!.requestedDecision, "extend_correction_limit");
});

test("NXR-2: what the Architect says needs the owner goes to the owner, not to the Implementer", async () => {
  const arch = unmetArchitect(1, ["needs a paid service"], { ownerDecision: "Meeting this needs a paid service, which was not approved." });
  const r = rig({ arch: { override: arch.override }, config: { maxCorrectionCycles: 2 } });
  const id = await toWait(r);
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.state, "BLOCKED");
  assert.match(a.blockReason ?? "", /needs a paid service, which was not approved/);
  assert.ok(!stepsOf(r, id).includes("CORRECTION"));
  assert.equal(r.engine.approvals.openRequest(r.projectId, id)!.requestedDecision, "retry_step");
});

test("NXR-5: the owner can send a blocked assessment's findings to the Implementer, once, within the limit", async () => {
  const arch = unmetArchitect(1, ["say what happens to notes"], { ownerDecision: "Decide whether this is in scope." });
  const r = rig({ arch: { override: arch.override }, config: { maxCorrectionCycles: 2 } });
  const id = await toWait(r);
  assert.equal(r.engine.correctable(r.projectId, id), true);
  assert.throws(() => r.engine.correctFromAssessment("not-the-owner", r.projectId, id));
  assert.equal(r.engine.get(r.projectId, id)!.state, "BLOCKED");

  r.engine.correctFromAssessment(SYNTHETIC_OWNER, r.projectId, id);
  assert.equal(r.engine.get(r.projectId, id)!.state, "CORRECTION");
  assert.equal(r.engine.approvals.openRequest(r.projectId, id), null, "the retry it replaces is no longer asked");
  assert.equal(r.engine.correctable(r.projectId, id), false);
  assert.throws(() => r.engine.correctFromAssessment(SYNTHETIC_OWNER, r.projectId, id));
  assert.equal(r.engine.approvals.decisionLog(r.projectId, id).at(-1)!.phase, "assessment findings sent to correction");

  await r.engine.runToWait(r.projectId, id);
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL");
  const findings = inputOf(r, id, "CORRECTION").blockingFindings as Array<{ description: string }>;
  assert.ok(findings[0]!.description.includes("say what happens to notes"));
  assert.ok(findings[0]!.description.includes("Decide whether this is in scope."), "what the owner was asked to decide goes with it");
});

test("NXR-2: the verification result may say what needs the owner, and the schema given to a provider offers it", () => {
  const task = providerTask({ step: "ARCHITECT_ASSESSMENT", role: "architect", runId: "R", sessionId: "S", projectId: "P", assignmentId: "A", maxTurns: 5, input: {}, context: { requirements: [], allowedPaths: null } } as unknown as AgentRequest);
  assert.match(task, /ownerDecision/);
  const offered = documentSchemaForTask(task) as { properties: Record<string, unknown>; required: string[] };
  assert.ok("ownerDecision" in offered.properties);
  assert.ok(!offered.required.includes("ownerDecision"));
  const doc = { schema: "nexus.verification-result/1", assignmentId: "A", sessionId: "S", candidateId: "c", overall: "fail", results: [{ requirementId: "REQ-1", result: "unmet", evidence: [{ kind: "note", ref: "x" }] }] };
  for (const blank of ["", null]) {
    const v = validate("verificationResult", { ...doc, ownerDecision: blank });
    assert.ok(v.ok && !("ownerDecision" in (v.value as object)), "an empty field is absent");
  }
});

test("N5-1: at the correction limit, what the Architect asks of the owner comes with the offer of one more cycle", async () => {
  const arch = unmetArchitect(99, ["still not right"], { ownerDecision: "Decide whether exporting notes is in scope." });
  const r = rig({ arch: { override: (q) => (q.step === "ARCHITECT_ASSESSMENT" && (q.input as { candidateId: string }).candidateId.endsWith(":c1") ? unmetArchitect(1, ["first"]).override(q) : arch.override(q)) }, config: { maxCorrectionCycles: 2 } });
  const id = await toWait(r);
  for (let i = 0; i < 5 && r.engine.approvals.openRequest(r.projectId, id)?.requestedDecision !== "extend_correction_limit"; i++) {
    if (r.engine.correctable(r.projectId, id)) r.engine.correctFromAssessment(SYNTHETIC_OWNER, r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
  }
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.correctionCycle, a.maxCorrectionCycles);
  const open = r.engine.approvals.openRequest(r.projectId, id)!;
  assert.equal(open.requestedDecision, "extend_correction_limit");
  assert.match(open.payload.summary, /needs you: Decide whether exporting notes is in scope\./);
  answer(r.engine, r.projectId, id);
  assert.equal(r.engine.get(r.projectId, id)!.state, "CORRECTION", "the owner can allow it, and the findings are there to correct");
});

/** The first assessment of a candidate changed by `change`; later ones pass. */
function onceArchitect(change: (doc: Doc) => void, times = 1) {
  const real = new SimulatedArchitect("real", { assessments: ["fail"] });
  const passing = new SimulatedArchitect("passing");
  let n = 0;
  return (q: AgentRequest) => (q.step !== "ARCHITECT_ASSESSMENT" ? undefined : n++ >= times ? passing.run(q) : altered(real, q, change));
}
const results = (d: Doc) => d.results as Array<{ requirementId: string; result: string; cause?: string; evidence: Array<{ kind: string; ref: string }> }>;

test("LQ-5: what the Architect could not look at is no defect: nobody is asked to correct it, no cycle is used, and the assessment can be run again", async () => {
  const r = rig({ arch: { override: onceArchitect((d) => {
    for (const x of results(d)) Object.assign(x, { result: "unverified", evidence: [{ kind: "note", ref: "access to the workspace was denied" }] });
    d.accessProblem = "The workspace could not be read.";
  }) } });
  const id = await toWait(r);
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.state, "BLOCKED");
  assert.equal(a.correctionCycle, 0);
  assert.match(a.blockReason ?? "", /could not verify.*The workspace could not be read/);
  assert.ok(!stepsOf(r, id).includes("CORRECTION"));
  assert.equal(r.engine.approvals.openRequest(r.projectId, id)!.requestedDecision, "retry_step");
  assert.equal(r.engine.correctable(r.projectId, id), false, "there is nothing to send to the Implementer");
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL");
});

test("LQ-5: a defect found beside something that could not be checked is corrected, and only the defect is given to the Implementer", async () => {
  const r = rig({ arch: { override: onceArchitect((d) => {
    results(d)[0]!.evidence = [{ kind: "note", ref: "name the Node.js version in the README" }, { kind: "file", ref: "README.md" }];
    Object.assign(results(d)[1]!, { result: "unverified", evidence: [{ kind: "note", ref: "the tests could not be run" }] });
    d.accessProblem = "Tests could not be run.";
  }) } });
  const id = await toWait(r);
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL", r.engine.get(r.projectId, id)!.blockReason ?? "");
  const findings = inputOf(r, id, "CORRECTION").blockingFindings as Array<{ description: string }>;
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.description, /Node\.js version/);
  assert.deepEqual(stepsOf(r, id).slice(-5), ["ARCHITECT_ASSESSMENT", "CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]);
});

test("LQ-5: the schema and the instructions keep what could not be checked apart from what is wrong and from what the owner decides", () => {
  const task = providerTask({ step: "ARCHITECT_ASSESSMENT", role: "architect", runId: "R", sessionId: "S", projectId: "P", assignmentId: "A", maxTurns: 5, input: {}, context: { requirements: [], allowedPaths: null } } as unknown as AgentRequest);
  assert.match(task, /unverified/);
  assert.match(task, /accessProblem/);
  assert.match(task, /never in `ownerDecision`/);
  const offered = JSON.stringify(documentSchemaForTask(task));
  assert.match(offered, /"unverified"/);
  assert.match(offered, /"accessProblem"/);
  const doc = { schema: "nexus.verification-result/1", assignmentId: "A-1", sessionId: "S-1", candidateId: "A-1:c1", overall: "pass", results: [{ requirementId: "R-1", result: "unverified", evidence: [] }] };
  assert.equal(validate("verificationResult", doc).ok, false, "nothing passes unchecked");
});

const unseen = (d: Doc) => { for (const x of results(d)) Object.assign(x, { result: "unverified", evidence: [{ kind: "note", ref: "not read" }] }); d.accessProblem = "The workspace could not be read."; };

test("V-3: an assessment that could not look uses no attempt: it can be run again, with what is left said, and never ends the assignment", async () => {
  const r = rig({ config: { maxAgentRuns: 20 }, arch: { override: onceArchitect(unseen, 3) } });
  const id = await toWait(r);
  for (let i = 0; i < 3; i++) {
    assert.equal(r.engine.get(r.projectId, id)!.state, "BLOCKED", String(i));
    assert.match(r.engine.approvals.openRequest(r.projectId, id)!.payload.summary, /\d+ of the assignment's \d+ runs are left/);
    answer(r.engine, r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
  }
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL");
});

const blocker = (cause: string | undefined, file = true) => (d: Doc) => {
  Object.assign(results(d)[0]!, { result: "unmet", evidence: [{ kind: "note", ref: "Access was denied." }, ...(file ? [{ kind: "file", ref: "README.md" }] : [])] });
  if (cause === undefined) delete results(d)[0]!.cause; else results(d)[0]!.cause = cause;
};

for (const [name, change] of [
  ["an access failure, even one naming a file", blocker("operational")],
  ["a result the Architect cannot classify", blocker("unclear")],
  ["a result with no classification at all", blocker(undefined)],
] as const) {
  test(`classification: ${name} uses no correction cycle and does not pass`, async () => {
    const r = rig({ arch: { override: onceArchitect(change) } });
    const id = await toWait(r);
    const a = r.engine.get(r.projectId, id)!;
    assert.equal(a.state, "BLOCKED", a.blockReason ?? "");
    assert.equal(a.correctionCycle, 0);
    assert.match(a.blockReason ?? "", /no correction cycle was used/);
  });
}

test("classification: a defect is corrected by itself with no file cited, beside an access problem", async () => {
  const r = rig({ arch: { override: onceArchitect((d) => { blocker("implementation", false)(d); d.accessProblem = "Tests could not be run."; }) } });
  const id = await toWait(r);
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.state, "AWAITING_OWNER_APPROVAL", a.blockReason ?? "");
  assert.equal(a.correctionCycle, 1);
});

test("classification: of mixed findings only the defect goes to the Implementer", async () => {
  const r = rig({ arch: { override: onceArchitect((d) => {
    blocker("implementation")(d);
    Object.assign(results(d)[1]!, { result: "unmet", cause: "operational", evidence: [{ kind: "note", ref: "the shell was refused" }] });
  }) } });
  const id = await toWait(r);
  assert.equal(r.engine.get(r.projectId, id)!.correctionCycle, 1);
  const found = r.engine.history(r.projectId, id)!.findings.filter((f) => JSON.stringify(f).includes("The Architect found"));
  assert.equal(found.length, 1, JSON.stringify(found));
});

test("V-7: a decision that is the owner's, with nothing found unmet, is put without an empty finding", async () => {
  const r = rig({ arch: { override: onceArchitect((d) => { unseen(d); delete d.accessProblem; d.ownerDecision = "Decide whether to buy a licence."; }) } });
  const id = await toWait(r);
  const why = r.engine.get(r.projectId, id)!.blockReason ?? "";
  assert.match(why, /buy a licence/);
  assert.doesNotMatch(why, /found \./);
});

test("operational retries stay within the assignment's run limit: at the limit no retry is offered", async () => {
  const r = rig({ arch: { override: onceArchitect(unseen, 99) }, config: { maxAgentRuns: 7 } });
  const id = await toWait(r);
  for (let i = 0; i < 10 && r.engine.approvals.openRequest(r.projectId, id); i++) {
    answer(r.engine, r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
  }
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.runCount, 7);
  assert.equal(a.correctionCycle, 0);
  assert.equal(a.state, "BLOCKED");
  assert.match(a.blockReason ?? "", /used all its 7 runs/);
  assert.equal(r.engine.approvals.openRequest(r.projectId, id), null);
});

// W-1: a cause left empty is a cause left out, not an unreadable assessment.
const EMPTY_CAUSES = [["absent", undefined], ["null", null], ["empty", ""], ["blank", "  "]] as const;
const withCause = (index: number, result: string, cause: unknown) => (d: Doc) => {
  const x = results(d)[index]! as Record<string, unknown>;
  x.result = result;
  if (cause === undefined) delete x.cause; else x.cause = cause;
};

for (const [name, cause] of EMPTY_CAUSES) {
  test(`cause ${name}: a met result is read and passes`, async () => {
    const r = rig({ arch: { override: onceArchitect((d) => { withCause(0, "met", cause)(d); d.overall = "pass"; }) } });
    const id = await toWait(r);
    assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL", r.engine.get(r.projectId, id)!.blockReason ?? "");
  });

  test(`cause ${name}: an unmet result is unclassified, neither corrected by itself nor passed, and the owner may still send it`, async () => {
    const r = rig({ arch: { override: onceArchitect(withCause(0, "unmet", cause)) } });
    const id = await toWait(r);
    const a = r.engine.get(r.projectId, id)!;
    assert.equal(a.state, "BLOCKED", a.blockReason ?? "");
    assert.equal(a.correctionCycle, 0);
    assert.match(a.blockReason ?? "", /no correction cycle was used/);
    assert.equal(r.engine.correctable(r.projectId, id), true);
  });
}

test("a cause that is neither empty nor one of the three is still refused", () => {
  for (const cause of ["defect", "Implementation", "implementation ", 0, false, {}]) {
    const doc = { schema: "nexus.verification-result/1", assignmentId: "A", sessionId: "S", candidateId: "c", overall: "fail", results: [{ requirementId: "REQ-1", result: "unmet", cause, evidence: [{ kind: "note", ref: "x" }] }], delivery: { result: "unmet", cause, evidence: [{ kind: "note", ref: "x" }] } };
    const read = validate("verificationResult", doc);
    assert.equal(read.ok, false, JSON.stringify(cause));
  }
});

test("a legacy assessment, written before causes, is still read: nothing is corrected by itself, and the owner can send its findings", async () => {
  const r = rig({ arch: { override: onceArchitect((d) => { for (const x of results(d)) delete x.cause; withCause(0, "unmet", undefined)(d); }) } });
  const id = await toWait(r);
  assert.equal(r.engine.get(r.projectId, id)!.correctionCycle, 0);
  r.engine.correctFromAssessment(SYNTHETIC_OWNER, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.state, "AWAITING_OWNER_APPROVAL", a.blockReason ?? "");
  assert.equal(a.correctionCycle, 1);
});

type Told = { about: string; unavailable: string[];
  recorded: { ownerDecisions: Array<{ asked: string; verdict: string }>; runs: Array<{ ref: string; step: string; cycle: number }>; candidates: Array<{ id: string; current: boolean }> };
  untrusted: { plan: { ref: string; summary: string; tasks: unknown[]; allowedPaths: string[] } } };

test("continuity: the assessment after a correction is given the plan, the decisions, both candidates' history and what was found before, by reference", async () => {
  const arch = unmetArchitect(1, ["say what happens to notes"]);
  const r = rig({ arch: { override: arch.override }, config: { maxCorrectionCycles: 2 } });
  const other = await toWait(r);
  const id = await toWait(r);
  const told = (arch.seen.filter((q) => q.assignmentId === id).at(-1)!.input as unknown as { record: Told }).record;
  assert.match(told.unavailable.join(" "), /commands and file paths/);
  assert.match(told.untrusted.plan.ref, /^run:RUN-/);
  assert.ok(told.untrusted.plan.summary && told.untrusted.plan.tasks.length > 0 && told.untrusted.plan.allowedPaths.length > 0);
  assert.ok(told.recorded.ownerDecisions.some((d) => d.asked === "approve_requirements" && d.verdict === "approve"));
  assert.deepEqual(told.recorded.candidates.map((c) => c.current), told.recorded.candidates.map((_, i) => i === told.recorded.candidates.length - 1));
  assert.ok(told.recorded.runs.some((x) => x.step === "IMPLEMENTATION" && x.cycle === 0) && other !== id);
  // Only this assignment's records.
  const own = new Set(r.engine.history(r.projectId, id)!.runs.map((x) => `run:${x.id}`));
  assert.ok(told.recorded.runs.every((x) => own.has(x.ref)) && own.has(told.untrusted.plan.ref), JSON.stringify(told.recorded.runs));
});
