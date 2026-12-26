/**
 * Which controls the UI offers for an assignment. Derived from the engine's own pure transition table (workflow.nextState,
 * ownerInitiated) and the approval broker's open request. Nothing here decides workflow: the engine and the broker still
 * refuse anything illegal, and the UI shows their structured refusals.
 */
import type { ApprovalRequest } from "../approvals.ts";
import type { Assignment } from "../assignments.ts";
import { isAgentStep, nextState, ownerInitiated } from "../workflow.ts";
import type { Controls } from "./model.ts";

export interface ControlInputs {
  assignment: Assignment;
  halted: boolean;
  openRequest: ApprovalRequest | null;
  /** A run row is still marked running. */
  unrecoveredRun: boolean;
  /** A run launched by this server process is in flight. */
  running: boolean;
  /** The server still holds the second step of a high-impact approval for the open request. */
  confirmable: boolean;
  /** The whole project is halted or paused. The engine refuses work in it either way. */
  projectHalted?: boolean;
  projectPaused?: boolean;
  /** The engine would let the owner end it unfinished. */
  abandonable?: boolean;
}

export function deriveControls(i: ControlInputs): Controls {
  const { assignment: a, halted, openRequest: req } = i;
  const ctx = { suspendedFrom: a.suspendedFrom, pausedBeforeHalt: a.pausedBeforeHalt, retryState: a.retryState };
  const allowed = (event: Parameters<typeof nextState>[1]): boolean => nextState(a.state, event, ctx).ok && ownerInitiated(event);
  const notes: string[] = [];
  const held = i.projectHalted === true || i.projectPaused === true;
  const canStep = !halted && !held && isAgentStep(a.state) && !i.running && !i.unrecoveredRun;
  const resume = allowed("RESUME") && a.interruptedRunId === null && !held;
  // The broker refuses any decision on a paused or halted assignment, except the one about its interrupted run.
  const answerable = req !== null && (req.requestedDecision === "acknowledge_interrupted_run" || (a.state !== "PAUSED" && a.state !== "HALTED"));
  const decisionOpen = answerable && req.status === "pending";
  const awaitingConfirmation = answerable && req.status === "awaiting_confirmation";

  if (halted) notes.push("Execution is halted. Only Clear halt is available.");
  if (i.projectHalted) notes.push("This project is halted. Clear the project's halt to work in it again.");
  else if (i.projectPaused) notes.push("This project is paused. Resume the project to continue.");
  if (i.unrecoveredRun && !i.running) notes.push("A run was left unfinished by an earlier process. Recover it before stepping; recovery asks the owner and never repeats work by itself.");
  if (a.interruptedRunId !== null) notes.push("A run was interrupted while this assignment was suspended. Acknowledge it (synthetic owner) before resuming or clearing the halt.");
  if (req !== null && !answerable) notes.push(`The assignment is ${a.state}; the approval broker will refuse this decision until it is lifted.`);
  if (awaitingConfirmation && !i.confirmable) notes.push("The approval step was recorded but this server no longer holds its confirmation step (it restarted in between). The request can only be rejected.");

  return {
    start: !halted && !held && nextState(a.state, "START").ok,
    step: canStep, run: canStep,
    pause: allowed("PAUSE"),
    resume,
    halt: !halted,
    clearHalt: halted || a.state === "HALTED",
    recover: i.unrecoveredRun && !i.running,
    approve: decisionOpen,
    reject: req !== null && (decisionOpen || awaitingConfirmation),
    confirm: awaitingConfirmation && i.confirmable,
    abandon: i.abandonable === true,
    notes,
  };
}
