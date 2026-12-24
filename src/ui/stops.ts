/**
 * Why an assignment is not going on, and what the owner can do about it (NEXUS-08). Read from the engine's record only;
 * nothing here decides anything. More than one line can be true at once: a halt, and a run that has not ended yet.
 */
import type { Engine } from "../engine.ts";
import { isTerminal } from "../workflow.ts";
import type { StopView } from "./model.ts";

type History = NonNullable<ReturnType<Engine["history"]>>;

/** How the engine names what asked a run to stop, in words. */
const ASKED: Record<string, string> = {
  paused: "you paused the assignment", halted: "you halted all work", "project halted": "you halted the project",
  "project paused": "you paused the project", "NEXUS is stopping": "NEXUS was stopping", "time limit": "its time limit had passed",
};

/** `recovery`: why NEXUS did not take the work up again by itself (requirement B5), as it recorded it. */
export function stopViews(engine: Engine, h: History, unrecovered: boolean, recovery: { at: string; why: string } | null = null): StopView[] {
  const a = h.assignment;
  const out: StopView[] = [];
  const add = (what: string, next: string, at: string | null = null) => out.push({ what, next, at });
  const last = h.runs.at(-1);
  if (!isTerminal(a.state)) {
    const halt = engine.haltInfo();
    const projectHalt = engine.projectHaltInfo(a.projectId);
    const projectPause = engine.projectPauseInfo(a.projectId);
    if (halt) add(`All work is halted: ${halt.reason}`, "Clear the halt, then resume the assignment. Nothing restarts by itself.", halt.at);
    else if (projectHalt) add(`This project is halted: ${projectHalt.reason}`, "Clear the project's halt to work in it again. Nothing restarts by itself.", projectHalt.at);
    else if (projectPause) add("This project is paused.", "Resume the project to go on.", projectPause.at);
    else if (a.state === "PAUSED") add("This assignment is paused.", "Resume it to go on.");
    if (unrecovered) add("A run was cut off when NEXUS stopped.", "Recover it. Recovery asks you first and repeats nothing by itself.", last?.startedAt ?? null);
    else if (a.state === "INTERRUPTED" || a.interruptedRunId !== null) add("A run was interrupted.", "Answer the question about it. Nothing is repeated by itself.");
    if (a.state === "BLOCKED" && a.blockReason) add(a.blockReason, "Decide whether the step is to be tried again.");
    if (recovery && (a.state === "INTERRUPTED" || a.state === "BLOCKED")) add("Not taken up again by itself.", recovery.why, recovery.at);
  }
  // What became of a run that was asked to stop. A stop is asked at once; that the program ended is a separate fact.
  // A run whose program could not be shown to have ended (and everything it started) is said so first, whatever else is recorded: a stop that
  // "returned", or a run that completed, does not show that nothing is left. Every such run is named, not only the last.
  for (const r of h.runs) {
    const u = r.stop?.unconfirmed;
    if (!u) continue;
    const how = r.stop?.requestedAt ? `NEXUS asked run ${r.id} to stop because ${ASKED[r.stop.reason] ?? r.stop.reason}` : `Run ${r.id} ${r.status === "completed" ? "completed" : "ended"}`;
    add(`${how}. NEXUS could not confirm that its program, and everything it started, has ended: ${u}`, "Treat its program as possibly still running until you have checked.", r.stop?.requestedAt ?? r.startedAt ?? null);
  }
  const stop = last?.stop;
  if (last && stop?.requestedAt && !stop.unconfirmed && last.status !== "completed" && a.state !== "ACCEPTED") {
    const asked = `NEXUS asked run ${last.id} to stop because ${ASKED[stop.reason] ?? stop.reason}`;
    if (stop.returnedAt) add(`${asked}. The run has ended.`, "NEXUS found no remaining processes of it. A program that detached itself may have been missed.", stop.requestedAt);
    else add(`${asked}. It has not reported that it ended.`, "This changes here when it does.", stop.requestedAt);
  }
  if (a.state === "FAILED") {
    add(h.transitions.at(-1)?.reason ?? a.blockReason ?? "The assignment failed.", "The assignment has ended. Create it again once the cause is removed.", a.updatedAt);
  }
  return out;
}
