/**
 * Reads one project's (or one assignment's) record from the engine database. Reads only. Every query names the project, so
 * nothing of another project can be selected. Confirmation hashes, claimed decision input, connection settings and other
 * workspace configuration are never read. What is not recorded stays absent and is listed as missing by the caller.
 */
import type { Assignment } from "../assignments.ts";
import { getAssignment, listAssignments, STOP_ONLY_ID } from "../assignments.ts";
import { DELIVERY_FINDING } from "../engine.ts";
import { allRows, getRow, type Db } from "../db.ts";
import { digestOf } from "../digest.ts";
import { projectPermissions } from "../delegation.ts";
import { NexusError } from "../errors.ts";
import { ProjectRegistry, type Project } from "../registry.ts";
import { isAssignmentRequirement } from "../requirements.ts";
import type { Steps } from "./steps.ts";

type Json = Record<string, unknown>;
export const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const records = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const parse = (text: string | null): unknown => { if (text === null) return null; try { return JSON.parse(text) as unknown; } catch { return null; } };
const evidenceRefs = (v: unknown) => records(v).map((e) => ({ kind: str(e.kind) ?? "", ref: str(e.ref) ?? "" }));

/** A timestamp as ISO 8601 UTC, or null when what is stored is not a time. */
export function iso(value: unknown): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Keeps the newest `max` and says how many were left out. */
export function newest<T>(list: T[], max: number, what: string, truncations: Truncation[]): T[] {
  if (list.length <= max) return list;
  truncations.push({ what, detail: `${list.length - max} earlier of ${list.length} left out; the newest ${max} are included` });
  return list.slice(list.length - max);
}

export interface Truncation { what: string; detail: string }
export interface Missing { item: string; reason: string }

/** Actors are told apart without naming them: an owner's id may be a person's name. */
export class Actors {
  #names = new Map<string, string>();
  #counts = new Map<string, number>();
  readonly ownerIds = new Set<string>();

  label(kind: unknown, id: unknown): string {
    if (kind === "engine") return "engine";
    const type = kind === "owner" || kind === "agent" || kind === "system" ? kind : "unknown";
    const raw = str(id) ?? "";
    // Not a person's id, and a label of its own would read as the owner: it says what it was.
    if (type === "owner" && raw === STOP_ONLY_ID) return "halt given without signing in";
    if (type === "owner" && raw !== "") this.ownerIds.add(raw);
    const key = `${type}:${raw}`;
    let name = this.#names.get(key);
    if (!name) {
      const n = (this.#counts.get(type) ?? 0) + 1;
      this.#counts.set(type, n);
      name = `${type}-${n}`;
      this.#names.set(key, name);
    }
    return name;
  }
}

/**
 * Which snapshot each revision of an assignment's requirements replaced, as the engine wrote it in the append-only history.
 * The whole project's, also for one assignment's package: it tells an assignment's snapshots from the project's own.
 */
function revisedFrom(db: Db, projectId: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of allRows<{ reason: string }>(db, "SELECT reason FROM transitions WHERE project_id=? AND event='REQUIREMENTS_REVISED' ORDER BY seq", projectId)) {
    const found = /^requirements revised: (\S+) replaced by (\S+)$/.exec(r.reason);
    if (found) out.set(found[2]!, found[1]!);
  }
  return out;
}

/**
 * Snapshots of one project are numbered together, so the one before by number may be another assignment's. A snapshot is
 * compared only with what it replaced: the one its assignment's revision names, or, for the project's own requirements, the
 * project's own before it. An assignment's first snapshot has nothing it replaced.
 */
function requirementVersions(db: Db, projectId: string, assignments: Assignment[]) {
  const rows = allRows<{ id: string; version: number; digest: string; requirements_json: string; frozen_at: string }>(db,
    "SELECT id, version, digest, requirements_json, frozen_at FROM requirement_snapshots WHERE project_id=? ORDER BY version", projectId);
  const replaced = revisedFrom(db, projectId);
  const seen = new Map<string, Map<string, string>>();
  let projectsOwn: string | null = null;
  return rows.map((r) => {
    const requirements = records(parse(r.requirements_json)).map((q) => ({ id: str(q.id) ?? "", text: str(q.text) ?? "" }));
    const now = new Map(requirements.map((q) => [q.id, q.text] as const));
    const own = !replaced.has(r.id) && !requirements.some(isAssignmentRequirement);
    const from = replaced.get(r.id) ?? (own ? projectsOwn : null);
    const previous = from === null ? undefined : seen.get(from);
    const changes = previous === undefined ? null : {
      added: [...now.keys()].filter((id) => !previous.has(id)),
      removed: [...previous.keys()].filter((id) => !now.has(id)),
      changed: [...now.keys()].filter((id) => previous.has(id) && previous.get(id) !== now.get(id)),
    };
    seen.set(r.id, now);
    if (own) projectsOwn = r.id;
    return {
      version: r.version, snapshotId: r.id, comparedWith: previous === undefined ? null : from, frozenAt: iso(r.frozen_at), digest: r.digest,
      digestCheck: digestOf({ projectId, version: r.version, requirements: parse(r.requirements_json) }) === r.digest ? "matches" : "does not match",
      usedBy: assignments.filter((a) => a.snapshotId === r.id).map((a) => a.id), changes, requirements,
    };
  });
}

interface RunRow {
  id: string; step: string; attempt: number; cycle: number; status: string; turns: number | null; error: string | null;
  input_json: string; output_json: string | null; started_at: string; ended_at: string | null; role: string; agent_id: string; adapter: string;
}
interface CandidateRow { id: string; ordinal: number; run_id: string; report_json: string; digest: string; created_at: string }
interface FindingRow { candidate_id: string; run_id: string; finding_id: string; severity: string; requirement_ids_json: string; description: string; evidence_json: string; created_at: string }
interface ApprovalRow { id: string; kind: string; requested_decision: string; high_impact: number; status: string; candidate_id: string | null; candidate_digest: string | null; snapshot_digest: string; payload_json: string; created_at: string; resolved_at: string | null }
interface DecisionRow { request_id: string | null; phase: string; verdict: string | null; principal_json: string; assurance: string; outcome: string; reject_code: string | null; reject_detail: string | null; created_at: string }
interface TransitionRow { from_state: string; to_state: string; event: string; actor: string; reason: string | null; created_at: string }

/** The rows of each assignment, in the order asked for. */
type Grouped<T> = Map<string, T[]>;
const none: never[] = [];

/**
 * Each table is read once for all the assignments of the package, and not once for each of them: none has an index by
 * assignment, so that read it as many times as there are assignments (hundreds of times over, in a large project).
 */
function* byAssignment<T>(db: Db, sql: string, one: string | undefined, column: string, order: string, projectId: string): Steps<Grouped<T>> {
  const found: Grouped<T> = new Map();
  const query = db.prepare(`${sql}${one === undefined ? "" : ` AND ${column}=?`} ORDER BY ${order}`);
  for (const row of query.iterate(...(one === undefined ? [projectId] : [projectId, one]))) {
    const id = (row as { assignment_id: string }).assignment_id;
    const list = found.get(id);
    if (list) list.push(row as T); else found.set(id, [row as T]);
    yield;
  }
  return found;
}

/** By time, and in the order they were written where the times are the same. */
const byTime = <T>(list: T[], time: (row: T) => string): T[] => [...list].sort((a, b) => (time(a) < time(b) ? -1 : time(a) > time(b) ? 1 : 0));

function* tables(db: Db, projectId: string, one: string | undefined) {
  const of = <T>(sql: string, order: string, column = "assignment_id"): Steps<Grouped<T>> => byAssignment<T>(db, sql, one, column, order, projectId);
  return {
    permissions: projectPermissions(db, projectId),
    runs: yield* of<RunRow>(`SELECT r.assignment_id, r.id, r.step, r.attempt, r.cycle, r.status, r.turns, r.error, r.input_json, r.output_json, r.started_at, r.ended_at,
      s.role, s.agent_id, s.adapter FROM agent_runs r CROSS JOIN agent_sessions s ON s.id = r.session_id AND s.project_id = r.project_id
      WHERE r.project_id=?`, "r.rowid", "r.assignment_id"),
    candidates: yield* of<CandidateRow>("SELECT assignment_id, id, ordinal, run_id, report_json, digest, created_at FROM candidates WHERE project_id=?", "ordinal"),
    findings: yield* of<FindingRow>("SELECT assignment_id, candidate_id, run_id, finding_id, severity, requirement_ids_json, description, evidence_json, created_at FROM findings WHERE project_id=?", "seq"),
    // confirmation_hash is deliberately not selected.
    approvals: yield* of<ApprovalRow>("SELECT assignment_id, id, kind, requested_decision, high_impact, status, candidate_id, candidate_digest, snapshot_digest, payload_json, created_at, resolved_at FROM approval_requests WHERE project_id=?", "rowid"),
    // claimed_json holds whatever arrived from outside and is not exported.
    decisions: yield* of<DecisionRow>("SELECT assignment_id, request_id, phase, verdict, principal_json, assurance, outcome, reject_code, reject_detail, created_at FROM decision_log WHERE project_id=?", "seq"),
    transitions: yield* of<TransitionRow>("SELECT assignment_id, from_state, to_state, event, actor, reason, created_at FROM transitions WHERE project_id=?", "seq"),
  };
}

function assignmentRecord(db: Db, all: ReturnType<typeof tables> extends Steps<infer R> ? R : never, a: Assignment, actors: Actors, max: number, truncations: Truncation[]) {
  const id = a.id;
  const cap = <T>(list: T[], what: string): T[] => newest(list, max, `${what} of ${id}`, truncations);
  const rows = <T>(table: Grouped<T>): T[] => table.get(id) ?? none;

  const runRows = byTime(rows(all.runs), (r) => r.started_at);
  const simulated = new Map(runRows.map((r) => [r.id, r.adapter === "simulated"] as const));
  const runs = runRows.map((r) => {
    const config = parse(getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", `run_config:${r.id}`)?.value ?? null);
    return {
      id: r.id, step: r.step, role: r.role, agentId: r.agent_id, simulated: r.adapter === "simulated", attempt: r.attempt, cycle: r.cycle, status: r.status,
      startedAt: iso(r.started_at), endedAt: iso(r.ended_at), turns: r.turns, error: r.error,
      configured: isRecord(config) ? [config.providerName, config.modelName, config.effort].filter((x) => typeof x === "string").join(" / ") : null,
      // Set up to go through a provider connection: NEXUS's stand-in or a real provider. It says nothing of whether anything ran.
      providerRun: isRecord(config) && (config.providerRun === "live" || config.providerRun === "synthetic") ? config.providerRun : null,
    };
  });
  const completed = runRows.filter((r) => r.status === "completed").map((r) => ({ ...r, output: parse(r.output_json) })).filter((r): r is typeof r & { output: Json } => isRecord(r.output));
  const step = (name: string) => completed.filter((r) => r.step === name);

  const planOf = (p: Json) => ({
    summary: str(p.summary), tasks: records(p.tasks).map((t) => ({ id: str(t.id) ?? "", description: str(t.description) ?? "", requirementIds: strings(t.requirementIds) })),
    allowedPaths: strings(isRecord(p.workspace) ? p.workspace.allowedPaths : null),
  });
  const planHistory = step("ARCHITECTURE_ASSESSMENT").map((r) => ({ runId: r.id, at: iso(r.ended_at), ...planOf(r.output) }));

  const implementations = rows(all.candidates).map((c) => {
    const report = parse(c.report_json);
    const o = isRecord(report) ? report : {};
    let check = "does not match";
    try { if (digestOf(report) === c.digest) check = "matches"; } catch { /* unreadable: it does not match */ }
    const coverage = records(o.requirementCoverage).map((x) => ({ requirementId: str(x.requirementId) ?? "", status: str(x.status) ?? "", evidence: evidenceRefs(x.evidence) }));
    return {
      candidateId: c.id, ordinal: c.ordinal, current: c.id === a.currentCandidateId, runId: c.run_id, simulated: simulated.get(c.run_id) ?? null, createdAt: iso(c.created_at),
      fingerprint: c.digest, digestCheck: check,
      workspaceFingerprints: [...new Set(coverage.flatMap((x) => x.evidence).filter((e) => e.ref.startsWith("workspace:")).map((e) => e.ref.slice("workspace:".length)))],
      summary: str(o.summary), changes: records(o.changes).map((x) => ({ path: str(x.path) ?? "", description: str(x.description) ?? "" })),
      requirementCoverage: coverage, delivery: isRecord(o.delivery) ? o.delivery : null,
    };
  });

  const reviews = step("INDEPENDENT_REVIEW").map((r) => ({
    runId: r.id, simulated: r.adapter === "simulated", at: iso(r.ended_at), candidateId: str(r.output.candidateId), verdict: str(r.output.verdict),
    findingCount: records(r.output.findings).length,
  }));
  const corrections = runRows.filter((r) => r.step === "CORRECTION").map((r) => {
    const input = parse(r.input_json);
    const output = parse(r.output_json);
    return {
      runId: r.id, simulated: r.adapter === "simulated", cycle: r.cycle, status: r.status, startedAt: iso(r.started_at), endedAt: iso(r.ended_at),
      fromCandidate: isRecord(input) ? str(input.candidateId) : null,
      resultingCandidate: implementations.find((c) => c.runId === r.id)?.candidateId ?? null,
      instructionsOnly: implementations.some((c) => c.runId === r.id && c.changes.length === 0),
      findingsToAnswer: records(isRecord(input) ? input.blockingFindings : null).map((f) => str(f.id) ?? ""),
      responses: records(isRecord(output) ? output.findingResponses : null).map((x) => ({ findingId: str(x.findingId) ?? "", response: str(x.response) ?? "", rationale: str(x.rationale) ?? "" })),
    };
  });
  const assessments = step("ARCHITECT_ASSESSMENT").map((r) => {
    const d = isRecord(r.output.delivery) ? r.output.delivery : null;
    const evidence = evidenceRefs(d?.evidence);
    return {
      runId: r.id, simulated: r.adapter === "simulated", at: iso(r.ended_at), candidateId: str(r.output.candidateId), overall: str(r.output.overall),
      results: records(r.output.results).map((x) => ({ requirementId: str(x.requirementId) ?? "", result: str(x.result) ?? "", evidence: evidenceRefs(x.evidence) })),
      delivery: d ? { result: str(d.result) ?? "", evidence, rejectionReasons: d.result === "unmet" ? evidence.map((e) => e.ref) : [] } : null,
      ownerDecision: str(r.output.ownerDecision),
      progress: str(r.output.progress),
      reviewDisagreement: str(r.output.reviewDisagreement),
    };
  });

  // An Architect's finding stands until a later assessment clears it; no review does. DELIVERY-1 is cleared by instructions
  // found right, VERIFY-<id> by that requirement found met, either by an assessment that passed as a whole.
  const order = new Map(runRows.map((r, i) => [r.id, i] as const));
  const stepOf = new Map(runRows.map((r) => [r.id, r.step] as const));
  const findings = rows(all.findings).map((f) => {
    const architect = stepOf.get(f.run_id) === "ARCHITECT_ASSESSMENT";
    const cleared = architect ? assessments.find((x) => (order.get(x.runId) ?? 0) > (order.get(f.run_id) ?? 0) && (x.overall === "pass" ||
      (f.finding_id === DELIVERY_FINDING ? x.delivery?.result === "met" : x.results.some((q) => `VERIFY-${q.requirementId}` === f.finding_id && q.result === "met")))) : undefined;
    return {
      findingId: f.finding_id, severity: f.severity, candidateId: f.candidate_id, runId: f.run_id, at: iso(f.created_at),
      requirementIds: strings(parse(f.requirement_ids_json)), description: f.description, evidence: evidenceRefs(parse(f.evidence_json)),
      raisedBy: architect ? "architect" : "reviewer", outstanding: architect ? cleared === undefined : null, resolvedByRunId: cleared?.runId ?? null,
    };
  });

  const approvals = byTime(rows(all.approvals), (r) => r.created_at)
    .map((r) => {
      const payload = parse(r.payload_json);
      return {
        requestId: r.id, kind: r.kind, requestedDecision: r.requested_decision, highImpact: r.high_impact === 1, status: r.status,
        createdAt: iso(r.created_at), resolvedAt: iso(r.resolved_at), candidateId: r.candidate_id, candidateDigest: r.candidate_digest, requirementsDigest: r.snapshot_digest,
        summary: isRecord(payload) ? str(payload.summary) : null, evidence: evidenceRefs(isRecord(payload) ? payload.evidence : null),
      };
    });
  const decisions = rows(all.decisions)
    .map((d) => {
      const p = parse(d.principal_json);
      return {
        at: iso(d.created_at), requestId: d.request_id, phase: d.phase, verdict: d.verdict === "approve" || d.verdict === "reject" ? d.verdict : null,
        outcome: d.outcome, rejectCode: d.reject_code, rejectDetail: d.reject_detail,
        by: isRecord(p) && str(p.kind) ? actors.label(p.kind, p.id) : "unauthenticated", assurance: d.assurance,
      };
    });
  const transitions = rows(all.transitions).map((t) => {
    const colon = t.actor.indexOf(":");
    return { at: iso(t.created_at), from: t.from_state, to: t.to_state, event: t.event, by: actors.label(t.actor.slice(0, colon), t.actor.slice(colon + 1)), reason: t.reason };
  });

  const passed = reviews.at(-1)?.verdict === "pass";
  const unresolved = [
    ...findings.filter((f) => f.severity !== "blocking").map((f) => `Non-blocking finding ${f.findingId} on ${f.candidateId} was not required to be corrected.`),
    ...(passed ? [] : findings.filter((f) => f.raisedBy === "reviewer" && f.severity === "blocking" && f.candidateId === a.currentCandidateId).map((f) => `Blocking finding ${f.findingId} on the current candidate ${f.candidateId} is open.`)),
    ...findings.filter((f) => f.outstanding).map((f) => `Architect finding ${f.findingId}, raised on ${f.candidateId}, is outstanding: ${f.description}`),
    ...(assessments.at(-1)?.results ?? []).filter((r) => r.result === "unmet").map((r) => `Requirement ${r.requirementId} was assessed as unmet.`),
    ...(assessments.at(-1)?.results ?? []).filter((r) => r.result === "unverified").map((r) => `Requirement ${r.requirementId} could not be verified.`),
    ...(implementations.at(-1)?.requirementCoverage ?? []).filter((c) => c.status !== "implemented").map((c) => `Requirement ${c.requirementId} is reported as ${c.status}.`),
    ...runs.filter((r) => r.status === "interrupted" || r.status === "running").map((r) => `Run ${r.id} (${r.step}) is ${r.status}: its outcome is unknown.`),
    ...(a.blockReason ? [`The assignment is ${a.state}: ${a.blockReason}`] : []),
  ];

  return {
    id, title: a.title, state: a.state, createdAt: iso(a.createdAt), updatedAt: iso(a.updatedAt), requirementsDigest: a.snapshotDigest,
    requirementsSnapshotId: a.snapshotId, correctionCycle: a.correctionCycle, maxCorrectionCycles: a.maxCorrectionCycles, runCount: a.runCount,
    blockReason: a.blockReason,
    plan: a.plan ? planOf(a.plan as unknown as Json) : null,
    planHistory: cap(planHistory, "plan history"), runs: cap(runs, "runs"), implementations: cap(implementations, "implementations"),
    reviews: cap(reviews, "reviews"), findings: cap(findings, "findings"), corrections: cap(corrections, "corrections"), assessments: cap(assessments, "assessments"),
    approvals: cap(approvals, "approvals"), decisions: cap(decisions, "decisions"), transitions: cap(transitions, "transitions"), unresolved,
    permissions: cap((all.permissions.get(id) ?? []).map((r) => ({ at: r.at, runId: r.runId, command: r.command, disposition: r.disposition, why: r.why })), "permission requests"),
  };
}
export type AssignmentRecord = ReturnType<typeof assignmentRecord>;

export interface RecordOfProject {
  project: Project;
  requirements: ReturnType<typeof requirementVersions>;
  assignments: AssignmentRecord[];
  securityEvents: Array<{ at: string | null; assignmentId: string | null; type: string; detail: string }>;
  holds: { workspaceHalted: boolean; projectHalt: Json | null; projectPause: Json | null };
  /** Which run belongs to which assignment of this project: the only runs whose execution evidence may be included. */
  runs: Map<string, string>;
}

export function* collect(db: Db, projectId: string, assignmentId: string | undefined, actors: Actors, max: number, truncations: Truncation[]): Steps<RecordOfProject> {
  const project = new ProjectRegistry(db).getProject(projectId);
  if (!project) throw new NexusError("PROJECT_NOT_FOUND", "there is no such project");
  let chosen: Assignment[];
  if (assignmentId === undefined) chosen = listAssignments(db, projectId);
  else {
    const one = getAssignment(db, projectId, assignmentId);
    if (!one) throw new NexusError("ASSIGNMENT_NOT_FOUND", "there is no such assignment in this project");
    chosen = [one];
  }
  const all = yield* tables(db, projectId, assignmentId);
  const assignments: AssignmentRecord[] = [];
  for (const a of newest(chosen, max, "assignments", truncations)) {
    assignments.push(assignmentRecord(db, all, a, actors, max, truncations));
    yield;
  }
  const ids = new Set(chosen.map((a) => a.id));
  const securityEvents: RecordOfProject["securityEvents"] = [];
  for (const row of db.prepare("SELECT assignment_id, type, detail_json, created_at FROM security_events WHERE project_id=? ORDER BY seq").iterate(projectId)) {
    const e = row as { assignment_id: string | null; type: string; detail_json: string; created_at: string };
    yield;
    if (assignmentId !== undefined && (e.assignment_id === null || !ids.has(e.assignment_id))) continue;
    const detail = parse(e.detail_json);
    if (isRecord(detail) && isRecord(detail.principal)) detail.principal = actors.label(detail.principal.kind, detail.principal.id);
    securityEvents.push({ at: iso(e.created_at), assignmentId: e.assignment_id, type: e.type, detail: JSON.stringify(detail) });
  }
  const hold = (key: string): Json | null => {
    const v = parse(getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", key)?.value ?? null);
    return isRecord(v) ? { at: iso(v.at), by: actors.label("owner", v.by), ...(typeof v.reason === "string" ? { reason: v.reason } : {}) } : null;
  };
  const runs = new Map(allRows<{ id: string; assignment_id: string }>(db, "SELECT id, assignment_id FROM agent_runs WHERE project_id=?", projectId).map((r) => [r.id, r.assignment_id] as const));
  return {
    project, requirements: newest(requirementVersions(db, projectId, chosen), max, "requirement versions", truncations), assignments,
    securityEvents: newest(securityEvents, max, "security events", truncations),
    // Only the fact of a workspace-wide halt: its reason is in the history of each assignment it halted, as the engine wrote it.
    holds: { workspaceHalted: getRow(db, "SELECT 1 AS x FROM meta WHERE key='halted'") !== undefined, projectHalt: hold(`project_halt:${projectId}`), projectPause: hold(`project_pause:${projectId}`) },
    runs,
  };
}
