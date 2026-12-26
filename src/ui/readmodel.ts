/**
 * Read-only view of the engine's persistent record, shaped for the four panels. Nothing here writes.
 * Everything is taken from Engine.history(), the registry and the approval broker; no workflow is implemented here.
 */
import { assignmentText, isAssignmentRequirement } from "../requirements.ts";
import { listTransitions } from "../assignments.ts";
import type { ApprovalRequest } from "../approvals.ts";
import type { Db } from "../db.ts";
import type { Engine } from "../engine.ts";
import { listConnections, readLimits } from "../workspace/config.ts";
import { maxStepMs } from "../steptime.ts";
import { runConfigs } from "../workspace/limits.ts";
import type { Queued } from "../workspace/scheduler.ts";
import { projectSummaries, runConfigView, teamViews } from "./projects.ts";
import { recoveryNote } from "../workspace/auto-recovery.ts";
import { stopViews } from "./stops.ts";
import { deliveryView } from "./delivery.ts";
import { checkGate, isOperational } from "./gate.ts";
import { deriveControls } from "./controls.ts";
import { SYNTHETIC_OWNER_LABEL } from "./confine.ts";
import type {
  AssignmentRequirements,
  ActivityItem, AgentView, ApprovalView, AssignmentCore, AssignmentModel, CandidateView, DecisionView, FindingView, Overview,
  PendingSummary, PlanView, RequestView, Role, RunView, SessionView, SnapshotView, TransitionView, VerdictView, VerificationView,
} from "./model.ts";

export interface ModelContext {
  engine: Engine;
  db: Db;
  /** Keys "project/assignment" of runs launched by this server process that are still in flight. */
  inFlight: ReadonlySet<string>;
  /** Whether the server still holds the second step of the high-impact approval for this request id. */
  confirmable(requestId: string): boolean;
  /** Work waiting for a free slot. */
  queued?(): Queued[];
}

export const PRODUCT = "NEXUS workspace (NEXUS-04A)";
const ROLE_LABEL: Record<Role, string> = { architect: "Architect", implementer: "Implementer", reviewer: "Reviewer" };
/** What answering each kind of request does. Shown with the request; it grants nothing. */
const IMPACT: Record<string, string> = {
  approve_requirements: "Implementation starts against this plan and the frozen requirements.",
  accept_candidate: "High impact. Accepting completes the assignment and needs a second confirmation.",
  retry_step: "The failed step is run again, now, and the work goes on from there. On a provider that is paid for, that is another run.",
  resume_interrupted_step: "The interrupted step is run again, now, and the work goes on from there. On a provider that is paid for, that is another run.",
  acknowledge_interrupted_run: "Records that a run was interrupted. It resumes nothing.",
  extend_correction_limit: "One more correction cycle is allowed, and it starts now.",
};
const roleOfState = (state: string): Role => (state.includes("REVIEW") && state !== "ARCHITECT_ASSESSMENT" ? "reviewer" : state === "IMPLEMENTATION" || state === "CORRECTION" ? "implementer" : "architect");
/** The role whose work the request is about. */
function requestingRole(decision: string, retryState: string | null, suspendedFrom: string | null, state: string): Role {
  if (decision === "approve_requirements" || decision === "accept_candidate") return "architect";
  if (decision === "extend_correction_limit") return retryState === "ARCHITECT_ASSESSMENT" ? "architect" : "reviewer";
  return roleOfState(retryState ?? suspendedFrom ?? state);
}
const STEP_AGENT: Record<string, Role> = { ARCHITECTURE_ASSESSMENT: "architect", ARCHITECT_ASSESSMENT: "architect", IMPLEMENTATION: "implementer", CORRECTION: "implementer", INDEPENDENT_REVIEW: "reviewer", DELEGATION_DECISION: "architect", CONTINUATION_DECISION: "architect", VERIFICATION_BRIEFING: "architect" };
const OUTPUT_LIMIT = 20_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const key = (projectId: string, id: string) => `${projectId}/${id}`;

export function agentViews(engine: Engine): AgentView[] {
  return engine.agentKinds().map((k) => ({ role: k.role, agentId: k.agentId, kind: k.kind, displayName: ROLE_LABEL[k.role], label: `${ROLE_LABEL[k.role]} / ${k.kind}`, config: null }));
}

export function buildOverview(ctx: ModelContext): Overview {
  const { engine } = ctx;
  const queued = ctx.queued ?? (() => []);
  const { projects, usage } = projectSummaries({ engine, db: ctx.db, inFlight: ctx.inFlight, queued });
  const pending: PendingSummary[] = [];
  for (const p of engine.registry.listProjects()) {
    for (const a of engine.listAssignments(p.id)) {
      const req = engine.approvals.openRequest(p.id, a.id);
      if (req) pending.push({ projectId: p.id, projectName: p.name, assignmentId: a.id, assignmentTitle: a.title, requestId: req.id, kind: req.kind, requestedDecision: req.requestedDecision, highImpact: req.highImpact, status: req.status, summary: req.payload.summary, createdAt: req.createdAt, role: requestingRole(req.requestedDecision, a.retryState, a.suspendedFrom, a.state), impact: IMPACT[req.requestedDecision] ?? "" });
    }
  }
  return {
    product: PRODUCT,
    mode: {
      simulatedAgentsOnly: true,
      ...(isOperational(ctx.db)
        ? { syntheticOwner: false, label: "SIGNED-IN OWNER", notice: "Approvals are made by the signed-in owner of this computer. A role works only through the provider chosen for it on its own panel." }
        : { syntheticOwner: true, label: SYNTHETIC_OWNER_LABEL, notice: "Agents are SIMULATED. Approvals are SYNTHETIC and confined to this disposable demonstration environment; they cannot authorise real agent work." }),
    },
    gate: checkGate(engine, ctx.db),
    halted: engine.haltInfo(),
    agents: agentViews(engine),
    projects,
    pending,
    limits: readLimits(ctx.db),
    maxStepMs: maxStepMs(ctx.db),
    usage: { running: usage.running.length, queued: queued().length, runs: usage.runsTotal, units: usage.unitsTotal },
  };
}

function clip(output: unknown): { output: unknown; clipped: boolean } {
  let text: string | undefined;
  try { text = JSON.stringify(output); } catch { text = undefined; }
  if (text === undefined || text.length <= OUTPUT_LIMIT) return { output: output ?? null, clipped: false };
  return { output: { truncatedPreview: text.slice(0, 4000) }, clipped: true };
}

function approvalView(ctx: ModelContext, req: ApprovalRequest): ApprovalView {
  return {
    requestId: req.id, kind: req.kind, requestedDecision: req.requestedDecision, highImpact: req.highImpact, status: req.status,
    summary: req.payload.summary, evidence: req.payload.evidence.map((e) => ({ kind: e.kind, ref: e.ref })), createdAt: req.createdAt, candidateDigest: req.candidateDigest,
    binding: { requestId: req.id, projectId: req.projectId, assignmentId: req.assignmentId, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision },
    stage: req.status === "awaiting_confirmation" ? "confirmation" : "decision",
    confirmable: req.status === "awaiting_confirmation" && ctx.confirmable(req.id),
    recovery: req.requestedDecision === "acknowledge_interrupted_run",
  };
}

const principalId = (p: unknown): string | null => (isRecord(p) ? str(p.id) : null);

/** What an assignment requires, as the owner sees and edits it: its own text, the project's requirements beside it, and every revision. */
export function assignmentRequirements(engine: Engine, db: Db, projectId: string, assignmentId: string): AssignmentRequirements | null {
  const a = engine.get(projectId, assignmentId);
  if (!a) return null;
  const snapshot = (id: string) => engine.registry.getSnapshot(projectId, id)!;
  const changed = listTransitions(db, projectId, assignmentId).flatMap((t) => {
    const ids = t.event === "REQUIREMENTS_REVISED" ? /: (\S+) replaced by (\S+)$/.exec(t.reason ?? "") : null;
    return ids ? [{ was: ids[1]!, now: ids[2]! }] : [];
  });
  const history = changed.length === 0 ? [a.snapshotId] : [changed[0]!.was, ...changed.map((c) => c.now)];
  const refusal = engine.revisionRefusal(a);
  const count = (table: string): number => (db.prepare(`SELECT count(*) c FROM ${table} WHERE project_id=? AND assignment_id=?`).get(projectId, assignmentId) as { c: number }).c;
  return {
    title: a.title, state: a.state, final: refusal?.code === "ASSIGNMENT_FINAL", refusal: refusal?.message ?? null,
    requirements: assignmentText(snapshot(a.snapshotId).requirements),
    projectRequirements: snapshot(a.snapshotId).requirements.filter((r) => !isAssignmentRequirement(r)),
    revisions: history.map((id, i) => {
      const s = snapshot(id);
      return { number: i + 1, snapshotId: id, frozenAt: s.frozenAt, current: id === a.snapshotId, requirements: assignmentText(s.requirements) };
    }),
    work: { runs: count("agent_runs"), candidates: count("candidates") },
  };
}

export function buildAssignmentModel(ctx: ModelContext, projectId: string, assignmentId: string): AssignmentModel | null {
  const { engine } = ctx;
  const h = engine.history(projectId, assignmentId);
  const project = engine.registry.getProject(projectId);
  if (!h || !project) return null;
  const a = h.assignment;
  const snapshotRow = engine.registry.getSnapshot(projectId, a.snapshotId);
  if (!snapshotRow) return null;
  const snapshot: SnapshotView = { id: snapshotRow.id, version: snapshotRow.version, digest: snapshotRow.digest, frozenAt: snapshotRow.frozenAt, requirements: snapshotRow.requirements.map((r) => ({ id: r.id, text: r.text })) };
  const open = engine.approvals.openRequest(projectId, assignmentId);
  const running = ctx.inFlight.has(key(projectId, assignmentId));
  const unrecoveredRun = h.runs.some((r) => r.status === "running");
  const halted = engine.haltInfo();

  const sessions: SessionView[] = h.sessions.map((s) => ({ id: s.id, role: s.role, agentId: s.agentId, adapter: s.adapter, status: s.status, createdAt: s.createdAt }));
  const roleOfSession = new Map(sessions.map((s) => [s.id, s.role] as const));
  const records = runConfigs(ctx.db, h.runs.map((r) => r.id));
  const runs: RunView[] = h.runs.map((r) => {
    const c = clip(r.output);
    return { config: runConfigView(records.get(r.id)), id: r.id, sessionId: r.sessionId, role: roleOfSession.get(r.sessionId) ?? "architect", step: r.step, attempt: r.attempt, cycle: r.cycle, status: r.status, turns: r.turns, error: r.error, output: c.output, outputClipped: c.clipped, startedAt: r.startedAt, endedAt: r.endedAt, ...(r.asked ? { asked: r.asked } : {}) };
  });
  const rawOutput = new Map(h.runs.map((r) => [r.id, r.output] as const));
  const runsOf = (role: Role) => runs.filter((r) => r.role === role);
  const sessionsOf = (role: Role) => sessions.filter((s) => s.role === role);

  const kinds = new Map(engine.agentKinds().map((k) => [k.agentId, k.kind] as const));
  const team = teamViews(ctx.db, projectId, listConnections(ctx.db));
  const agentOf = (role: Role): AgentView => {
    const agentId = a.agents[role];
    const kind = kinds.get(agentId) ?? sessions.find((s) => s.agentId === agentId)?.adapter ?? "unregistered";
    const config = team[role];
    return { role, agentId, kind, displayName: config.modelName, label: `${config.modelName} / ${kind}`, config };
  };

  const candidates: CandidateView[] = h.candidates.map((c) => {
    const report = rawOutput.get(c.runId);
    const changes = isRecord(report) && Array.isArray(report.changes)
      ? report.changes.filter(isRecord).map((x) => ({ path: str(x.path) ?? "", description: str(x.description) ?? "" })) : [];
    return { id: c.id, ordinal: c.ordinal, digest: c.digest, runId: c.runId, createdAt: c.createdAt, current: c.id === a.currentCandidateId, summary: isRecord(report) ? str(report.summary) : null, changes };
  });

  // The reviewer's findings only: the Architect's reasons for a correction are shown as the Architect's (ui/public/conversation.js).
  const reviews = new Set(h.runs.filter((r) => r.step === "INDEPENDENT_REVIEW").map((r) => r.id));
  const findings: FindingView[] = h.findings.filter((f) => reviews.has(f.runId)).map((f) => ({ candidateId: f.candidateId, findingId: f.findingId, severity: f.severity, requirementIds: f.requirementIds, description: f.description }));
  const cited = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord).map((e) => ({ kind: str(e.kind) ?? "", ref: str(e.ref) ?? "" })) : []);
  const verdicts: VerdictView[] = [];
  const verification: VerificationView[] = [];
  for (const r of h.runs) {
    if (r.status !== "completed" || !isRecord(r.output)) continue;
    const o = r.output;
    if (r.step === "INDEPENDENT_REVIEW" && (o.verdict === "pass" || o.verdict === "fail")) {
      verdicts.push({ runId: r.id, candidateId: str(o.candidateId) ?? "", verdict: o.verdict, findingCount: Array.isArray(o.findings) ? o.findings.length : 0, at: r.endedAt ?? r.startedAt });
    }
    if (r.step === "ARCHITECT_ASSESSMENT" && (o.overall === "pass" || o.overall === "fail")) {
      verification.push({
        runId: r.id, candidateId: str(o.candidateId) ?? "", overall: o.overall, at: r.endedAt ?? r.startedAt,
        results: Array.isArray(o.results) ? o.results.filter(isRecord).map((x) => ({ requirementId: str(x.requirementId) ?? "", result: str(x.result) ?? "", evidence: cited(x.evidence) })) : [],
        delivery: isRecord(o.delivery) ? { result: str(o.delivery.result) ?? "", evidence: cited(o.delivery.evidence) } : null,
        ownerDecision: str(o.ownerDecision) ?? null,
      });
    }
  }

  const plan: PlanView | null = a.plan ? { summary: a.plan.summary, tasks: a.plan.tasks.map((t) => ({ id: t.id, description: t.description, requirementIds: t.requirementIds })), workspace: { root: a.plan.workspace.root, allowedPaths: a.plan.workspace.allowedPaths } } : null;

  const transitions: TransitionView[] = h.transitions.map((t) => ({ seq: t.seq, from: t.from, to: t.to, event: t.event, actor: t.actor, reason: t.reason, at: t.at }));
  const requests: RequestView[] = h.requests.map((r) => ({ id: r.id, kind: r.kind, requestedDecision: r.requestedDecision, status: r.status, highImpact: r.highImpact, summary: r.payload.summary, createdAt: r.createdAt, resolvedAt: r.resolvedAt }));
  const decisions: DecisionView[] = h.decisions.map((d) => ({ seq: d.seq, requestId: d.requestId, phase: d.phase, verdict: d.verdict, assurance: d.assurance, outcome: d.outcome, rejectCode: d.rejectCode, rejectDetail: d.rejectDetail, principalId: principalId(d.principal), at: d.at }));
  const securityEvents = h.securityEvents.map((e) => ({ type: e.type, detail: e.detail, at: e.at }));

  const activity: ActivityItem[] = [
    ...transitions.map((t): ActivityItem => ({ at: t.at, source: "transition", text: `${t.from} -> ${t.to} (${t.event}) by ${t.actor}${t.reason ? `: ${t.reason}` : ""}` })),
    ...requests.flatMap((r): ActivityItem[] => [
      { at: r.createdAt, source: "request", text: `Approval requested: ${r.requestedDecision} (${r.kind}${r.highImpact ? ", high impact" : ""})` },
      ...(r.resolvedAt ? [{ at: r.resolvedAt, source: "request" as const, text: `Request ${r.requestedDecision} ${r.status}` }] : []),
    ]),
    ...h.runs.flatMap((r): ActivityItem[] => [
      { at: r.startedAt, source: "run", text: `Run ${r.id} started: ${r.step} attempt ${r.attempt}` },
      ...(r.endedAt ? [{ at: r.endedAt, source: "run" as const, text: `Run ${r.id} ${r.status}${r.error ? `: ${r.error}` : ""}` }] : []),
    ]),
    ...decisions.map((d): ActivityItem => ({ at: d.at, source: "decision", text: `Decision ${d.phase}${d.verdict ? ` ${d.verdict}` : ""}: ${d.outcome}${d.rejectCode ? ` (${d.rejectCode})` : ""} [${d.assurance}]` })),
    ...securityEvents.map((e): ActivityItem => ({ at: e.at, source: "security", text: `Security event ${e.type}` })),
  ].sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));

  const core: AssignmentCore = {
    id: a.id, projectId: a.projectId, title: a.title, state: a.state, suspendedFrom: a.suspendedFrom, pausedBeforeHalt: a.pausedBeforeHalt, interruptedRunId: a.interruptedRunId,
    retryState: a.retryState, blockReason: a.blockReason, correctionCycle: a.correctionCycle, maxCorrectionCycles: a.maxCorrectionCycles, runCount: a.runCount,
    currentCandidateId: a.currentCandidateId, agents: { ...a.agents }, createdAt: a.createdAt, updatedAt: a.updatedAt, running, unrecoveredRun,
    held: running || unrecoveredRun ? null : engine.heldReason(projectId, assignmentId),
  };

  const finishedWork = engine.completedWork(projectId, assignmentId).map((w) => {
    const role = STEP_AGENT[w.step]!;
    const stopped = halted !== null ? "Clear the halt first." : a.state !== w.step ? "Resume the assignment first." : null;
    const cannot = !w.usable ? (w.why ?? "Its answer cannot be read.") : w.reopens && halted === null ? null : stopped;
    return { runId: w.runId, role, step: w.step, at: w.at, turns: w.turns, usable: w.usable, cannot, cannotRunAgain: stopped, ...(w.refused === undefined ? {} : { refused: w.refused }) };
  });
  const derived = deriveControls({ assignment: a, halted: halted !== null, openRequest: open, unrecoveredRun, running, confirmable: open ? ctx.confirmable(open.id) : false, projectHalted: engine.projectHaltInfo(projectId) !== null, projectPaused: engine.projectPauseInfo(projectId) !== null, abandonable: engine.abandonRefusal(projectId, assignmentId) === null });
  // A step whose finished work is waiting is not run: the engine refuses it until the owner has said which.
  const reopens = finishedWork.some((w) => w.cannot === null && w.cannotRunAgain !== null);
  const controls = finishedWork.length === 0 ? derived : reopens ? { ...derived, step: false, run: false, notes: [...derived.notes, "The finished work can be used as it is, without approving a retry. A retry is only for running the step again."] } : { ...derived, step: false, run: false, notes: [...derived.notes, finishedWork.some((w) => w.refused !== undefined) ? "An answer that was refused would be accepted as NEXUS judges it now. Use it, or run the step again." : "Finished work of a run that was cut off is waiting. Use it, or run the step again."] };

  return {
    project: { id: project.id, name: project.name, workspaceRoot: project.workspaceRoot, config: { ...project.config, ...engine.executionPolicy(projectId) } },
    gate: checkGate(engine, ctx.db, { projectId, id: assignmentId }),
    panels: {
      architect: { agent: agentOf("architect"), instructions: plan, requirements: snapshot, sessions: sessionsOf("architect"), runs: runsOf("architect") },
      implementer: { agent: agentOf("implementer"), sessions: sessionsOf("implementer"), runs: runsOf("implementer"), candidates },
      reviewer: { agent: agentOf("reviewer"), sessions: sessionsOf("reviewer"), runs: runsOf("reviewer"), findings, verdicts, verification, candidates },
      control: {
        assignment: core, halted,
        controls,
        approval: open ? approvalView(ctx, open) : null,
        finishedWork,
        correctable: engine.correctable(projectId, assignmentId),
        recoverable: engine.recoverable(projectId, assignmentId),
        leftovers: engine.leftovers(projectId, assignmentId),
        stops: stopViews(engine, h, unrecoveredRun && !running, recoveryNote(ctx.db, projectId, assignmentId)),
        delivery: deliveryView(engine, ctx.db, projectId, assignmentId),
        snapshot: { id: snapshot.id, version: snapshot.version, digest: snapshot.digest, frozenAt: snapshot.frozenAt, requirementCount: snapshot.requirements.length },
        transitions, requests, decisions, securityEvents, activity,
      },
    },
  };
}

