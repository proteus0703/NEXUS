import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";
import { allRows, getRow, withTransaction } from "./db.ts";
import type { OwnerApprovalRequest } from "./documents.ts";
import { NexusError } from "./errors.ts";
import { applyTransition, getAssignment, type Actor, type Assignment, type Assurance } from "./assignments.ts";
import { validate } from "./schemas.ts";
import type { Event, State } from "./workflow.ts";

export interface Principal {
  kind: "owner" | "agent" | "system"; id: string; assurance: Assurance;
  /** For a signed-in owner: what the password was just given for, if anything. */
  stepUp?: string | null;
}
/** The trust root for owner identity. The prototype ships NO production implementation (fail-closed by construction). */
export interface OwnerAuthenticator { authenticate(credential: unknown): Principal | null }

export type RequestKind = "REQUIREMENTS" | "ACCEPTANCE" | "INTERVENTION";
export type RequestStatus = "pending" | "awaiting_confirmation" | "approved" | "rejected" | "superseded";

export interface ApprovalRequest {
  id: string; projectId: string; assignmentId: string; kind: RequestKind;
  requirementsSnapshotDigest: string; candidateId: string | null; candidateDigest: string | null;
  requestedDecision: string; highImpact: boolean; status: RequestStatus;
  payload: OwnerApprovalRequest; createdAt: string; resolvedAt: string | null;
}
export interface DecisionInput {
  requestId: string; projectId: string; assignmentId: string; requirementsDigest: string;
  candidateId: string | null; requestedDecision: string; verdict: "approve" | "reject";
}
export type ConfirmInput = Omit<DecisionInput, "verdict"> & { token: string };
export type DecisionResult =
  | { outcome: "applied"; verdict: "approve" | "reject"; assignment: Assignment }
  | { outcome: "awaiting_confirmation"; confirmationToken: string };
export interface DecisionLogRow {
  seq: number; requestId: string | null; projectId: string | null; assignmentId: string | null; phase: string;
  verdict: string | null; principal: unknown; assurance: string; claimed: unknown;
  outcome: "accepted" | "rejected"; rejectCode: string | null; rejectDetail: string | null; at: string;
}

interface Scope { project_id: string; assignment_id: string | null }

const RULES: Record<RequestKind, { decisions: string[]; highImpact: boolean }> = {
  REQUIREMENTS: { decisions: ["approve_requirements"], highImpact: false },
  ACCEPTANCE: { decisions: ["accept_candidate"], highImpact: true },
  INTERVENTION: { decisions: ["retry_step", "resume_interrupted_step", "extend_correction_limit", "acknowledge_interrupted_run"], highImpact: false },
};
/** States the assignment must be in for a request (kind, decision) to be answerable. */
const WAITING: Record<string, readonly State[]> = {
  approve_requirements: ["REQUIREMENTS_APPROVAL"], accept_candidate: ["AWAITING_OWNER_APPROVAL"],
  retry_step: ["BLOCKED"], extend_correction_limit: ["BLOCKED"], resume_interrupted_step: ["INTERRUPTED"],
  // Answerable while the assignment stays paused or halted: the decision is about the interrupted run, not about lifting the suspension.
  acknowledge_interrupted_run: ["PAUSED", "HALTED"],
};
const ACK = "acknowledge_interrupted_run";
/** The interrupted run a recovery request is about, taken from the evidence the engine attached when it created the request. */
const runOf = (payload: OwnerApprovalRequest): string | null => {
  const ref = payload.evidence.find((e) => e.kind === "log" && e.ref.startsWith("run:"));
  return ref ? ref.ref.slice("run:".length) : null;
};
const APPROVE_EVENT: Record<string, Event> = {
  approve_requirements: "REQUIREMENTS_APPROVED", accept_candidate: "OWNER_ACCEPTED", retry_step: "UNBLOCK_RETRY",
  resume_interrupted_step: "RECOVER_RETRY", extend_correction_limit: "EXTEND_CORRECTION_LIMIT", acknowledge_interrupted_run: "RECOVERY_ACKNOWLEDGED",
};

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const reject = (code: string, msg: string) => new NexusError(code, msg);
/**
 * A signed-in owner gives the password again for this. The server's routes ask for it; this refuses as well, so that no
 * other way in can leave it out. A synthetic owner has no password, and its decisions are recorded as synthetic.
 */
function requireFresh(principal: Principal, action: string): void {
  if (principal.assurance === "authenticated" && principal.stepUp !== action) throw reject("STEP_UP_REQUIRED", "this decision needs the password again");
}
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

interface RequestRow {
  id: string; project_id: string; assignment_id: string; kind: RequestKind; snapshot_digest: string;
  candidate_id: string | null; candidate_digest: string | null; requested_decision: string; high_impact: number;
  payload_json: string; status: RequestStatus; confirmation_hash: string | null; created_at: string; resolved_at: string | null;
}
interface DecisionLogRecord {
  seq: number; request_id: string | null; project_id: string | null; assignment_id: string | null; phase: string;
  verdict: string | null; principal_json: string; assurance: string; claimed_json: string;
  outcome: "accepted" | "rejected"; reject_code: string | null; reject_detail: string | null; created_at: string;
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const toRequest = (r: RequestRow): ApprovalRequest => ({
  id: r.id, projectId: r.project_id, assignmentId: r.assignment_id, kind: r.kind,
  requirementsSnapshotDigest: r.snapshot_digest, candidateId: r.candidate_id, candidateDigest: r.candidate_digest,
  requestedDecision: r.requested_decision, highImpact: r.high_impact === 1, status: r.status,
  payload: JSON.parse(r.payload_json) as OwnerApprovalRequest, createdAt: r.created_at, resolvedAt: r.resolved_at,
});

export class ApprovalBroker {
  #db: Db;
  #auth: OwnerAuthenticator;
  #now: () => string;
  #newId: () => string;
  #newToken: () => string;

  constructor(db: Db, opts: { authenticator: OwnerAuthenticator; now?: () => string; newId?: () => string; newToken?: () => string }) {
    this.#db = db;
    this.#auth = opts.authenticator;
    this.#now = opts.now ?? (() => new Date().toISOString());
    this.#newId = opts.newId ?? (() => `REQ-${randomBytes(6).toString("hex")}`);
    this.#newToken = opts.newToken ?? (() => randomBytes(16).toString("hex"));
  }

  // ---- request creation (called by the engine, never by agents) --------------------------------------------
  createRequest(spec: {
    projectId: string; assignmentId: string; kind: RequestKind; requestedDecision: string; summary: string;
    evidence: Array<{ kind: string; ref: string }>; candidate?: { id: string; digest: string };
  }): ApprovalRequest {
    return withTransaction(this.#db, () => {
      const a = getAssignment(this.#db, spec.projectId, spec.assignmentId);
      if (!a) throw new NexusError("ASSIGNMENT_NOT_FOUND", `assignment ${spec.assignmentId} not found`);
      const rule = RULES[spec.kind];
      if (!rule || !rule.decisions.includes(spec.requestedDecision)) throw new NexusError("INVALID_REQUEST", `decision ${spec.requestedDecision} is not valid for ${spec.kind}`);
      if (!WAITING[spec.requestedDecision]?.includes(a.state)) throw new NexusError("INVALID_REQUEST_STATE", `${spec.requestedDecision} cannot be requested in state ${a.state}`);
      if (spec.requestedDecision === ACK) {
        if (!a.interruptedRunId) throw new NexusError("INVALID_REQUEST_STATE", "the assignment has no interrupted run to decide about");
        if (!spec.evidence.some((e) => e.kind === "log" && e.ref === `run:${a.interruptedRunId}`)) throw new NexusError("INVALID_REQUEST", "the request must cite the interrupted run");
      }
      if (spec.requestedDecision === "extend_correction_limit" && !((a.retryState === "INDEPENDENT_REVIEW" || a.retryState === "ARCHITECT_ASSESSMENT") && ((a.maxCorrectionCycles !== null && a.correctionCycle >= a.maxCorrectionCycles) || this.#lastEvent(a.projectId, a.id) === "NO_PROGRESS"))) {
        throw new NexusError("INVALID_REQUEST", "the correction limit has not been reached");
      }
      if (this.openRequest(spec.projectId, spec.assignmentId)) throw new NexusError("OPEN_REQUEST_EXISTS", "assignment already has an open approval request");
      let candidateId: string | null = null, candidateDigest: string | null = null;
      if (spec.kind === "ACCEPTANCE") {
        const c = spec.candidate;
        const row = c && (this.#db.prepare("SELECT digest FROM candidates WHERE project_id=? AND id=?").get(spec.projectId, c.id) as { digest: string } | undefined);
        if (!c || !row || row.digest !== c.digest || a.currentCandidateId !== c.id) throw new NexusError("INVALID_REQUEST", "acceptance must name the assignment's current candidate");
        candidateId = c.id; candidateDigest = c.digest;
      } else if (spec.candidate) throw new NexusError("INVALID_REQUEST", `${spec.kind} requests do not name a candidate`);

      const id = this.#newId();
      const createdAt = this.#now();
      const payload = {
        schema: "nexus.owner-approval-request/1", requestId: id, kind: spec.kind, projectId: spec.projectId, assignmentId: spec.assignmentId,
        requirementsSnapshotDigest: a.snapshotDigest, candidateId, candidateDigest, requestedDecision: spec.requestedDecision,
        highImpact: rule.highImpact, allowedVerdicts: ["approve", "reject"], summary: spec.summary, evidence: spec.evidence, createdAt,
      };
      const v = validate("ownerApprovalRequest", payload);
      if (!v.ok) throw new NexusError("INVALID_REQUEST", "approval request failed schema validation", v.errors);
      this.#db.prepare(`INSERT INTO approval_requests(id,project_id,assignment_id,kind,snapshot_digest,candidate_id,candidate_digest,requested_decision,high_impact,payload_json,status,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?)`).run(id, spec.projectId, spec.assignmentId, spec.kind, a.snapshotDigest, candidateId, candidateDigest,
        spec.requestedDecision, rule.highImpact ? 1 : 0, JSON.stringify(payload), createdAt);
      return this.getRequest(id)!;
    });
  }

  /** A question the engine no longer has to ask, because what it asked about was settled without it (requirement B5). Answers nothing. */
  supersede(id: string): void {
    this.#db.prepare("UPDATE approval_requests SET status='superseded', resolved_at=? WHERE id=? AND status IN ('pending','awaiting_confirmation')").run(this.#now(), id);
  }

  getRequest(id: string): ApprovalRequest | null {
    const r = getRow<RequestRow>(this.#db, "SELECT * FROM approval_requests WHERE id=?", id);
    return r ? toRequest(r) : null;
  }
  /** What last moved the assignment. */
  #lastEvent(projectId: string, assignmentId: string): string | null {
    return (this.#db.prepare("SELECT event FROM transitions WHERE project_id=? AND assignment_id=? ORDER BY seq DESC LIMIT 1").get(projectId, assignmentId) as { event: string } | undefined)?.event ?? null;
  }
  openRequest(projectId: string, assignmentId: string): ApprovalRequest | null {
    const r = getRow<RequestRow>(this.#db, "SELECT * FROM approval_requests WHERE project_id=? AND assignment_id=? AND status IN ('pending','awaiting_confirmation')", projectId, assignmentId);
    return r ? toRequest(r) : null;
  }
  listRequests(projectId: string, assignmentId: string): ApprovalRequest[] {
    return allRows<RequestRow>(this.#db, "SELECT * FROM approval_requests WHERE project_id=? AND assignment_id=? ORDER BY created_at, id", projectId, assignmentId).map(toRequest);
  }

  // ---- decisions ------------------------------------------------------------------------------------------
  /** `input` comes from outside the trust boundary, so it is `unknown` until `parseDecision` has checked it. */
  submitDecision(credential: unknown, raw: unknown): DecisionResult {
    return this.#guarded("decision", credential, raw, (principal) => {
      const input = parseDecision(raw);
      const { row, a } = this.#bindingChecks(input, "decision");
      if (row.status === "awaiting_confirmation" && input.verdict !== "reject") throw reject("DUPLICATE_DECISION", "approval already recorded; confirmation is pending");
      this.#assignmentChecks(row, a);
      const actor: Actor = { kind: "owner", id: principal.id, assurance: principal.assurance };
      if (input.verdict === "reject") {
        requireFresh(principal, "assignment.reject"); // final; a halt and a pause, which only stop work, ask for nothing
        return this.#resolve(row, actor, "rejected", "OWNER_REJECTED", "reject", principal, input, "decision");
      }
      if (row.high_impact === 1) {
        const token = this.#newToken();
        this.#db.prepare("UPDATE approval_requests SET status='awaiting_confirmation', confirmation_hash=? WHERE id=?").run(sha256(token), row.id);
        this.#log(row.id, input, principal, "decision", "accepted", null, null);
        return { outcome: "awaiting_confirmation" as const, confirmationToken: token };
      }
      if (row.requested_decision === "extend_correction_limit") requireFresh(principal, "correction.extend");
      return this.#resolve(row, actor, "approved", APPROVE_EVENT[row.requested_decision]!, "approve", principal, input, "decision");
    });
  }

  confirmDecision(credential: unknown, raw: unknown): DecisionResult {
    return this.#guarded("confirmation", credential, raw, (principal) => {
      const input = parseConfirm(raw);
      const { row, a } = this.#bindingChecks(input, "confirmation");
      this.#assignmentChecks(row, a);
      const given = Buffer.from(sha256(input.token), "hex");
      const want = Buffer.from(String(row.confirmation_hash), "hex");
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw reject("CONFIRMATION_INVALID", "confirmation token does not match");
      requireFresh(principal, "approval.confirm");
      const actor: Actor = { kind: "owner", id: principal.id, assurance: principal.assurance };
      return this.#resolve(row, actor, "approved", APPROVE_EVENT[row.requested_decision]!, "approve", principal, input, "confirmation");
    });
  }

  /**
   * A choice of the owner that answers no request, such as what to do with finished work. It is checked and recorded as a
   * decision is; `stepUp` names what a signed-in owner must have given the password for.
   */
  ownerChoice<T>(credential: unknown, choice: { phase: string; projectId: string; assignmentId: string | null; claimed: Record<string, unknown>; stepUp: string | null }, act: (actor: { id: string; assurance: string }) => T): T {
    const scope = { project_id: choice.projectId, assignment_id: choice.assignmentId };
    return this.#guarded(choice.phase, credential, choice.claimed, (principal) => {
      if (choice.stepUp !== null) requireFresh(principal, choice.stepUp);
      const out = act({ id: principal.id, assurance: principal.assurance });
      this.#log(null, choice.claimed, principal, choice.phase, "accepted", null, null, scope);
      return out;
    }, scope);
  }

  decisionLog(projectId: string, assignmentId?: string): DecisionLogRow[] {
    const rows = assignmentId
      ? allRows<DecisionLogRecord>(this.#db, "SELECT * FROM decision_log WHERE project_id=? AND assignment_id=? ORDER BY seq", projectId, assignmentId)
      : allRows<DecisionLogRecord>(this.#db, "SELECT * FROM decision_log WHERE project_id=? ORDER BY seq", projectId);
    return rows.map((r) => ({
      seq: r.seq, requestId: r.request_id, projectId: r.project_id, assignmentId: r.assignment_id, phase: r.phase, verdict: r.verdict,
      principal: JSON.parse(r.principal_json) as unknown, assurance: r.assurance, claimed: JSON.parse(r.claimed_json) as unknown, outcome: r.outcome,
      rejectCode: r.reject_code, rejectDetail: r.reject_detail, at: r.created_at,
    }));
  }

  // ---- internals ------------------------------------------------------------------------------------------
  #guarded<T>(phase: string, credential: unknown, input: unknown, fn: (p: Principal) => T, scope?: Scope): T {
    let principal: Principal | null = null;
    try {
      try { principal = this.#auth.authenticate(credential); } catch { principal = null; }
      if (!principal) throw reject("UNAUTHENTICATED", "credential not recognised");
      if (principal.kind !== "owner") throw reject("PRINCIPAL_NOT_PERMITTED", `${principal.kind} principals may not make owner decisions`);
      if (principal.assurance !== "synthetic" && principal.assurance !== "authenticated") throw reject("PRINCIPAL_NOT_PERMITTED", "nobody signed in: that allows a halt and no decision");
      const owner = principal;
      return withTransaction(this.#db, () => fn(owner));
    } catch (e) {
      if (e instanceof NexusError) {
        const id = isRecord(input) && typeof input.requestId === "string" ? input.requestId : null;
        this.#log(id, input, principal, phase, "rejected", e.code, e.message, scope);
      }
      throw e;
    }
  }

  #bindingChecks(input: DecisionInput | ConfirmInput, phase: "decision" | "confirmation"): { row: RequestRow; a: Assignment } {
    const row = getRow<RequestRow>(this.#db, "SELECT * FROM approval_requests WHERE id=?", input.requestId);
    if (!row) throw reject("REQUEST_NOT_FOUND", "no such approval request");
    if (row.project_id !== input.projectId) throw reject("PROJECT_MISMATCH", "request belongs to a different project");
    if (row.assignment_id !== input.assignmentId) throw reject("ASSIGNMENT_MISMATCH", "request belongs to a different assignment");
    if (row.status === "superseded") throw reject("STALE_REQUEST", "request has been superseded");
    if (row.status === "approved" || row.status === "rejected") throw reject("DUPLICATE_DECISION", "request already resolved");
    if (phase === "confirmation" && row.status !== "awaiting_confirmation") throw reject("CONFIRMATION_NOT_PENDING", "no confirmation is pending for this request");
    if (phase === "decision" && row.status === "awaiting_confirmation" && "verdict" in input && input.verdict !== "reject") throw reject("DUPLICATE_DECISION", "approval already recorded");
    if (input.requirementsDigest !== row.snapshot_digest) throw reject("DIGEST_MISMATCH", "requirements digest does not match the request");
    if (input.candidateId !== row.candidate_id) throw reject("CANDIDATE_MISMATCH", "candidate does not match the request");
    if (input.requestedDecision !== row.requested_decision) throw reject("DECISION_MISMATCH", "decision does not match what was requested");
    const a = getAssignment(this.#db, row.project_id, row.assignment_id);
    if (!a) throw reject("ASSIGNMENT_MISMATCH", "assignment no longer exists");
    return { row, a };
  }

  #assignmentChecks(row: RequestRow, a: Assignment): void {
    const recovery = row.requested_decision === ACK;
    if (!recovery && (a.state === "PAUSED" || a.state === "HALTED")) throw reject("ASSIGNMENT_SUSPENDED", `assignment is ${a.state}`);
    if (!WAITING[row.requested_decision]?.includes(a.state)) throw reject("STALE_REQUEST", `assignment is now ${a.state}`);
    if (recovery && (!a.interruptedRunId || a.interruptedRunId !== runOf(JSON.parse(row.payload_json) as OwnerApprovalRequest))) throw reject("STALE_REQUEST", "the interrupted run this request is about is no longer the assignment's");
    if (a.snapshotDigest !== row.snapshot_digest) throw reject("STALE_REQUEST", "assignment is bound to a different requirements snapshot");
    if (row.kind === "ACCEPTANCE" && a.currentCandidateId !== row.candidate_id) throw reject("STALE_REQUEST", "a newer candidate exists");
  }

  #resolve(row: RequestRow, actor: Actor, status: "approved" | "rejected", event: Event, verdict: "approve" | "reject", principal: Principal, input: DecisionInput | ConfirmInput, phase: string): DecisionResult {
    const t = this.#now();
    this.#db.prepare("UPDATE approval_requests SET status=?, resolved_at=? WHERE id=?").run(status, t, row.id);
    const assignment = applyTransition(this.#db, this.#now, { projectId: row.project_id, assignmentId: row.assignment_id, event, actor, reason: `${row.kind}:${row.requested_decision}:${verdict}` });
    this.#log(row.id, input, principal, phase, "accepted", null, null);
    return { outcome: "applied", verdict, assignment };
  }

  /** Writes a decision-log row in its own transaction so rejected attempts persist even when the caller's work rolled back. */
  #log(requestId: string | null, input: unknown, principal: Principal | null, phase: string, outcome: "accepted" | "rejected", code: string | null, detail: string | null, scope?: Scope): void {
    const known = requestId ? getRow<Scope>(this.#db, "SELECT project_id, assignment_id FROM approval_requests WHERE id=?", requestId) : scope;
    const claimed: Record<string, unknown> = {};
    if (isRecord(input)) for (const [k, v] of Object.entries(input)) if (k !== "token") claimed[k] = v;
    const verdict = isRecord(input) && typeof input.verdict === "string" ? input.verdict : null;
    withTransaction(this.#db, () => {
      this.#db.prepare(`INSERT INTO decision_log(request_id,project_id,assignment_id,phase,verdict,principal_json,assurance,claimed_json,outcome,reject_code,reject_detail,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(requestId, known?.project_id ?? null, known?.assignment_id ?? null, phase,
        verdict, JSON.stringify(principal ?? {}), principal?.assurance ?? "none",
        JSON.stringify(claimed, (_k, v: unknown) => (v === undefined ? null : v)), outcome, code, detail, this.#now());
    });
  }
}

/** Checks the shape of an owner decision that arrived from outside the trust boundary. */
function parseBinding(input: unknown): Omit<DecisionInput, "verdict"> {
  if (!isRecord(input)) throw reject("INVALID_DECISION", "decision is malformed");
  const { requestId, projectId, assignmentId, requirementsDigest, candidateId, requestedDecision } = input;
  if (!isStr(requestId) || !isStr(projectId) || !isStr(assignmentId) || !isStr(requirementsDigest) || !isStr(requestedDecision)
    || !(candidateId === null || isStr(candidateId))) throw reject("INVALID_DECISION", "decision is malformed");
  return { requestId, projectId, assignmentId, requirementsDigest, candidateId, requestedDecision };
}
function parseDecision(input: unknown): DecisionInput {
  const b = parseBinding(input);
  const verdict = isRecord(input) ? input.verdict : undefined;
  if (verdict !== "approve" && verdict !== "reject") throw reject("INVALID_DECISION", "verdict must be approve or reject");
  return { ...b, verdict };
}
function parseConfirm(input: unknown): ConfirmInput {
  const b = parseBinding(input);
  const token = isRecord(input) ? input.token : undefined;
  if (!isStr(token)) throw reject("INVALID_DECISION", "confirmation token missing");
  return { ...b, token };
}
