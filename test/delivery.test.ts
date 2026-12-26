// Delivery instructions: a new assignment's work is handed over with them, the Architect verifies them before the owner is asked to accept,
// and an assignment from before they were asked for is left as it was. SYNTHETIC agents and owner; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validate } from "../src/schemas.ts";
import { documentSchemaForTask, jsonSchemaFor } from "../src/adapters/claude-code/envelope.ts";
import { providerTask } from "../src/runner/task.ts";
import { SimulatedArchitect, SimulatedImplementer } from "../src/simulated.ts";
import type { AgentRequest, AgentResponse } from "../src/agents.ts";
import { answer, rig, type Rig } from "../testkit/rig.ts";
import { delivery, report, verification } from "../testkit/builders.ts";

const errorsOf = (name: "implementationReport" | "verificationResult", doc: unknown): string[] => {
  const v = validate(name, doc);
  return v.ok ? [] : v.errors.map((e) => `${e.code}@${e.path}`);
};

async function toEnd(r: Rig): Promise<{ id: string; state: string; reason: string | null }> {
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  const a = r.engine.get(r.projectId, id)!;
  return { id, state: a.state, reason: a.blockReason };
}

/** A stand-in's own answer with its document changed. */
function altered(agent: { run(q: AgentRequest): Promise<AgentResponse> }, q: AgentRequest, change: (doc: Record<string, unknown>) => void): Promise<AgentResponse> {
  return agent.run(q).then((r) => { const doc = structuredClone(r.output) as Record<string, unknown>; change(doc); return { ...r, output: doc }; });
}
const withoutDelivery = (step: string[]) => {
  const real = step.includes("IMPLEMENTATION") ? new SimulatedImplementer("real") : new SimulatedArchitect("real");
  return { override: (q: AgentRequest) => (step.includes(q.step) ? altered(real, q, (d) => { delete d.delivery; }) : undefined) };
};

/** A schema error at a delivery field, put together so that the publication scanner does not read it as a mail address. */
const at = (code: string, field: string): string => [code, `delivery.${field}`].join("@");

test("the report's delivery instructions are bounded: a launch and a use step are required, and an address is this computer's only", () => {
  assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery() })), []);
  assert.deepEqual(errorsOf("implementationReport", report()), [], "a report without them is still a report: the engine says when they are owed");
  assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery({ launch: [] }) })), [at("LENGTH", "launch")]);
  assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery({ use: [] }) })), [at("LENGTH", "use")]);
  assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery({ kind: "spaceship" }) })), [at("ENUM", "kind")]);
});

test("an optional delivery field left empty is absent; an address that cannot be used does not cost the report", () => {
  for (const blank of ["", "   ", null]) {
    const v = validate("implementationReport", report({ delivery: delivery({ entry: blank, address: blank }) }));
    assert.ok(v.ok, JSON.stringify(blank));
    const kept = (v.value as unknown as { delivery: Record<string, unknown> }).delivery;
    assert.ok(!("entry" in kept) && !("address" in kept), JSON.stringify(blank));
  }
  // What is no address of this computer is still recorded; the view says it cannot be used (test/ui/delivery.test.ts).
  for (const address of ["http://127.0.0.1:3000/", "https://example.com/", "javascript:alert(1)", "localhost:3000"]) {
    assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery({ address }) })), [], address);
  }
  assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery({ address: 3000 }) })), [at("TYPE", "address")]);
  assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery({ address: "x".repeat(201) }) })), [], "no length ceiling; only a local address is ever offered as a link");
  assert.deepEqual(errorsOf("implementationReport", report({ delivery: delivery({ summary: "" }) })), [at("LENGTH", "summary")], "what is required stays required");
});

test("a verification passes only when the delivery instructions are met too", () => {
  const met = { result: "met", evidence: [{ kind: "note", ref: "followed them" }] };
  assert.deepEqual(errorsOf("verificationResult", verification({ delivery: met })), []);
  assert.deepEqual(errorsOf("verificationResult", verification({ delivery: { ...met, result: "unmet" } })), ["CONSISTENCY@overall"]);
  assert.deepEqual(errorsOf("verificationResult", verification({ delivery: { ...met, result: "unmet" }, overall: "fail" })), []);
});

test("a new assignment reaches the owner's acceptance with delivery instructions the Architect verified", async () => {
  const r = rig();
  const end = await toEnd(r);
  assert.equal(end.state, "AWAITING_OWNER_APPROVAL", end.reason ?? "");
  const runs = r.engine.history(r.projectId, end.id)!.runs;
  const of = (step: string) => runs.find((x) => x.step === step)!.output as { delivery?: { result?: string; launch?: string[] } };
  assert.ok(of("IMPLEMENTATION").delivery?.launch?.length);
  assert.equal(of("ARCHITECT_ASSESSMENT").delivery?.result, "met");
});

test("a report without delivery instructions is refused for a new assignment", async () => {
  const end = await toEnd(rig({ impl: withoutDelivery(["IMPLEMENTATION"]) }));
  assert.equal(end.state, "BLOCKED");
  assert.match(end.reason!, /MISSING_DELIVERY/);
});

test("an assessment that does not verify them is refused", async () => {
  const end = await toEnd(rig({ arch: withoutDelivery(["ARCHITECT_ASSESSMENT"]) }));
  assert.equal(end.state, "BLOCKED");
  assert.match(end.reason!, /MISSING_DELIVERY/);
});

const WRONG = "the start step names a file that does not exist";
/** An Architect that finds the delivery instructions wrong in its first `times` assessments. */
function rejecting(times: number, unmetRequirement = false) {
  const real = new SimulatedArchitect("real");
  let n = 0;
  return { override: (q: AgentRequest) => (q.step === "ARCHITECT_ASSESSMENT" && n++ < times ? altered(real, q, (d) => {
    d.overall = "fail";
    d.delivery = { result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: WRONG }] };
    if (unmetRequirement) Object.assign((d.results as Array<Record<string, unknown>>)[0]!, { result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: "the name is not trimmed" }] });
  }) : undefined) };
}
type Given = { blockingFindings: Array<{ id: string; description: string }> };
const events = (r: Rig, id: string) => r.engine.history(r.projectId, id)!.transitions.map((x) => x.event);
const correctionsGiven = (r: Rig, id: string): Given[] => (r.db.prepare("SELECT input_json FROM agent_runs WHERE assignment_id=? AND step='CORRECTION' ORDER BY rowid").all(id) as Array<{ input_json: string }>).map((x) => JSON.parse(x.input_json) as Given);

test("rejected delivery instructions go back to the Implementer with the reasons, and on to acceptance without the owner in between", async () => {
  const r = rig({ arch: rejecting(1) });
  const end = await toEnd(r);
  assert.equal(end.state, "AWAITING_OWNER_APPROVAL", end.reason ?? "");
  const a = r.engine.get(r.projectId, end.id)!;
  assert.equal(a.correctionCycle, 1);
  assert.equal(a.snapshotId, r.snapshot!.id, "the approved requirements stand");
  assert.deepEqual(events(r, end.id).slice(-6), ["REVIEW_PASSED", "DELIVERY_REJECTED", "CORRECTION_COMPLETED", "REVIEW_BRIEFED", "REVIEW_PASSED", "ASSESSMENT_PASSED"]);
  const [given] = correctionsGiven(r, end.id);
  assert.deepEqual(given!.blockingFindings.map((f) => f.id), ["DELIVERY-1"]);
  assert.match(given!.blockingFindings[0]!.description, new RegExp(WRONG));
  assert.deepEqual(r.engine.approvals.listRequests(r.projectId, end.id).map((q) => q.requestedDecision), ["approve_requirements", "accept_candidate"]);
  answer(r.engine, r.projectId, end.id);
  assert.equal(r.engine.get(r.projectId, end.id)!.state, "ACCEPTED");
});

test("a correction of the instructions alone may change no file; a correction of the work may not claim so", async () => {
  const builder = new SimulatedImplementer("real");
  const noFiles = { override: (q: AgentRequest) => (q.step === "CORRECTION" ? altered(builder, q, (d) => { d.changes = []; }) : undefined) };
  const alone = await toEnd(rig({ arch: rejecting(1), impl: noFiles }));
  assert.equal(alone.state, "AWAITING_OWNER_APPROVAL", alone.reason ?? "");
  const work = await toEnd(rig({ impl: noFiles, rev: { verdicts: ["fail", "pass"] } }));
  assert.equal(work.state, "BLOCKED");
  assert.match(work.reason!, /NO_CHANGES/);
});

test("an unmet requirement found together with wrong instructions is corrected with them", async () => {
  const r = rig({ arch: rejecting(1, true) });
  const end = await toEnd(r);
  assert.equal(end.state, "AWAITING_OWNER_APPROVAL", end.reason ?? "");
  const [given] = correctionsGiven(r, end.id);
  assert.deepEqual(given!.blockingFindings.map((f) => f.id), ["DELIVERY-1", "VERIFY-R-1"]);
  assert.match(given!.blockingFindings[1]!.description, /not trimmed/);
});

test("the correction limit holds: the owner is asked for one more cycle, with the reason", async () => {
  const r = rig({ arch: rejecting(99), config: { maxCorrectionCycles: 2 } });
  const end = await toEnd(r);
  const a = r.engine.get(r.projectId, end.id)!;
  assert.equal(end.state, "BLOCKED");
  assert.equal(a.correctionCycle, a.maxCorrectionCycles);
  assert.match(end.reason!, /correction limit reached/);
  assert.match(end.reason!, new RegExp(WRONG));
  assert.equal(r.engine.approvals.openRequest(r.projectId, end.id)!.requestedDecision, "extend_correction_limit");
  answer(r.engine, r.projectId, end.id);
  assert.equal(r.engine.get(r.projectId, end.id)!.state, "CORRECTION");
});

test("an entry file outside the workspace is a boundary violation", async () => {
  const real = new SimulatedImplementer("real");
  const end = await toEnd(rig({ impl: { override: (q) => (q.step === "IMPLEMENTATION" ? altered(real, q, (d) => { d.delivery = delivery({ entry: "../outside.html" }); }) : undefined) } }));
  assert.equal(end.state, "BLOCKED");
  assert.match(end.reason!, /BOUNDARY_VIOLATION/);
});

test("an assignment from before they were asked for is judged as it was: nothing is required of it afterwards", async () => {
  const r = rig({ impl: withoutDelivery(["IMPLEMENTATION"]), arch: withoutDelivery(["ARCHITECT_ASSESSMENT"]) });
  const id = r.create().id;
  r.db.prepare("DELETE FROM meta WHERE key=?").run(`delivery_required:${r.projectId}/${id}`); // as a record of an earlier version has it
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL");
});

test("a provider is told of them and held to their shape, only where they are owed", () => {
  const request = (step: AgentRequest["step"], owed: boolean) => ({
    step, role: step === "IMPLEMENTATION" ? "implementer" : step === "INDEPENDENT_REVIEW" ? "reviewer" : "architect",
    projectId: "P-1", assignmentId: "A-1", sessionId: "S-1", maxTurns: 1,
    context: { requirements: [{ id: "R-1", text: "x" }], allowedPaths: ["src/"], delivery: owed },
    input: { workspace: { root: ".", allowedPaths: ["src/"] } },
  }) as unknown as AgentRequest;
  const required = (step: AgentRequest["step"], owed: boolean): string[] => (documentSchemaForTask(providerTask(request(step, owed)))!.required as string[]);
  for (const step of ["IMPLEMENTATION", "ARCHITECT_ASSESSMENT"] as const) {
    assert.ok(required(step, true).includes("delivery"), step);
    assert.ok(!required(step, false).includes("delivery"), step);
    assert.match(providerTask(request(step, true)), /delivery/i);
    assert.doesNotMatch(providerTask(request(step, false)), /delivery/i);
  }
  assert.match(providerTask(request("INDEPENDENT_REVIEW", true)), /delivery/i);
  const output = (owed: boolean) => (jsonSchemaFor("implementer", "IMPLEMENTATION", owed).properties as { output: { required: string[] } }).output.required;
  assert.ok(output(true).includes("delivery"));
  assert.ok(!output(false).includes("delivery"));
});
