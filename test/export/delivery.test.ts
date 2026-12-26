// What an evidence package says of delivery: the instructions of each candidate, the Architect's verdict on them and why, a
// correction of the instructions alone, and who raised each finding, outstanding until a later assessment clears it.
// SYNTHETIC agents and owner; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentRequest, AgentResponse } from "../../src/agents.ts";
import { buildEvidencePackage } from "../../src/export/package.ts";
import { SimulatedArchitect, SimulatedImplementer } from "../../src/simulated.ts";
import { answer, rig, type Rig, SYNTHETIC_OWNER } from "../../testkit/rig.ts";
import { unzip } from "./helpers.ts";

const WRONG = "the start step names a file that does not exist";
const UNTRIMMED = "the name is not trimmed";

interface Finding { findingId: string; raisedBy: string; outstanding: boolean | null; resolvedByRunId: string | null }
interface Assignment {
  implementations: Array<{ delivery: { launch: string[] } | null; changes: unknown[] }>;
  assessments: Array<{ runId: string; overall: string; results: Array<{ result: string; evidence: Array<{ ref: string }> }>; delivery: { result: string; evidence: Array<{ ref: string }>; rejectionReasons: string[] } | null }>;
  reviews: Array<{ verdict: string }>;
  corrections: Array<{ status: string; instructionsOnly: boolean }>;
  findings: Finding[];
  unresolved: string[];
}

function exported(r: Rig): { a: Assignment; html: string } {
  const files = unzip(buildEvidencePackage({ db: r.db, projectId: r.projectId, now: () => new Date("2026-12-23T12:00:00Z") }).bytes);
  return { a: (JSON.parse(files.get("evidence.json")!.toString("utf8")) as { assignments: Assignment[] }).assignments[0]!, html: files.get("report.html")!.toString("utf8") };
}

test("a report says nothing of a correction limit that is not set", () => {
  const r = rig();
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxCorrectionCycles: null });
  r.create();
  assert.doesNotMatch(exported(r).html, /of null|null of/);
});

const blocked: AgentResponse = { status: "blocked", turns: 1, output: null, reason: "stopped for the test" } as AgentResponse;
const changed = (agent: { run(q: AgentRequest): Promise<AgentResponse> }, q: AgentRequest, change: (doc: Record<string, unknown>) => void) =>
  agent.run(q).then((x) => { const doc = structuredClone(x.output) as Record<string, unknown>; change(doc); return { ...x, output: doc }; });

test("an export keeps a delivery rejection outstanding through a pending and an instructions-only correction, until verification", async () => {
  const arch = new SimulatedArchitect("real"), impl = new SimulatedImplementer("real");
  let assessments = 0, corrections = 0;
  const r = rig({
    arch: { override: (q) => {
      if (q.step !== "ARCHITECT_ASSESSMENT") return undefined;
      assessments++;
      if (assessments === 2) return Promise.resolve(blocked);
      return assessments > 2 ? undefined : changed(arch, q, (d) => {
        d.overall = "fail";
        d.delivery = { result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: WRONG }] };
      });
    } },
    impl: { override: (q) => {
      if (q.step !== "CORRECTION") return undefined;
      return ++corrections === 1 ? Promise.resolve(blocked) : changed(impl, q, (d) => { d.changes = []; });
    } },
  });
  const id = r.create().id;
  const go = async () => { await r.engine.runToWait(r.projectId, id); };
  r.engine.start(r.projectId, id);
  await go(); answer(r.engine, r.projectId, id); await go();

  // Rejected, and the correction not yet done: the Reviewer had passed this candidate.
  let { a, html } = exported(r);
  assert.equal(a.reviews.at(-1)!.verdict, "pass");
  assert.deepEqual(a.assessments[0]!.delivery, { result: "unmet", evidence: [{ kind: "note", ref: WRONG }], rejectionReasons: [WRONG] });
  assert.ok(a.assessments[0]!.results[0]!.evidence.length > 0);
  assert.ok(a.implementations[0]!.delivery!.launch.length > 0);
  assert.deepEqual(a.findings.map((f) => [f.findingId, f.raisedBy, f.outstanding]), [["DELIVERY-1", "architect", true]]);
  assert.ok(a.unresolved.some((x) => x.includes("DELIVERY-1") && x.includes(WRONG)), a.unresolved.join(" | "));
  assert.match(html, /Delivery instructions of A-1:c1/);
  assert.ok(html.includes(WRONG) && html.includes("Outstanding"));

  // Instructions corrected and reviewed, not yet verified: a passed review hides nothing.
  answer(r.engine, r.projectId, id); await go();
  ({ a, html } = exported(r));
  assert.equal(a.reviews.length, 2);
  assert.equal(a.reviews.at(-1)!.verdict, "pass");
  assert.deepEqual(a.corrections.map((c) => [c.status, c.instructionsOnly]), [["blocked", false], ["completed", true]]);
  assert.deepEqual(a.implementations[1]!.changes, []);
  assert.ok(a.implementations[1]!.delivery!.launch.length > 0);
  assert.ok(a.unresolved.some((x) => x.includes("DELIVERY-1")), a.unresolved.join(" | "));
  assert.match(html, /No application files changed/);

  // Verified: resolved by that assessment, and what was found before stays on record.
  answer(r.engine, r.projectId, id); await go();
  assert.equal(r.engine.get(r.projectId, id)!.state, "AWAITING_OWNER_APPROVAL");
  ({ a } = exported(r));
  const last = a.assessments.at(-1)!;
  assert.deepEqual([a.assessments[0]!.overall, last.overall, last.delivery!.result, last.delivery!.rejectionReasons], ["fail", "pass", "met", []]);
  assert.deepEqual(a.findings.map((f) => [f.outstanding, f.resolvedByRunId]), [[false, last.runId]]);
  assert.ok(!a.unresolved.some((x) => /DELIVERY-1|VERIFY-R-1|unmet/.test(x)), a.unresolved.join(" | "));
});

test("a requirement found unmet with wrong instructions is the Architect's finding until it is found met", async () => {
  const arch = new SimulatedArchitect("real");
  let assessments = 0;
  const r = rig({ arch: { override: (q) => (q.step !== "ARCHITECT_ASSESSMENT" || assessments++ > 0 ? undefined : changed(arch, q, (d) => {
    d.overall = "fail";
    d.delivery = { result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: WRONG }] };
    Object.assign((d.results as Array<Record<string, unknown>>)[0]!, { result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: UNTRIMMED }] });
  })) } });
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id); answer(r.engine, r.projectId, id); await r.engine.runToWait(r.projectId, id);
  const { a } = exported(r);
  const last = a.assessments.at(-1)!;
  assert.equal(a.assessments[0]!.results[0]!.evidence[0]!.ref, UNTRIMMED);
  assert.deepEqual(a.corrections.map((c) => c.instructionsOnly), [false]);
  assert.deepEqual(a.findings.map((f) => [f.findingId, f.raisedBy, f.outstanding, f.resolvedByRunId]), [["DELIVERY-1", "architect", false, last.runId], ["VERIFY-R-1", "architect", false, last.runId]]);
});

test("a Reviewer's finding is attributed to the Reviewer", async () => {
  const r = rig({ rev: { verdicts: ["fail", "pass"] } });
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id); answer(r.engine, r.projectId, id); await r.engine.runToWait(r.projectId, id);
  const { a } = exported(r);
  // The Architect's judgement of the same defect is attributed to the Architect, and never to the Reviewer.
  const own = a.findings.filter((f) => f.raisedBy === "reviewer");
  assert.ok(own.length > 0 && own.every((f) => f.outstanding === null && f.resolvedByRunId === null));
  assert.ok(a.findings.every((f) => f.raisedBy === "reviewer" || f.raisedBy === "architect"));
});
