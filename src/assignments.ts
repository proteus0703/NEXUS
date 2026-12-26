import { DEFAULT_CORRECTION_CYCLES, defaultedCorrections, effectivePolicy, type StoredLimits } from "./policy.ts";
import type { Db } from "./db.ts";
import { allRows, getRow, withTransaction } from "./db.ts";
import type { ImplementationAssignment } from "./documents.ts";
import { NexusError } from "./errors.ts";
import { nextState, ownerInitiated, type Event, type State } from "./workflow.ts";
import type { Snapshot } from "./registry.ts";

/** "launcher-key": nobody signed in; whoever had the launcher's key asked for work to be halted, which is all it allows. */
export type Assurance = "synthetic" | "authenticated" | "launcher-key";
/** Who the record names for such a halt. */
export const STOP_ONLY_ID = "halt-without-sign-in";
/** Who caused a transition. Only the broker/engine construct these; agents have no way to. */
export interface Actor { kind: "owner" | "engine"; id: string; assurance?: Assurance }

export interface AgentBindings { architect: string; implementer: string; reviewer: string }
export interface Assignment {
  id: string; projectId: string; title: string; snapshotId: string; snapshotDigest: string;
  state: State; suspendedFrom: State | null; pausedBeforeHalt: boolean;
  /** Set while a run was interrupted during a pause or halt and the owner has not yet decided what to do about it. */
  interruptedRunId: string | null; retryState: State | null; blockReason: string | null;
  correctionCycle: number; maxCorrectionCycles: number | null; runCount: number;
  agents: AgentBindings; plan: ImplementationAssignment | null; currentCandidateId: string | null;
  createdAt: string; updatedAt: string;
}
export interface TransitionRow { seq: number; from: State; to: State; event: Event; actor: string; reason: string | null; at: string }

interface AssignmentRow {
  id: string; project_id: string; title: string; snapshot_id: string; snapshot_digest: string; state: State;
  suspended_from: State | null; paused_before_halt: number; interrupted_run_id: string | null; retry_state: State | null; block_reason: string | null;
  correction_cycle: number; max_correction_cycles: number; run_count: number;
  agents_json: string; plan_json: string | null; current_candidate_id: string | null; created_at: string; updated_at: string;
}
const toAssignment = (r: AssignmentRow): Assignment => ({
  id: r.id, projectId: r.project_id, title: r.title, snapshotId: r.snapshot_id, snapshotDigest: r.snapshot_digest,
  state: r.state, suspendedFrom: r.suspended_from, pausedBeforeHalt: r.paused_before_halt === 1, interruptedRunId: r.interrupted_run_id, retryState: r.retry_state, blockReason: r.block_reason,
  correctionCycle: r.correction_cycle, maxCorrectionCycles: r.max_correction_cycles, runCount: r.run_count,
  agents: JSON.parse(r.agents_json) as AgentBindings, plan: r.plan_json ? (JSON.parse(r.plan_json) as ImplementationAssignment) : null,
  currentCandidateId: r.current_candidate_id, createdAt: r.created_at, updatedAt: r.updated_at,
});

/**
 * What the number stored on an assignment counts for under the project's policy. With no limit it is none. With the default it never
 * takes the assignment below that: it may have been stored while there was no limit, or raised since by the owner's extension.
 */
function correctionLimit(db: Db, projectId: string): (stored: number) => number | null {
  const row = getRow<{ config_json: string }>(db, "SELECT config_json FROM projects WHERE id=?", projectId);
  const project = row && { id: projectId, config: JSON.parse(row.config_json) as StoredLimits };
  if (!project || effectivePolicy(db, project).maxCorrectionCycles === null) return () => null;
  return defaultedCorrections(db, project) ? (stored) => Math.max(stored, DEFAULT_CORRECTION_CYCLES) : (stored) => stored;
}
const withLimit = (a: Assignment, limit: (stored: number) => number | null): Assignment => ({ ...a, maxCorrectionCycles: limit(a.maxCorrectionCycles!) });
const limitReached = (a: Assignment): boolean => a.maxCorrectionCycles !== null && a.correctionCycle >= a.maxCorrectionCycles;

export function getAssignment(db: Db, projectId: string, id: string): Assignment | null {
  const r = getRow<AssignmentRow>(db, "SELECT * FROM assignments WHERE project_id=? AND id=?", projectId, id);
  return r ? withLimit(toAssignment(r), correctionLimit(db, projectId)) : null;
}

/** Read-only: a project's assignments in creation order. */
export function listAssignments(db: Db, projectId: string): Assignment[] {
  const rows = allRows<AssignmentRow>(db, "SELECT * FROM assignments WHERE project_id=? ORDER BY created_at, rowid", projectId);
  const limit = correctionLimit(db, projectId); // once: it is the project's
  return rows.map((r) => withLimit(toAssignment(r), limit));
}

export function createAssignment(db: Db, now: () => string, input: {
  projectId: string; snapshot: Snapshot; title: string; agents: AgentBindings; maxCorrectionCycles: number;
}): Assignment {
  const bound = (k: keyof AgentBindings): boolean => {
    const v: unknown = input.agents?.[k]; // untrusted at runtime even though typed
    return typeof v === "string" && v.trim() !== "";
  };
  if (typeof input.agents !== "object" || !(["architect", "implementer", "reviewer"] as const).every(bound)) {
    throw new NexusError("INVALID_INPUT", "architect, implementer and reviewer must each be bound to a non-empty agent id");
  }
  const { architect, implementer, reviewer } = input.agents;
  if (new Set([architect, implementer, reviewer]).size !== 3) {
    throw new NexusError("ROLE_INDEPENDENCE", "architect, implementer and reviewer must be three different agents");
  }
  if (typeof input.title !== "string" || input.title.trim() === "") throw new NexusError("INVALID_INPUT", "assignment title is required");
  return withTransaction(db, () => {
    const snap = getRow<{ digest: string }>(db, "SELECT digest FROM requirement_snapshots WHERE project_id=? AND id=?", input.projectId, input.snapshot.id);
    if (!snap || snap.digest !== input.snapshot.digest) throw new NexusError("SNAPSHOT_NOT_FOUND", "snapshot does not belong to this project");
    const n = (getRow<{ c: number }>(db, "SELECT count(*) c FROM assignments WHERE project_id=?", input.projectId)?.c ?? 0) + 1;
    const id = `A-${n}`;
    const t = now();
    db.prepare(`INSERT INTO assignments(id,project_id,title,snapshot_id,snapshot_digest,state,max_correction_cycles,agents_json,created_at,updated_at)
      VALUES(?,?,?,?,?,'ASSIGNED',?,?,?,?)`).run(id, input.projectId, input.title, input.snapshot.id, snap.digest, input.maxCorrectionCycles, JSON.stringify(input.agents), t, t);
    return getAssignment(db, input.projectId, id)!;
  });
}

const BLOCKING_EVENTS: Event[] = ["AGENT_BLOCKED", "OUTPUT_INVALID", "INTERRUPT_DETECTED", "CORRECTION_LIMIT_REACHED", "ASSESSMENT_FAILED", "DECISIONS_ESCALATED", "NO_PROGRESS"];
/** Each starts a correction cycle, so none is allowed once the limit is reached. */
const CORRECTING_EVENTS: readonly Event[] = ["DELIVERY_REJECTED", "ASSESSMENT_CORRECTION", "ASSESSMENT_SENT_TO_CORRECTION"];

export function applyTransition(db: Db, now: () => string, input: {
  projectId: string; assignmentId: string; event: Event; actor: Actor; reason?: string; blockReason?: string;
  /** Required with SUSPENDED_RUN_INTERRUPTED: the run that was in flight. */
  interruptedRunId?: string;
  /** Required with LIMIT_RECOVERED: the step the limit ended. */
  retryState?: State;
}): Assignment {
  const { projectId, assignmentId, event, actor } = input;
  return withTransaction(db, () => {
    const cur = getAssignment(db, projectId, assignmentId);
    if (!cur) throw new NexusError("ASSIGNMENT_NOT_FOUND", `assignment ${assignmentId} not found in project ${projectId}`);

    const wantsOwner = ownerInitiated(event);
    if ((actor.kind !== "owner" && actor.kind !== "engine") || (wantsOwner && actor.kind !== "owner") || (!wantsOwner && actor.kind !== "engine")) {
      throw new NexusError("ACTOR_NOT_PERMITTED", `${String((actor as { kind?: unknown }).kind)} may not cause ${event}`);
    }
    const res = nextState(cur.state, event, { suspendedFrom: cur.suspendedFrom, pausedBeforeHalt: cur.pausedBeforeHalt, retryState: input.retryState ?? cur.retryState });
    if (!res.ok) throw new NexusError("ILLEGAL_TRANSITION", res.reason, { from: cur.state, event });

    // A run was interrupted during the pause or halt: lifting it would silently repeat that run, so the owner must decide first.
    if ((event === "RESUME" || event === "CLEAR_HALT") && cur.interruptedRunId) {
      throw new NexusError("RECOVERY_DECISION_REQUIRED", `run ${cur.interruptedRunId} was interrupted; the owner must make a recovery decision before ${event}`, { runId: cur.interruptedRunId });
    }
    if (event === "SUSPENDED_RUN_INTERRUPTED" && (!input.interruptedRunId || cur.interruptedRunId)) {
      throw new NexusError("INVALID_INPUT", "SUSPENDED_RUN_INTERRUPTED needs exactly one interrupted run id");
    }
    // Rejecting from a suspension is only the owner's answer to an interrupted-run decision; there is nothing else to reject there.
    if (event === "OWNER_REJECTED" && (cur.state === "PAUSED" || cur.state === "HALTED") && !cur.interruptedRunId) {
      throw new NexusError("ILLEGAL_TRANSITION", `${cur.state} can only be rejected while an interrupted run awaits a decision`, { from: cur.state, event });
    }
    if (event === "RECOVERY_ACKNOWLEDGED" && !cur.interruptedRunId) throw new NexusError("ILLEGAL_TRANSITION", "there is no interrupted run to acknowledge", { from: cur.state, event });
    if (CORRECTING_EVENTS.includes(event) && limitReached(cur)) throw new NexusError("CORRECTION_LIMIT", `correction limit reached; ${event} is not allowed`);
    if (event === "CORRECTION_LIMIT_REACHED" && !limitReached(cur)) throw new NexusError("CORRECTION_LIMIT", "correction budget remains; limit event not allowed");
    if (BLOCKING_EVENTS.includes(event) && !input.blockReason) throw new NexusError("INVALID_INPUT", `${event} requires a blockReason`);

    let pausedBeforeHalt = cur.pausedBeforeHalt;
    let interruptedRunId = cur.interruptedRunId;
    let { suspendedFrom, retryState, blockReason, correctionCycle } = cur;
    // The column as it is: `cur` says null where the project sets no limit now.
    let maxCorrectionCycles = getRow<{ m: number }>(db, "SELECT max_correction_cycles m FROM assignments WHERE project_id=? AND id=?", projectId, assignmentId)!.m;
    switch (event) {
      case "PAUSE": suspendedFrom = cur.state; break;
      case "HALT": pausedBeforeHalt = cur.state === "PAUSED"; suspendedFrom = pausedBeforeHalt ? cur.suspendedFrom : cur.state; break;
      case "CLEAR_HALT": if (cur.pausedBeforeHalt) { pausedBeforeHalt = false; } else { suspendedFrom = null; } break;
      case "RESUME": suspendedFrom = null; break;
      case "SUSPENDED_RUN_INTERRUPTED": interruptedRunId = input.interruptedRunId ?? null; break;
      case "RECOVERY_ACKNOWLEDGED": interruptedRunId = null; break;
      case "LIMIT_RECOVERED": retryState = input.retryState ?? null; blockReason = input.blockReason ?? null; break;
      case "FINISHED_WORK_ADOPTED": case "UNBLOCK_RETRY": case "RECOVER_RETRY": case "AUTO_RESUME": case "AUTO_RETRY": retryState = null; blockReason = null; break;
      // One more than the limit in force, or than the cycles already made where a limit came to an assignment that was past it.
      case "EXTEND_CORRECTION_LIMIT": maxCorrectionCycles = Math.max(cur.maxCorrectionCycles ?? maxCorrectionCycles, correctionCycle) + 1; correctionCycle += 1; retryState = null; blockReason = null; break;
      // What the owner does not allow is done without: the work goes on to its review.
      case "DECISIONS_ESCALATED": retryState = "INDEPENDENT_REVIEW"; blockReason = input.blockReason ?? null; break;
      case "DECISIONS_OWNER_GRANTED": retryState = null; blockReason = null; break;
      case "DELIVERY_REJECTED": case "ASSESSMENT_CORRECTION": correctionCycle += 1; break;
      case "ASSESSMENT_SENT_TO_CORRECTION": correctionCycle += 1; retryState = null; blockReason = null; break;
      case "REQUIREMENTS_REVISED":
        retryState = null; blockReason = null; correctionCycle = 0;
        if (cur.state === "PAUSED" && suspendedFrom !== "ASSIGNED") suspendedFrom = "ARCHITECTURE_ASSESSMENT";
        break;
      default: if (BLOCKING_EVENTS.includes(event)) { retryState = cur.state; blockReason = input.blockReason ?? null; }
    }
    const t = now();
    db.prepare(`UPDATE assignments SET state=?, suspended_from=?, paused_before_halt=?, interrupted_run_id=?, retry_state=?, block_reason=?, correction_cycle=?, max_correction_cycles=?, updated_at=?
      WHERE project_id=? AND id=?`).run(res.to, suspendedFrom, pausedBeforeHalt ? 1 : 0, interruptedRunId, retryState, blockReason, correctionCycle, maxCorrectionCycles, t, projectId, assignmentId);
    db.prepare(`INSERT INTO transitions(project_id,assignment_id,from_state,to_state,event,actor,reason,created_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(projectId, assignmentId, cur.state, res.to, event, `${actor.kind}:${actor.id}`, input.reason ?? input.blockReason ?? null, t);
    return getAssignment(db, projectId, assignmentId)!;
  });
}

const PATCHABLE = { plan: "plan_json", currentCandidateId: "current_candidate_id", runCount: "run_count", maxCorrectionCycles: "max_correction_cycles" } as const;

/** Updates bookkeeping columns only. The workflow state can never be changed here. */
export function patchAssignment(db: Db, now: () => string, projectId: string, id: string,
  patch: Partial<{ plan: ImplementationAssignment; currentCandidateId: string; runCount: number; maxCorrectionCycles: number }>): Assignment {
  for (const k of Object.keys(patch)) if (!Object.hasOwn(PATCHABLE, k)) throw new NexusError("INVALID_INPUT", `field ${k} cannot be patched`);
  return withTransaction(db, () => {
    if (!getAssignment(db, projectId, id)) throw new NexusError("ASSIGNMENT_NOT_FOUND", `assignment ${id} not found`);
    const sets: Array<[column: string, value: string | number]> = [];
    if (patch.plan !== undefined) sets.push([PATCHABLE.plan, JSON.stringify(patch.plan)]);
    if (patch.currentCandidateId !== undefined) sets.push([PATCHABLE.currentCandidateId, patch.currentCandidateId]);
    if (patch.runCount !== undefined) sets.push([PATCHABLE.runCount, patch.runCount]);
    if (patch.maxCorrectionCycles !== undefined) sets.push([PATCHABLE.maxCorrectionCycles, patch.maxCorrectionCycles]);
    for (const [col, value] of sets) {
      db.prepare(`UPDATE assignments SET ${col}=?, updated_at=? WHERE project_id=? AND id=?`).run(value, now(), projectId, id);
    }
    return getAssignment(db, projectId, id)!;
  });
}

/** Binds an assignment to another snapshot. What was planned and built against the one before is no longer its plan or its candidate. */
export function rebindAssignment(db: Db, now: () => string, projectId: string, id: string, snapshot: Snapshot): void {
  db.prepare("UPDATE assignments SET snapshot_id=?, snapshot_digest=?, plan_json=NULL, current_candidate_id=NULL, updated_at=? WHERE project_id=? AND id=?")
    .run(snapshot.id, snapshot.digest, now(), projectId, id);
}

export function retitleAssignment(db: Db, now: () => string, projectId: string, id: string, title: string): void {
  if (typeof title !== "string" || title.trim() === "" || title.length > 200) throw new NexusError("INVALID_INPUT", "assignment title is required and at most 200 characters");
  db.prepare("UPDATE assignments SET title=?, updated_at=? WHERE project_id=? AND id=?").run(title.trim(), now(), projectId, id);
}

export function listTransitions(db: Db, projectId: string, assignmentId: string): TransitionRow[] {
  interface Row { seq: number; from_state: State; to_state: State; event: Event; actor: string; reason: string | null; created_at: string }
  return allRows<Row>(db, "SELECT * FROM transitions WHERE project_id=? AND assignment_id=? ORDER BY seq", projectId, assignmentId)
    .map((r) => ({ seq: r.seq, from: r.from_state, to: r.to_state, event: r.event, actor: r.actor, reason: r.reason, at: r.created_at }));
}
