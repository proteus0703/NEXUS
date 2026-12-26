/**
 * The CLI envelope: how an agent reports "completed", "blocked" or "failed" through `--json-schema` structured
 * output. The NEXUS handover documents have no blocked/failed channel (an implementation report has status
 * "completed" only), so the CLI is asked for a small envelope whose `output` is the unmodified NEXUS document.
 *
 *   completed -> { schema, outcome: "completed", output: <NEXUS document> }
 *   blocked   -> { schema, outcome: "blocked",   reason }
 *   failed    -> { schema, outcome: "failed",    reason }
 *
 * The envelope is an adapter-level detail; the engine never sees it. The document inside is passed on RAW:
 * this module neither validates nor repairs it - the engine's strict schemas do that.
 */
import type { Role } from "../../agents.ts";
import { CARRIED_KINDS, DELIVERY_KINDS, DELIVERY_REACH } from "../../documents.ts";

export const ENVELOPE_SCHEMA = "nexus.cli-envelope/1";
const ENVELOPE_KEYS = ["schema", "outcome", "reason", "output"];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type Interpreted =
  | { kind: "completed"; output: unknown }
  | { kind: "blocked"; reason: string }
  | { kind: "failed"; reason: string }
  /** Claims to be an envelope but violates it. Hand `raw` to the engine: its strict validation rejects it (and flags approval-like keys). */
  | { kind: "invalid-envelope"; raw: unknown }
  /** Not an envelope at all. Hand `raw` to the engine unchanged. */
  | { kind: "not-envelope"; raw: unknown };

export function interpretStructuredOutput(raw: unknown): Interpreted {
  if (!isRecord(raw) || raw.schema !== ENVELOPE_SCHEMA) return { kind: "not-envelope", raw };
  if (Object.keys(raw).some((k) => !ENVELOPE_KEYS.includes(k))) return { kind: "invalid-envelope", raw };
  const { outcome, reason, output } = raw;
  if (outcome === "completed") {
    return output !== undefined && reason === undefined ? { kind: "completed", output } : { kind: "invalid-envelope", raw };
  }
  if (outcome === "blocked" || outcome === "failed") {
    if (typeof reason !== "string" || reason.trim() === "" || output !== undefined) return { kind: "invalid-envelope", raw };
    return { kind: outcome, reason: reason.trim() };
  }
  return { kind: "invalid-envelope", raw };
}

// ---- JSON Schemas handed to the CLI (a hint to the model; the NEXUS validator remains the authority) ----

type Js = Record<string, unknown>;
const str = (): Js => ({ type: "string", minLength: 1 });
const strings = (): Js => ({ type: "array", items: str() });
const obj = (properties: Record<string, Js>, required: string[]): Js => ({ type: "object", properties, required, additionalProperties: false });
/**
 * What the model is told of a piece of evidence (Q7, as observed: a model wrote several paths and a remark into one "file" reference). The
 * engine reads such a reference path by path and refuses it if one is outside the workspace; this asks for the plain form to begin with.
 */
export const EVIDENCE_REF_RULE = 'For kind "file": exactly ONE path of a file inside the workspace, relative to its root (for example src/app.js), optionally followed by a line or a range of lines (src/app.js:12 or src/app.js:12-20), and nothing else. One item for each file. What you want to say about a file goes in a separate item of kind "note". For "test", "log" and "note": plain words.';
const evidence: Js = { type: "array", items: obj({ kind: { enum: ["file", "test", "log", "note"] }, ref: { ...str(), description: EVIDENCE_REF_RULE } }, ["kind", "ref"]) };

const lines = (minItems = 0): Js => ({ type: "array", minItems, items: str() });
const delivery: Js = obj({
  kind: { enum: [...DELIVERY_KINDS] }, summary: str(), reach: { enum: [...DELIVERY_REACH] },
  entry: { ...str(), description: "Only an .html file of the workspace that is opened to use the application, relative to its root. Leave it out otherwise." },
  address: { ...str(), description: "Only http://127.0.0.1 or http://localhost, where the application answers once the owner has started it. Leave it out otherwise." },
  prerequisites: lines(), install: lines(), launch: lines(1), use: lines(1), limitations: lines(),
}, ["kind", "summary", "reach", "prerequisites", "install", "launch", "use", "limitations"]);
/** The same document with `delivery` among what it must hold. */
const owing = (doc: Js): Js => ({ ...doc, required: [...(doc.required as string[]), "delivery"] });

const implementationReport: Js = obj({
  schema: { const: "nexus.implementation-report/1" }, assignmentId: str(), sessionId: str(), status: { const: "completed" }, summary: str(),
  changes: { type: "array", minItems: 1, items: obj({ path: str(), description: str() }, ["path", "description"]) },
  requirementCoverage: { type: "array", minItems: 1, items: obj({ requirementId: str(), status: { enum: ["implemented", "partial", "not_implemented"] }, evidence }, ["requirementId", "status", "evidence"]) },
  findingResponses: { type: "array", items: obj({ findingId: str(), response: { enum: ["fixed", "disputed"] }, rationale: str() }, ["findingId", "response", "rationale"]) },
  delivery,
}, ["schema", "assignmentId", "sessionId", "status", "summary", "changes", "requirementCoverage"]);

/** The report a step is asked for. There is nothing to respond to on an initial implementation, so the field is not offered there (Q8). */
function reportFor(step: unknown): Js {
  const all = (implementationReport as { properties: Record<string, Js> }).properties;
  // A correction of the delivery instructions alone changes no file.
  if (step === "CORRECTION") return { ...implementationReport, properties: { ...all, changes: { ...all.changes, minItems: 0 } } };
  if (step !== "IMPLEMENTATION") return implementationReport;
  const { findingResponses: _corrections, ...properties } = (implementationReport as { properties: Record<string, Js> }).properties;
  return { ...implementationReport, properties };
}

const reviewFindings: Js = obj({
  schema: { const: "nexus.review-findings/1" }, assignmentId: str(), sessionId: str(), candidateId: str(), verdict: { enum: ["pass", "fail"] },
  findings: { type: "array", items: obj({ id: str(), severity: { enum: ["blocking", "non_blocking"] }, requirementIds: strings(), description: str(), evidence }, ["id", "severity", "requirementIds", "description", "evidence"]) },
  checks: { type: "array", description: "One entry per requirement: your result, how you checked it, and where.", items: obj({ requirementId: str(), result: { enum: ["met", "unmet", "unverified"] }, method: str(), evidence }, ["requirementId", "result", "method", "evidence"]) },
  notPerformed: { type: "array", description: "What you could not check or run, and why. Empty if nothing.", items: str() },
}, ["schema", "assignmentId", "sessionId", "candidateId", "verdict", "findings", "checks", "notPerformed"]);

const implementationAssignment: Js = obj({
  schema: { const: "nexus.implementation-assignment/1" }, assignmentId: str(), projectId: str(),
  requirementsSnapshot: obj({ id: str(), version: { type: "integer", minimum: 1 }, digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } }, ["id", "version", "digest"]), summary: str(),
  tasks: { type: "array", minItems: 1, items: obj({ id: str(), description: str(), requirementIds: strings() }, ["id", "description", "requirementIds"]) },
  workspace: obj({ root: str(), allowedPaths: { type: "array", minItems: 1, items: str() } }, ["root", "allowedPaths"]),
  capabilities: { type: "array", description: "Shell commands the Implementer is likely to need beyond running the tests, each one plain command such as npm run build or node scripts/check.mjs. Empty if none.", items: obj({ command: str(), why: str() }, ["command", "why"]) },
  verification: { type: "array", description: "Every command that verifies the work, as it is to be run from the project folder: node --test <file>, npm test or npm run <script>. Empty if none.", items: obj({ command: str(), why: str() }, ["command", "why"]) },
}, ["schema", "assignmentId", "projectId", "requirementsSnapshot", "summary", "tasks", "workspace"]);

const cause: Js = { enum: ["implementation", "operational", "unclear"], description: "Give it with every unmet result. implementation: the work itself is wrong and changing it would put it right. operational: access, a tool, a permission or the environment stood in the way. unclear: you cannot tell which." };
const verificationResult: Js = obj({
  schema: { const: "nexus.verification-result/1" }, assignmentId: str(), sessionId: str(), candidateId: str(), overall: { enum: ["pass", "fail"] },
  results: { type: "array", minItems: 1, items: obj({ requirementId: str(), result: { enum: ["met", "unmet", "unverified"] }, cause, evidence }, ["requirementId", "result", "evidence"]) },
  delivery: obj({ result: { enum: ["met", "unmet", "unverified"] }, cause, evidence }, ["result", "evidence"]),
  instructions: { ...str(), description: "With a fail that the work must put right: what the Implementer is to do. Leave it out otherwise." },
  accessProblem: { ...str(), description: "What kept you from reading or running something. Not a defect of the work and not an owner decision. Leave it out otherwise." },
  ownerDecision: { ...str(), description: "Only when correcting the work is not enough and the owner has to decide, a stalled engineering effort included. Leave it out otherwise." },
  progress: { ...str(), description: "With overall fail after an earlier rejection: what has advanced since it. Leave it out where nothing has." },
  reviewDisagreement: { ...str(), description: "Where you differ from the Reviewer's verdict. With overall pass where it failed: why its findings do not stand against the requirements. With a fail for correction of a requirement it passed with non-blocking findings: what is left unmet and why the work cannot be accepted so. Leave it out otherwise." },
  carried: { type: "array", description: "What you accept the work with: findings that do not stop acceptance, limitations, details for a later stage, decisions still the owner's. Empty or left out if none.", items: obj({ kind: { enum: [...CARRIED_KINDS] }, note: str() }, ["kind", "note"]) },
}, ["schema", "assignmentId", "sessionId", "candidateId", "overall", "results"]);

const reviewBrief: Js = obj({
  schema: { const: "nexus.review-brief/1" }, assignmentId: str(), sessionId: str(), candidateId: str(),
  instructions: { ...str(), description: "What the independent Reviewer is to verify of this candidate, and how." },
}, ["schema", "assignmentId", "sessionId", "candidateId", "instructions"]);

const continuationResult: Js = obj({
  schema: { const: "nexus.continuation-result/1" }, assignmentId: str(), sessionId: str(),
  next: { enum: ["continue", "owner"] }, reason: str(), guidance: { ...str(), description: "What the next run should know to finish the step. Leave it out otherwise." },
}, ["schema", "assignmentId", "sessionId", "next", "reason"]);

const decisionResult: Js = obj({
  schema: { const: "nexus.decision-result/1" }, assignmentId: str(), sessionId: str(), candidateId: str(),
  decisions: { type: "array", minItems: 1, items: obj({ requestId: str(), decision: { enum: ["allow", "refuse", "escalate"] }, reason: str(), instruction: { ...str(), description: "With refuse: how the Implementer is to go on within what was delegated. Leave it out otherwise." } }, ["requestId", "decision", "reason"]) },
}, ["schema", "assignmentId", "sessionId", "candidateId", "decisions"]);

/** The shape of the NEXUS document a step answers with, by the document's name: every role's, the Architect's two included (NEXUS-15). Undefined: no such document. */
const BY_NAME: Readonly<Record<string, Js>> = {
  "nexus.implementation-assignment/1": implementationAssignment, "nexus.implementation-report/1": implementationReport,
  "nexus.review-findings/1": reviewFindings, "nexus.verification-result/1": verificationResult, "nexus.decision-result/1": decisionResult,
  "nexus.continuation-result/1": continuationResult, "nexus.review-brief/1": reviewBrief,
};
export const documentSchemaNamed = (name: unknown): Js | undefined => (typeof name === "string" && Object.hasOwn(BY_NAME, name) ? BY_NAME[name] : undefined);
/** A value the provider is not left to type: a single-value enum, which strict structured output enforces. */
const only = (value: string | number): Js => ({ type: typeof value === "number" ? "integer" : "string", enum: [value] });

/**
 * The Architect's plan with what NEXUS already knows fixed in it: which document, which project and assignment, and which requirement snapshot (Q8,
 * as observed: a model retyped the snapshot's digest with one character wrong). Read from the task NEXUS wrote; null when the task does not say all
 * of it. This constrains what is asked for only: the engine judges what comes back as it always has, and nothing returned is altered.
 * Kept fit for strict structured output: every object closed with all of its properties required, and no `const`.
 */
function boundPlan(task: unknown): Js | null {
  const t = task as { answer?: unknown; ids?: Record<string, unknown>; input?: { snapshot?: Record<string, unknown> } };
  const { projectId, assignmentId } = t.ids ?? {};
  const { id, version, digest } = t.input?.snapshot ?? {};
  if (t.answer !== "nexus.implementation-assignment/1" || typeof projectId !== "string" || typeof assignmentId !== "string" || typeof id !== "string" || typeof version !== "number" || typeof digest !== "string") return null;
  const plan = implementationAssignment as { properties: Record<string, Js> };
  return { ...implementationAssignment, required: [...(implementationAssignment.required as string[]), "capabilities", "verification"], properties: { ...plan.properties, schema: only(t.answer), projectId: only(projectId), assignmentId: only(assignmentId),
    requirementsSnapshot: obj({ id: only(id), version: only(version), digest: only(digest) }, ["id", "version", "digest"]) } };
}
const parsed = (prompt: string): unknown => { try { return JSON.parse(prompt); } catch { return undefined; } };

/** The document a task asks for: the task NEXUS wrote names it in `answer`. A task that names none (a connection check) gets no shape. */
export function documentSchemaForTask(prompt: string): Js | undefined {
  const task = parsed(prompt);
  if (!isRecord(task)) return undefined;
  const named = documentSchemaNamed(task.answer);
  const doc = boundPlan(task) ?? (named === implementationReport ? reportFor(task.step) : named);
  return doc !== undefined && task.deliveryRequired === true && (named === implementationReport || named === verificationResult) ? owing(doc) : doc;
}
/**
 * The schema a provider can be held to by strict structured output, or undefined. Only the bound plan: the other documents have optional fields
 * (an implementation report's findingResponses), which strict output refuses.
 */
export function outputSchemaForTask(prompt: string): Js | undefined {
  const task = parsed(prompt);
  return isRecord(task) ? boundPlan(task) ?? undefined : undefined;
}

/**
 * A task with the shape of its answer written into it (NEXUS-15C, F7), for a provider that is given no schema by a flag of its own: the same
 * JSON Schema the engine judges the answer by, so that the model is told the document's structure and not only its name. A task that names no
 * document is returned as it is.
 */
export function taskWithContract(prompt: string): string {
  const schema = documentSchemaForTask(prompt);
  if (schema === undefined) return prompt;
  return `${prompt}\n\nYour final answer is ONE JSON document and nothing else: no words before or after it, no code fence. It must be valid against this JSON Schema, with every required field and no other:\n${JSON.stringify(schema)}`;
}

/**
 * The NEXUS document itself, with no envelope, for a Standard Mode run (NEXUS-14 Q4): the native adapter hands the program's structured answer to the
 * engine as it is, and the engine's strict schemas judge it. Without this the provider is told only the document's name, not its shape.
 */
export const documentSchemaFor = (role: Exclude<Role, "architect">): Js => (role === "implementer" ? implementationReport : reviewFindings);

/** The JSON Schema for `--json-schema`: a top-level object (envelope) whose `output` is the role's NEXUS document. */
export function jsonSchemaFor(role: Exclude<Role, "architect">, step?: string, delivery = false): Js {
  return obj({
    schema: { const: ENVELOPE_SCHEMA }, outcome: { enum: ["completed", "blocked", "failed"] }, reason: str(),
    output: role !== "implementer" ? reviewFindings : delivery ? owing(reportFor(step)) : reportFor(step),
  }, ["schema", "outcome"]);
}
