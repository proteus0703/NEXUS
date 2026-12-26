import { test } from "node:test";
import assert from "node:assert/strict";
import { validate, type SchemaName } from "../src/schemas.ts";
import * as b from "../testkit/builders.ts";

const codes = (r: ReturnType<typeof validate>) => (r.ok ? [] : r.errors.map((e) => e.code));
const paths = (r: ReturnType<typeof validate>) => (r.ok ? [] : r.errors.map((e) => e.path));

const VALID: Array<[SchemaName, () => unknown]> = [
  ["implementationAssignment", b.plan], ["implementationReport", b.report], ["reviewFindings", b.review],
  ["correctionRequest", b.correction], ["verificationResult", b.verification],
  ["ownerApprovalRequest", b.approvalRequest], ["reviewRequest", b.reviewRequest],
];

for (const [name, make] of VALID) {
  test(`${name}: a well-formed document validates`, () => {
    assert.deepEqual(validate(name, make()).ok, true);
  });
  test(`${name}: non-object input is rejected`, () => {
    for (const bad of [null, "x", 3, [], undefined]) assert.equal(validate(name, bad).ok, false);
  });
  test(`${name}: wrong schema tag is rejected`, () => {
    const r = validate(name, { ...(make() as object), schema: "nexus.other/1" });
    assert.ok(codes(r).includes("VALUE"));
  });
  test(`${name}: a field nobody asked for is left out of the document, not a reason to refuse it`, () => {
    const r = validate(name, { ...(make() as object), extra: 1 });
    assert.equal(r.ok && !("extra" in (r.value as object)), true);
  });
}

test("a missing required field is reported with its path", () => {
  const { sessionId: _s, ...rest } = b.report() as Record<string, unknown>;
  const r = validate("implementationReport", rest);
  assert.ok(codes(r).includes("MISSING"));
  assert.ok(paths(r).includes("sessionId"));
});

test("wrong types are reported", () => {
  assert.ok(codes(validate("implementationReport", b.report({ summary: 5 }))).includes("TYPE"));
  assert.ok(codes(validate("correctionRequest", b.correction({ cycle: "1" }))).includes("TYPE"));
  assert.ok(codes(validate("correctionRequest", b.correction({ cycle: 1.5 }))).includes("TYPE"));
});

test("empty evidence and empty coverage are rejected", () => {
  const rep = b.report({ requirementCoverage: [{ requirementId: "R-1", status: "implemented", evidence: [] }] });
  assert.equal(validate("implementationReport", rep).ok, false);
  assert.equal(validate("implementationReport", b.report({ requirementCoverage: [] })).ok, false);
  assert.equal(validate("implementationReport", b.report({ changes: [] })).ok, false);
});

test("evidence references need a known kind and a non-empty ref", () => {
  const bad = (e: unknown) => b.report({ requirementCoverage: [{ requirementId: "R-1", status: "implemented", evidence: [e] }] });
  assert.equal(validate("implementationReport", bad({ kind: "magic", ref: "x" })).ok, false);
  assert.equal(validate("implementationReport", bad({ kind: "file", ref: "" })).ok, false);
});

test("self-approval style fields are flagged distinctly from ordinary unknown fields", () => {
  for (const key of ["accepted", "approved", "approval", "acceptance", "decision", "ownerApproval", "Accept"]) {
    const r = validate("implementationReport", { ...(b.report() as object), [key]: true });
    assert.ok(codes(r).includes("SELF_APPROVAL_ATTEMPT"), key);
  }
  const nested = validate("reviewFindings", b.review({ findings: [b.finding({ approved: true })] }));
  assert.ok(codes(nested).includes("SELF_APPROVAL_ATTEMPT"));
});

test("review: pass must carry no blocking finding; fail must carry one", () => {
  assert.equal(validate("reviewFindings", b.review({ verdict: "pass", findings: [b.finding()] })).ok, false);
  assert.equal(validate("reviewFindings", b.review({ verdict: "fail", findings: [] })).ok, false);
  assert.equal(validate("reviewFindings", b.review({ verdict: "fail", findings: [b.finding({ severity: "non_blocking" })] })).ok, false);
  assert.equal(validate("reviewFindings", b.review({ verdict: "pass", findings: [b.finding({ severity: "non_blocking" })] })).ok, true);
  assert.equal(validate("reviewFindings", b.review({ verdict: "fail", findings: [b.finding()] })).ok, true);
});

test("review: finding ids must be unique and findings need requirement ids and evidence", () => {
  const dup = b.review({ verdict: "fail", findings: [b.finding(), b.finding()] });
  assert.ok(codes(validate("reviewFindings", dup)).includes("CONSISTENCY"));
  assert.equal(validate("reviewFindings", b.review({ verdict: "fail", findings: [b.finding({ requirementIds: [] })] })).ok, false);
  assert.equal(validate("reviewFindings", b.review({ verdict: "fail", findings: [b.finding({ evidence: [] })] })).ok, false);
});

test("correction request: cycle must be within 1..maxCycles", () => {
  assert.equal(validate("correctionRequest", b.correction({ cycle: 0 })).ok, false);
  assert.equal(validate("correctionRequest", b.correction({ cycle: 3, maxCycles: 2 })).ok, false);
  assert.equal(validate("correctionRequest", b.correction({ cycle: 2, maxCycles: 2 })).ok, true);
  assert.equal(validate("correctionRequest", b.correction({ blockingFindings: [] })).ok, false);
});

test("verification: overall must agree with per-requirement results", () => {
  const unmet = [{ requirementId: "R-1", result: "unmet", evidence: [{ kind: "note", ref: "n" }] }];
  assert.equal(validate("verificationResult", b.verification({ overall: "pass", results: unmet })).ok, false);
  assert.equal(validate("verificationResult", b.verification({ overall: "fail", results: unmet })).ok, true);
  assert.equal(validate("verificationResult", b.verification({ overall: "fail" })).ok, false);
});

test("plan: digest format, positive snapshot version and requirement ids are enforced", () => {
  assert.equal(validate("implementationAssignment", b.plan({ requirementsSnapshot: { id: "S", version: 1, digest: "abc" } })).ok, false);
  assert.equal(validate("implementationAssignment", b.plan({ requirementsSnapshot: { id: "S", version: 0, digest: b.DIGEST } })).ok, false);
  assert.equal(validate("implementationAssignment", b.plan({ tasks: [] })).ok, false);
  assert.equal(validate("implementationAssignment", b.plan({ tasks: [{ id: "T", description: "d", requirementIds: [] }] })).ok, false);
});

test("owner approval request: kind, verdicts and null candidate rules", () => {
  assert.equal(validate("ownerApprovalRequest", b.approvalRequest({ kind: "NOPE" })).ok, false);
  assert.equal(validate("ownerApprovalRequest", b.approvalRequest({ allowedVerdicts: ["approve", "maybe"] })).ok, false);
  assert.equal(validate("ownerApprovalRequest", b.approvalRequest({ kind: "REQUIREMENTS", candidateId: null, candidateDigest: null, requestedDecision: "approve_requirements", highImpact: false })).ok, true);
  assert.equal(validate("ownerApprovalRequest", b.approvalRequest({ candidateId: null, candidateDigest: null })).ok, false, "acceptance needs a candidate");
});

test("review request validates its embedded report", () => {
  const r = validate("reviewRequest", b.reviewRequest({ report: b.report({ changes: [] }) }));
  assert.equal(r.ok, false);
  assert.ok(paths(r).some((p) => p.startsWith("report.")));
});

test("validated values are returned as deep copies", () => {
  const input = b.report();
  const r = validate("implementationReport", input);
  assert.ok(r.ok);
  assert.notEqual(r.value, input);
  input.summary = "mutated";
  assert.notEqual(r.value.summary, "mutated");
});
