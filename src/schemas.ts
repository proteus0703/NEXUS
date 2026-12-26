/**
 * Strict, dependency-free validators for NEXUS handover documents.
 * Unknown fields are rejected; approval-like fields are reported as SELF_APPROVAL_ATTEMPT.
 */
import type {
  CorrectionRequest, DocumentTypes, ImplementationAssignment, ImplementationReport, OwnerApprovalRequest, ReviewFindings, VerificationResult, DecisionResult, ContinuationResult, ReviewBrief,
} from "./documents.ts";
import { CARRIED_KINDS, DELIVERY_KINDS, DELIVERY_REACH } from "./documents.ts";

export type SchemaName = keyof DocumentTypes;

export type ErrorCode =
  | "TYPE" | "MISSING" | "UNKNOWN_FIELD" | "SELF_APPROVAL_ATTEMPT" | "VALUE" | "LENGTH" | "PATTERN" | "ENUM" | "CONSISTENCY";
export interface SchemaError { path: string; code: ErrorCode; message: string }
export type ValidationResult<T = unknown> = { ok: true; value: T } | { ok: false; errors: SchemaError[] };

type Check = (value: unknown, path: string, errs: SchemaError[]) => unknown;
interface Optional { optional: true; check: Check; blankIsAbsent?: true }

const err = (errs: SchemaError[], path: string, code: ErrorCode, message: string) => errs.push({ path, code, message });
const join = (path: string, key: string | number) => (path ? `${path}.${key}` : String(key));

// Any key that smells of approval is an attempt, logged as such, not merely an unknown field.
const FORBIDDEN_KEY = /(accept|approv|decision|sign[_-]?off|authori[sz]|verdict_?override)/i;

const str = (o: { max?: number; pattern?: RegExp } = {}): Check => (v, p, e) => {
  if (typeof v !== "string") { err(e, p, "TYPE", "expected string"); return undefined; }
  if (v.trim().length === 0) { err(e, p, "LENGTH", "must not be empty"); return undefined; }
  if (o.max !== undefined && v.length > o.max) { err(e, p, "LENGTH", `longer than ${o.max}`); return undefined; }
  if (o.pattern && !o.pattern.test(v)) { err(e, p, "PATTERN", `does not match ${o.pattern}`); return undefined; }
  return v;
};
const int = (o: { min?: number } = {}): Check => (v, p, e) => {
  if (typeof v !== "number" || !Number.isInteger(v)) { err(e, p, "TYPE", "expected integer"); return undefined; }
  if (o.min !== undefined && v < o.min) { err(e, p, "VALUE", `must be >= ${o.min}`); return undefined; }
  return v;
};
const bool = (): Check => (v, p, e) => {
  if (typeof v !== "boolean") { err(e, p, "TYPE", "expected boolean"); return undefined; }
  return v;
};
const lit = (expected: string): Check => (v, p, e) => {
  if (v !== expected) { err(e, p, "VALUE", `must equal ${JSON.stringify(expected)}`); return undefined; }
  return v;
};
const oneOf = (list: readonly string[]): Check => (v, p, e) => {
  if (typeof v !== "string" || !list.includes(v)) { err(e, p, "ENUM", `must be one of ${list.join("|")}`); return undefined; }
  return v;
};
const nullable = (c: Check): Check => (v, p, e) => (v === null ? null : c(v, p, e));
const opt = (check: Check): Optional => ({ optional: true, check });
/** An optional field a provider may leave empty: "", spaces or null are the same as leaving it out. The run keeps what was answered. */
const optBlank = (check: Check): Optional => ({ optional: true, check, blankIsAbsent: true });
const blank = (v: unknown): boolean => v === null || (typeof v === "string" && v.trim() === "");
const arr = (item: Check, o: { min?: number } = {}): Check => (v, p, e) => {
  if (!Array.isArray(v)) { err(e, p, "TYPE", "expected array"); return undefined; }
  if (v.length < (o.min ?? 0)) { err(e, p, "LENGTH", `needs at least ${o.min} item(s)`); }
  return v.map((x, i) => item(x, join(p, i), e));
};
const obj = <T = Record<string, unknown>>(shape: Record<string, Check | Optional>, refine?: (v: T, p: string, e: SchemaError[]) => void): Check =>
  (v, p, e) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) { err(e, p, "TYPE", "expected object"); return undefined; }
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    const before = e.length;
    for (const key of Object.keys(src)) {
      if (Object.hasOwn(shape, key)) continue;
      if (FORBIDDEN_KEY.test(key)) err(e, join(p, key), "SELF_APPROVAL_ATTEMPT", `approval-like field "${key}" is not permitted in agent output`);
    }
    for (const [key, spec] of Object.entries(shape)) {
      const optional = (spec as Optional).optional === true;
      const check = optional ? (spec as Optional).check : (spec as Check);
      if (!Object.hasOwn(src, key) || src[key] === undefined || ((spec as Optional).blankIsAbsent === true && blank(src[key]))) {
        if (!optional) err(e, join(p, key), "MISSING", "required field is missing");
        continue;
      }
      out[key] = check(src[key], join(p, key), e);
    }
    if (e.length === before && refine) refine(out as T, p, e);
    return out;
  };

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const id = () => str({ max: 96, pattern: ID });
const digest = () => str({ max: 71, pattern: DIGEST });
const text = () => str();
const evidence = obj({ kind: oneOf(["file", "test", "log", "note"]), ref: str() });
const evidenceList = arr(evidence, { min: 1 });
const requirementIds = arr(id(), { min: 1 });

const unique = <T>(items: T[], key: (x: T) => string, p: string, e: SchemaError[], what: string) => {
  const seen = new Set<string>();
  for (const it of items) {
    const k = key(it);
    if (seen.has(k)) err(e, p, "CONSISTENCY", `duplicate ${what} "${k}"`);
    seen.add(k);
  }
};

// An address of this computer and nothing else: a link the owner may be offered leads nowhere outside it.
export const LOCAL_ADDRESS = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?(\/[^\s]*)?$/;
const lines = (min = 0): Check => arr(text(), { min });
const delivery = obj({
  kind: oneOf(DELIVERY_KINDS), summary: text(), reach: oneOf(DELIVERY_REACH),
  // Any address is recorded as given; only one of this computer is ever offered as a link (ui/delivery.ts).
  entry: optBlank(str()), address: optBlank(str()),
  prerequisites: lines(), install: lines(), launch: lines(1), use: lines(1), limitations: lines(),
});

const implementationReport: Check = obj<ImplementationReport>({
  schema: lit("nexus.implementation-report/1"),
  assignmentId: id(), sessionId: id(), status: lit("completed"), summary: text(),
  changes: arr(obj({ path: str(), description: text() })),
  requirementCoverage: arr(obj({
    requirementId: id(), status: oneOf(["implemented", "partial", "not_implemented"]), evidence: evidenceList,
  }), { min: 1 }),
  findingResponses: opt(arr(obj({ findingId: id(), response: oneOf(["fixed", "disputed"]), rationale: text() }))),
  delivery: opt(delivery),
}, (v, p, e) => {
  unique(v.requirementCoverage, (c) => c.requirementId, join(p, "requirementCoverage"), e, "requirement id");
  // Only an answer to findings may change no file; which corrections may is the engine's to say.
  if (v.changes.length === 0 && !v.findingResponses?.length) err(e, join(p, "changes"), "LENGTH", "needs at least 1 item(s)");
});

const SCHEMAS: Record<SchemaName, Check> = {
  implementationReport,
  implementationAssignment: obj<ImplementationAssignment>({
    schema: lit("nexus.implementation-assignment/1"),
    assignmentId: id(), projectId: id(),
    requirementsSnapshot: obj({ id: id(), version: int({ min: 1 }), digest: digest() }),
    summary: text(),
    tasks: arr(obj({ id: id(), description: text(), requirementIds }), { min: 1 }),
    workspace: obj({ root: str(), allowedPaths: arr(str(), { min: 1 }) }),
    capabilities: opt(arr(obj({ command: str(), why: str() }), { min: 0 })),
    verification: opt(arr(obj({ command: str(), why: str() }), { min: 0 })),
  }, (v, p, e) => unique(v.tasks, (t) => t.id, join(p, "tasks"), e, "task id")),

  reviewFindings: obj<ReviewFindings>({
    schema: lit("nexus.review-findings/1"),
    assignmentId: id(), sessionId: id(), candidateId: id(), verdict: oneOf(["pass", "fail"]),
    findings: arr(obj({
      id: id(), severity: oneOf(["blocking", "non_blocking"]), requirementIds, description: text(), evidence: evidenceList,
    })),
    // Optional: records and agents of earlier versions give neither.
    checks: opt(arr(obj({ requirementId: id(), result: oneOf(["met", "unmet", "unverified"]), method: text(), evidence: evidenceList }))),
    notPerformed: opt(arr(text())),
  }, (v, p, e) => {
    unique(v.findings, (f) => f.id, join(p, "findings"), e, "finding id");
    const blocking = v.findings.filter((f) => f.severity === "blocking").length;
    if (v.verdict === "pass" && blocking > 0) err(e, join(p, "verdict"), "CONSISTENCY", "a passing review cannot contain blocking findings");
    if (v.verdict === "fail" && blocking === 0) err(e, join(p, "verdict"), "CONSISTENCY", "a failing review needs at least one blocking finding");
  }),

  correctionRequest: obj<CorrectionRequest>({
    schema: lit("nexus.correction-request/1"),
    assignmentId: id(), sessionId: id(), candidateId: id(),
    cycle: int({ min: 1 }), maxCycles: int({ min: 1 }), instructions: optBlank(text()),
    // Long enough for everything an Architect's assessment may cite (50 items of 500 characters), so that none of it is cut.
    blockingFindings: arr(obj({ id: id(), requirementIds, description: text() }), { min: 1 }),
  }, (v, p, e) => {
    if (v.cycle > v.maxCycles) err(e, join(p, "cycle"), "CONSISTENCY", "cycle exceeds maxCycles");
  }),

  reviewBrief: obj<ReviewBrief>({ schema: lit("nexus.review-brief/1"), assignmentId: id(), sessionId: id(), candidateId: id(), instructions: text() }),

  continuationResult: obj<ContinuationResult>({
    schema: lit("nexus.continuation-result/1"),
    assignmentId: id(), sessionId: id(),
    next: oneOf(["continue", "owner"]), reason: text(), guidance: optBlank(text()),
  }),
  decisionResult: obj<DecisionResult>({
    schema: lit("nexus.decision-result/1"),
    assignmentId: id(), sessionId: id(), candidateId: id(),
    decisions: arr(obj({ requestId: id(), decision: oneOf(["allow", "refuse", "escalate"]), reason: text(), instruction: optBlank(text()) }), { min: 1 }),
  }, (v, p, e) => unique(v.decisions, (d) => d.requestId, join(p, "decisions"), e, "request id")),

  verificationResult: obj<VerificationResult>({
    schema: lit("nexus.verification-result/1"),
    assignmentId: id(), sessionId: id(), candidateId: id(), overall: oneOf(["pass", "fail"]),
    results: arr(obj({ requirementId: id(), result: oneOf(["met", "unmet", "unverified"]), cause: optBlank(oneOf(["implementation", "operational", "unclear"])), evidence: evidenceList }), { min: 1 }),
    delivery: opt(obj({ result: oneOf(["met", "unmet", "unverified"]), cause: optBlank(oneOf(["implementation", "operational", "unclear"])), evidence: evidenceList })),
    accessProblem: optBlank(text()),
    ownerDecision: optBlank(text()),
    progress: optBlank(text()),
    reviewDisagreement: optBlank(text()),
    carried: opt(arr(obj({ kind: oneOf(CARRIED_KINDS), note: text() }))),
    instructions: optBlank(text()),
  }, (v, p, e) => {
    unique(v.results, (r) => r.requirementId, join(p, "results"), e, "requirement id");
    // A pass may leave a requirement unverified only with what stood in the way said: the owner is shown it and decides.
    const judged = [...v.results, ...(v.delivery ? [v.delivery] : [])];
    const allMet = judged.every((r) => r.result === "met");
    const passable = judged.every((r) => r.result !== "unmet") && (allMet || v.accessProblem !== undefined);
    if (v.overall === "pass" ? !passable : allMet) err(e, join(p, "overall"), "CONSISTENCY", "overall is fail where a requirement is unmet, and pass where all are met or the unverified ones are explained in accessProblem");
  }),

  ownerApprovalRequest: obj<OwnerApprovalRequest>({
    schema: lit("nexus.owner-approval-request/1"),
    requestId: id(), kind: oneOf(["REQUIREMENTS", "ACCEPTANCE", "INTERVENTION"]),
    projectId: id(), assignmentId: id(), requirementsSnapshotDigest: digest(),
    candidateId: nullable(id()), candidateDigest: nullable(digest()),
    requestedDecision: id(), highImpact: bool(),
    allowedVerdicts: arr(oneOf(["approve", "reject"]), { min: 1 }),
    summary: text(), evidence: arr(evidence), createdAt: str(),
  }, (v, p, e) => {
    if ((v.candidateId === null) !== (v.candidateDigest === null)) err(e, join(p, "candidateId"), "CONSISTENCY", "candidateId and candidateDigest must both be set or both be null");
    if (v.kind === "ACCEPTANCE" && v.candidateId === null) err(e, join(p, "candidateId"), "CONSISTENCY", "an acceptance request must name a candidate");
  }),

  reviewRequest: obj({
    schema: lit("nexus.review-request/1"),
    assignmentId: id(), sessionId: id(), candidateId: id(), instructions: opt(text()),
    report: implementationReport,
    requirements: arr(obj({ id: id(), text: text() }), { min: 1 }),
  }),
};

export function validate<N extends SchemaName>(name: N, input: unknown): ValidationResult<DocumentTypes[N]> {
  const errors: SchemaError[] = [];
  const value = SCHEMAS[name](input, "", errors);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: value as DocumentTypes[N] };
}
