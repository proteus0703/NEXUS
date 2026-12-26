/**
 * Deterministic assignment state machine (pure; no I/O).
 * Every authorised transition is listed here; anything else is rejected.
 */
export const STATES = [
  "ASSIGNED", "ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL", "IMPLEMENTATION",
  "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION", "AWAITING_OWNER_APPROVAL",
  "ACCEPTED", "PAUSED", "BLOCKED", "FAILED", "INTERRUPTED", "HALTED", "REJECTED",
] as const;
export type State = (typeof STATES)[number];

export const AGENT_STEPS = [
  "ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION",
] as const satisfies readonly State[];

const TERMINAL: readonly State[] = ["ACCEPTED", "REJECTED", "FAILED"];
/** States from which PAUSE is allowed and to which RESUME may return. */
const ACTIVE: readonly State[] = ["ASSIGNED", ...AGENT_STEPS, "REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL"];

export const isTerminal = (s: State): boolean => TERMINAL.includes(s);
export type AgentStep = (typeof AGENT_STEPS)[number];
export const isAgentStep = (s: State): s is AgentStep => (AGENT_STEPS as readonly State[]).includes(s);

/** SAME: the state does not change, but the event is recorded (and may carry a side effect on the assignment). */
type Target = State | "SUSPENDED_FROM" | "RETRY_STATE" | "SAME";
const edges = (froms: readonly State[], to: Target): Array<[State, Target]> => froms.map((f) => [f, to]);

const TABLE = {
  START: edges(["ASSIGNED"], "ARCHITECTURE_ASSESSMENT"),
  ARCHITECTURE_COMPLETED: edges(["ARCHITECTURE_ASSESSMENT"], "REQUIREMENTS_APPROVAL"),
  REQUIREMENTS_APPROVED: edges(["REQUIREMENTS_APPROVAL"], "IMPLEMENTATION"),
  IMPLEMENTATION_COMPLETED: edges(["IMPLEMENTATION"], "VERIFICATION_BRIEFING"),
  /** The Architect has told the Reviewer what to verify. */
  REVIEW_BRIEFED: edges(["VERIFICATION_BRIEFING"], "INDEPENDENT_REVIEW"),
  REVIEW_PASSED: edges(["INDEPENDENT_REVIEW"], "ARCHITECT_ASSESSMENT"),
  /** Every review goes to the Architect, who decides whether anything is to be corrected. */
  REVIEW_FAILED: edges(["INDEPENDENT_REVIEW"], "ARCHITECT_ASSESSMENT"),
  CORRECTION_LIMIT_REACHED: edges(["ARCHITECT_ASSESSMENT"], "BLOCKED"),
  /** The Architect found the delivery instructions wrong: a correction like a failed review's, counted against the same limit. */
  DELIVERY_REJECTED: edges(["ARCHITECT_ASSESSMENT"], "CORRECTION"),
  /** The Architect found requirements unmet: its reasons are corrected like a failed review's, counted against the same limit. */
  ASSESSMENT_CORRECTION: edges(["ARCHITECT_ASSESSMENT"], "CORRECTION"),
  /** The owner sends a blocked assessment's findings to the Implementer. */
  ASSESSMENT_SENT_TO_CORRECTION: edges(["BLOCKED"], "CORRECTION"),
  CORRECTION_COMPLETED: edges(["CORRECTION"], "VERIFICATION_BRIEFING"),
  /** The Implementer's work is done, and permissions it asked for wait for the Architect (NXR-2). */
  DECISIONS_REQUESTED: edges(["IMPLEMENTATION", "CORRECTION"], "DELEGATION_DECISION"),
  /** The Architect allowed some within the delegation: the Implementer continues with them. */
  DECISIONS_GRANTED: edges(["DELEGATION_DECISION"], "CORRECTION"),
  DECISIONS_CLOSED: edges(["DELEGATION_DECISION"], "VERIFICATION_BRIEFING"),
  DECISIONS_ESCALATED: edges(["IMPLEMENTATION", "CORRECTION", "DELEGATION_DECISION"], "BLOCKED"),
  DECISIONS_OWNER_GRANTED: edges(["BLOCKED"], "CORRECTION"),
  /** An incomplete step shows too little progress to be repeated unasked: the Architect looks first. */
  LIMIT_REVIEW_REQUESTED: edges(["IMPLEMENTATION", "CORRECTION"], "CONTINUATION_DECISION"),
  IMPLEMENTATION_CONTINUED: edges(["CONTINUATION_DECISION"], "IMPLEMENTATION"),
  CORRECTION_CONTINUED: edges(["CONTINUATION_DECISION"], "CORRECTION"),
  /** The same requirements keep being rejected: the owner is asked before the correction limit. */
  NO_PROGRESS: edges(["ARCHITECT_ASSESSMENT"], "BLOCKED"),
  /** The owner reopens an assignment that an execution limit ended. */
  LIMIT_RECOVERED: edges(["FAILED"], "BLOCKED"),
  /** The owner takes the finished work of a run of a reopened assignment: the step it waits at is resumed with it. */
  FINISHED_WORK_ADOPTED: edges(["BLOCKED"], "RETRY_STATE"),
  ASSESSMENT_PASSED: edges(["ARCHITECT_ASSESSMENT"], "AWAITING_OWNER_APPROVAL"),
  ASSESSMENT_FAILED: edges(["ARCHITECT_ASSESSMENT"], "BLOCKED"),
  /** The owner changed what is required: a plan there was is void and the Architect plans again. A pause stays, above the Architect's step. */
  REQUIREMENTS_REVISED: [...edges(["ASSIGNED", "PAUSED"], "SAME"), ...edges(["REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL", "BLOCKED"], "ARCHITECTURE_ASSESSMENT")],
  OWNER_ACCEPTED: edges(["AWAITING_OWNER_APPROVAL"], "ACCEPTED"),
  OWNER_REJECTED: edges(["REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL", "BLOCKED", "INTERRUPTED", "PAUSED", "HALTED"], "REJECTED"),
  /** The owner ends work that is paused or blocked and will not be finished (LQ-2): rejected, never accepted or complete. */
  OWNER_ABANDONED: edges([...AGENT_STEPS, "BLOCKED", "PAUSED"], "REJECTED"),
  AGENT_BLOCKED: edges(AGENT_STEPS, "BLOCKED"),
  OUTPUT_INVALID: edges(AGENT_STEPS, "BLOCKED"),
  AGENT_FAILED: edges(AGENT_STEPS, "FAILED"),
  BOUND_EXCEEDED: edges([...AGENT_STEPS, "BLOCKED", "INTERRUPTED"], "FAILED"),
  INTERRUPT_DETECTED: edges(AGENT_STEPS, "INTERRUPTED"),
  PAUSE: edges(ACTIVE, "PAUSED"),
  RESUME: edges(["PAUSED"], "SUSPENDED_FROM"),
  HALT: edges([...ACTIVE, "PAUSED", "BLOCKED", "INTERRUPTED"], "HALTED"),
  CLEAR_HALT: edges(["HALTED"], "SUSPENDED_FROM"),
  RECOVER_RETRY: edges(["INTERRUPTED"], "RETRY_STATE"),
  UNBLOCK_RETRY: edges(["BLOCKED"], "RETRY_STATE"),
  /** NEXUS takes an interrupted step up again by itself (requirement B5): only the engine's own checks lead here (Engine.autoRecover). */
  AUTO_RESUME: edges(["INTERRUPTED"], "RETRY_STATE"),
  /** As above, for a step that stopped because the provider program could not be started. */
  AUTO_RETRY: edges(["BLOCKED"], "RETRY_STATE"),
  EXTEND_CORRECTION_LIMIT: edges(["BLOCKED"], "CORRECTION"),
  /** Recovery found a run that was in flight when the process died while the assignment was paused or halted. */
  SUSPENDED_RUN_INTERRUPTED: edges(["PAUSED", "HALTED"], "SAME"),
  /** The owner has decided what to do about that run. The pause or halt itself stays in place. */
  RECOVERY_ACKNOWLEDGED: edges(["PAUSED", "HALTED"], "SAME"),
} as const;

export type Event = keyof typeof TABLE;
export const EVENTS = Object.keys(TABLE) as Event[];

/** Events that only a human owner may cause. Agents and the engine alone can never produce these. */
const OWNER_EVENTS: readonly Event[] = [
  "REQUIREMENTS_APPROVED", "OWNER_ACCEPTED", "OWNER_REJECTED", "OWNER_ABANDONED", "PAUSE", "RESUME", "HALT", "CLEAR_HALT",
  "RECOVER_RETRY", "UNBLOCK_RETRY", "EXTEND_CORRECTION_LIMIT", "RECOVERY_ACKNOWLEDGED", "REQUIREMENTS_REVISED", "ASSESSMENT_SENT_TO_CORRECTION", "DECISIONS_OWNER_GRANTED", "LIMIT_RECOVERED", "FINISHED_WORK_ADOPTED",
];
export const ownerInitiated = (e: Event): boolean => OWNER_EVENTS.includes(e);

export interface TransitionContext {
  /** State to return to on RESUME / CLEAR_HALT. */
  suspendedFrom?: State | null;
  /** True when the assignment was PAUSED at the moment of HALT; CLEAR_HALT then returns to PAUSED. */
  pausedBeforeHalt?: boolean;
  /** Agent step to retry on UNBLOCK_RETRY / RECOVER_RETRY. */
  retryState?: State | null;
}
export type TransitionResult = { ok: true; to: State } | { ok: false; reason: string };

function validTarget(kind: "SUSPENDED_FROM" | "RETRY_STATE", event: Event, state: State | null | undefined): boolean {
  if (!state) return false;
  if (kind === "RETRY_STATE") return isAgentStep(state);
  if (event === "RESUME") return ACTIVE.includes(state);
  return ACTIVE.includes(state) || state === "BLOCKED" || state === "INTERRUPTED"; // CLEAR_HALT
}

export function nextState(from: State, event: Event, ctx: TransitionContext = {}): TransitionResult {
  const row = TABLE[event];
  if (!row) return { ok: false, reason: `unknown event ${String(event)}` };
  const hit = row.find(([f]) => f === from);
  if (!hit) return { ok: false, reason: `event ${event} is not allowed in state ${from}` };
  const target = hit[1];
  if (target === "SAME") return { ok: true, to: from };
  if (event === "CLEAR_HALT" && ctx.pausedBeforeHalt) {
    return validTarget("SUSPENDED_FROM", "RESUME", ctx.suspendedFrom) ? { ok: true, to: "PAUSED" } : { ok: false, reason: `CLEAR_HALT: no valid state beneath the pause (${String(ctx.suspendedFrom)})` };
  }
  if (target === "SUSPENDED_FROM") {
    return validTarget(target, event, ctx.suspendedFrom)
      ? { ok: true, to: ctx.suspendedFrom as State }
      : { ok: false, reason: `${event}: no valid state to return to (${String(ctx.suspendedFrom)})` };
  }
  if (target === "RETRY_STATE") {
    return validTarget(target, event, ctx.retryState)
      ? { ok: true, to: ctx.retryState as State }
      : { ok: false, reason: `${event}: no valid agent step to retry (${String(ctx.retryState)})` };
  }
  return { ok: true, to: target };
}
