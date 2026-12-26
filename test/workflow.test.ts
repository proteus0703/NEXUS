import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STATES, EVENTS, nextState, isTerminal, isAgentStep, ownerInitiated,
  type State, type Event,
} from "../src/workflow.ts";

// Independent statement of every authorised transition (event -> [from, to] pairs).
// "RESUME_STATE" is resolved from the context (suspendedFrom / retryState).
const AUTHORISED: Record<string, Array<[State, State | "SUSPENDED_FROM" | "RETRY_STATE" | "SAME"]>> = {
  START: [["ASSIGNED", "ARCHITECTURE_ASSESSMENT"]],
  ARCHITECTURE_COMPLETED: [["ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL"]],
  REQUIREMENTS_APPROVED: [["REQUIREMENTS_APPROVAL", "IMPLEMENTATION"]],
  IMPLEMENTATION_COMPLETED: [["IMPLEMENTATION", "VERIFICATION_BRIEFING"]],
  REVIEW_BRIEFED: [["VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW"]],
  REVIEW_PASSED: [["INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]],
  REVIEW_FAILED: [["INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]],
  CORRECTION_LIMIT_REACHED: [["ARCHITECT_ASSESSMENT", "BLOCKED"]],
  // Delivery corrective delta: wrong delivery instructions go back for correction.
  DELIVERY_REJECTED: [["ARCHITECT_ASSESSMENT", "CORRECTION"]],
  // Orchestration correction: a failed assessment is corrected, by itself within the limit or when the owner sends it.
  ASSESSMENT_CORRECTION: [["ARCHITECT_ASSESSMENT", "CORRECTION"]],
  ASSESSMENT_SENT_TO_CORRECTION: [["BLOCKED", "CORRECTION"]],
  // Delegated permissions (NXR-2): what waits is decided between runs; what is beyond the delegation goes to the owner.
  DECISIONS_REQUESTED: [["IMPLEMENTATION", "DELEGATION_DECISION"], ["CORRECTION", "DELEGATION_DECISION"]],
  DECISIONS_GRANTED: [["DELEGATION_DECISION", "CORRECTION"]],
  DECISIONS_CLOSED: [["DELEGATION_DECISION", "VERIFICATION_BRIEFING"]],
  DECISIONS_ESCALATED: [["IMPLEMENTATION", "BLOCKED"], ["CORRECTION", "BLOCKED"], ["DELEGATION_DECISION", "BLOCKED"]],
  DECISIONS_OWNER_GRANTED: [["BLOCKED", "CORRECTION"]],
  CORRECTION_COMPLETED: [["CORRECTION", "VERIFICATION_BRIEFING"]],
  // Configurable execution limits: an unfinished step is looked at, repeated rejections ask the owner, and only the owner reopens.
  LIMIT_REVIEW_REQUESTED: [["IMPLEMENTATION", "CONTINUATION_DECISION"], ["CORRECTION", "CONTINUATION_DECISION"]],
  IMPLEMENTATION_CONTINUED: [["CONTINUATION_DECISION", "IMPLEMENTATION"]],
  CORRECTION_CONTINUED: [["CONTINUATION_DECISION", "CORRECTION"]],
  NO_PROGRESS: [["ARCHITECT_ASSESSMENT", "BLOCKED"]],
  LIMIT_RECOVERED: [["FAILED", "BLOCKED"]],
  FINISHED_WORK_ADOPTED: [["BLOCKED", "RETRY_STATE"]],
  ASSESSMENT_PASSED: [["ARCHITECT_ASSESSMENT", "AWAITING_OWNER_APPROVAL"]],
  ASSESSMENT_FAILED: [["ARCHITECT_ASSESSMENT", "BLOCKED"]],
  OWNER_ACCEPTED: [["AWAITING_OWNER_APPROVAL", "ACCEPTED"]],
  OWNER_REJECTED: [
    ["REQUIREMENTS_APPROVAL", "REJECTED"], ["AWAITING_OWNER_APPROVAL", "REJECTED"],
    ["BLOCKED", "REJECTED"], ["INTERRUPTED", "REJECTED"],
    ["PAUSED", "REJECTED"], ["HALTED", "REJECTED"], // declining the recovery decision about an interrupted run
  ],
  OWNER_ABANDONED: ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION", "BLOCKED", "PAUSED"]
    .map((s) => [s as State, "REJECTED"] as [State, State]),
  AGENT_BLOCKED: ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION"]
    .map((s) => [s as State, "BLOCKED"] as [State, State]),
  OUTPUT_INVALID: ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION"]
    .map((s) => [s as State, "BLOCKED"] as [State, State]),
  AGENT_FAILED: ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION"]
    .map((s) => [s as State, "FAILED"] as [State, State]),
  BOUND_EXCEEDED: ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION", "BLOCKED", "INTERRUPTED"]
    .map((s) => [s as State, "FAILED"] as [State, State]),
  INTERRUPT_DETECTED: ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION"]
    .map((s) => [s as State, "INTERRUPTED"] as [State, State]),
  PAUSE: ["ASSIGNED", "ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION", "AWAITING_OWNER_APPROVAL"]
    .map((s) => [s as State, "PAUSED"] as [State, State]),
  RESUME: [["PAUSED", "SUSPENDED_FROM"]],
  HALT: ["ASSIGNED", "ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION", "AWAITING_OWNER_APPROVAL", "PAUSED", "BLOCKED", "INTERRUPTED"]
    .map((s) => [s as State, "HALTED"] as [State, State]),
  CLEAR_HALT: [["HALTED", "SUSPENDED_FROM"]],
  RECOVER_RETRY: [["INTERRUPTED", "RETRY_STATE"]],
  UNBLOCK_RETRY: [["BLOCKED", "RETRY_STATE"]],
  AUTO_RESUME: [["INTERRUPTED", "RETRY_STATE"]],
  AUTO_RETRY: [["BLOCKED", "RETRY_STATE"]],
  EXTEND_CORRECTION_LIMIT: [["BLOCKED", "CORRECTION"]],
  SUSPENDED_RUN_INTERRUPTED: [["PAUSED", "SAME"], ["HALTED", "SAME"]],
  RECOVERY_ACKNOWLEDGED: [["PAUSED", "SAME"], ["HALTED", "SAME"]],
  // The owner changes what is required: a plan there was is void. A pause stays, and so does an assignment not yet started.
  REQUIREMENTS_REVISED: [
    ["ASSIGNED", "SAME"], ["PAUSED", "SAME"],
    ["REQUIREMENTS_APPROVAL", "ARCHITECTURE_ASSESSMENT"], ["AWAITING_OWNER_APPROVAL", "ARCHITECTURE_ASSESSMENT"], ["BLOCKED", "ARCHITECTURE_ASSESSMENT"],
  ],
};

const CTX = { suspendedFrom: "IMPLEMENTATION" as State, retryState: "INDEPENDENT_REVIEW" as State };

test("the declared event list matches the authorised table", () => {
  assert.deepEqual([...EVENTS].sort(), Object.keys(AUTHORISED).sort());
});

test("all required states exist", () => {
  for (const s of ["ASSIGNED", "ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL", "IMPLEMENTATION",
    "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "AWAITING_OWNER_APPROVAL", "ACCEPTED",
    "PAUSED", "BLOCKED", "FAILED", "INTERRUPTED", "HALTED", "REJECTED"]) {
    assert.ok((STATES as readonly string[]).includes(s), s);
  }
});

test("every (state, event) pair is allowed exactly when authorised", () => {
  let allowed = 0, denied = 0;
  for (const state of STATES) {
    for (const event of EVENTS) {
      const hit = AUTHORISED[event]!.find(([from]) => from === state);
      const result = nextState(state, event, CTX);
      if (hit) {
        const expected = hit[1] === "SUSPENDED_FROM" ? CTX.suspendedFrom
          : hit[1] === "RETRY_STATE" ? CTX.retryState : hit[1] === "SAME" ? state : hit[1];
        assert.deepEqual(result, { ok: true, to: expected }, `${state} --${event}-->`);
        allowed++;
      } else {
        assert.equal(result.ok, false, `${state} --${event}--> must be rejected`);
        denied++;
      }
    }
  }
  assert.ok(allowed > 40 && denied > 200, `allowed=${allowed} denied=${denied}`);
});

test("terminal states have no outgoing transitions", () => {
  for (const state of ["ACCEPTED", "REJECTED", "FAILED"] as State[]) {
    assert.ok(isTerminal(state));
    // The one way out of any of them: the owner reopens an assignment that a limit ended (the engine checks that it was a limit).
    for (const e of EVENTS) assert.equal(nextState(state, e, CTX).ok, state === "FAILED" && e === "LIMIT_RECOVERED", `${state} ${e}`);
  }
  assert.ok(ownerInitiated("LIMIT_RECOVERED"));
});

test("ACCEPTED is reachable only through an owner-initiated event", () => {
  const into: Event[] = [];
  for (const s of STATES) for (const e of EVENTS) {
    const r = nextState(s, e, { suspendedFrom: "ACCEPTED" as State, retryState: "ACCEPTED" as State });
    if (r.ok && r.to === "ACCEPTED" && s !== "ACCEPTED") into.push(e);
  }
  assert.ok(into.length > 0);
  for (const e of into) assert.ok(ownerInitiated(e), `${e} reaches ACCEPTED but is not owner-initiated`);
  assert.deepEqual([...new Set(into)], ["OWNER_ACCEPTED"]);
});

test("REQUIREMENTS_APPROVED, OWNER_ACCEPTED and all control events are owner-initiated; agent outcomes are not", () => {
  for (const e of ["REQUIREMENTS_APPROVED", "OWNER_ACCEPTED", "OWNER_REJECTED", "PAUSE", "RESUME", "HALT",
    "CLEAR_HALT", "RECOVER_RETRY", "UNBLOCK_RETRY", "EXTEND_CORRECTION_LIMIT"] as Event[]) {
    assert.ok(ownerInitiated(e), e);
  }
  for (const e of ["REVIEW_PASSED", "ASSESSMENT_PASSED", "IMPLEMENTATION_COMPLETED", "AGENT_FAILED"] as Event[]) {
    assert.equal(ownerInitiated(e), false, e);
  }
});

test("there is no path from implementation to owner approval that skips independent review", () => {
  // Reachability over agent/engine events only, forbidding the review-passed edge.
  const seen = new Set<State>(["IMPLEMENTATION"]);
  const queue: State[] = ["IMPLEMENTATION"];
  while (queue.length) {
    const s = queue.shift()!;
    for (const e of EVENTS) {
      if (ownerInitiated(e) || e === "REVIEW_PASSED" || e === "REVIEW_FAILED") continue;
      const r = nextState(s, e, CTX);
      if (r.ok && !seen.has(r.to)) { seen.add(r.to); queue.push(r.to); }
    }
  }
  assert.equal(seen.has("AWAITING_OWNER_APPROVAL"), false);
  assert.equal(seen.has("ARCHITECT_ASSESSMENT"), false);
});

test("resume events refuse a missing or non-resumable target state", () => {
  assert.equal(nextState("PAUSED", "RESUME", {}).ok, false);
  assert.equal(nextState("PAUSED", "RESUME", { suspendedFrom: "ACCEPTED" }).ok, false);
  assert.equal(nextState("PAUSED", "RESUME", { suspendedFrom: "PAUSED" }).ok, false);
  assert.equal(nextState("HALTED", "CLEAR_HALT", { suspendedFrom: "HALTED" }).ok, false);
  assert.equal(nextState("BLOCKED", "UNBLOCK_RETRY", { retryState: "ASSIGNED" }).ok, false);
  assert.equal(nextState("BLOCKED", "UNBLOCK_RETRY", { retryState: "IMPLEMENTATION" }).ok, true);
});

test("agent-step classification", () => {
  for (const s of ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "CORRECTION", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION"] as State[]) {
    assert.ok(isAgentStep(s), s);
  }
  for (const s of ["ASSIGNED", "REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL", "PAUSED", "BLOCKED"] as State[]) {
    assert.equal(isAgentStep(s), false, s);
  }
});
