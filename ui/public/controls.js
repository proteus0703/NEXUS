// @ts-check
// Which controls to offer, at which level. Pure. It only chooses what to show from the server's own answer about what is
// allowed; the server and the engine decide again when a control is used.

/** @typedef {import("../../src/ui/model.js").Controls} Controls */
/** @typedef {"new" | "start" | "run" | "recover" | "resume" | "review"} Primary */
/** @typedef {{ shown: boolean, disabled: boolean }} Offer */

/** States in which an agent has, or can be given, work. */
const RUNNABLE = ["ASSIGNED", "ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "DELEGATION_DECISION", "CONTINUATION_DECISION"];

/**
 * The one assignment-level action worth the owner's next press, or null when there is none.
 * @param {{ hasProject: boolean, hasAssignment: boolean, archived: boolean, pendingDecision: string | null, controls: Controls | null }} s
 * @returns {Primary | null}
 */
export function assignmentPrimary(s) {
  if (!s.hasProject) return null;
  if (!s.hasAssignment) return s.archived ? null : "new";
  const c = s.controls;
  if (!c) return null;
  // A paused assignment's decision is refused until it resumes, except the acknowledgement that resuming itself waits for.
  if (s.pendingDecision !== null && (s.pendingDecision === "acknowledge_interrupted_run" || !c.resume)) return "review";
  if (c.recover) return "recover";
  if (c.resume) return "resume";
  if (c.start) return "start";
  return c.run ? "run" : null;
}

/**
 * The project-level actions, for the toolbar and the activity overview alike.
 * @param {{ archived: boolean, paused: unknown, halt: unknown, assignments: Array<{ state: string, running: boolean, pendingDecision: string | null }> } | undefined} p
 * @param {boolean} globalHalted
 * @returns {Record<"continue" | "pause" | "resume" | "halt" | "clear" | "settings", Offer>}
 */
export function projectActions(p, globalHalted) {
  /** @param {boolean} shown @param {boolean} [disabled] */
  const offer = (shown, disabled = false) => ({ shown, disabled });
  const held = !!p?.paused || !!p?.halt || globalHalted || !!p?.archived;
  const ready = !!p?.assignments.some((a) => RUNNABLE.includes(a.state) && !a.running && a.pendingDecision === null);
  return {
    continue: offer(!!p && !held && ready),
    pause: offer(!!p && !held),
    resume: offer(!!p?.paused && !p.halt, globalHalted),
    halt: offer(!!p && !p.halt && !globalHalted),
    clear: offer(!!p?.halt, globalHalted),
    settings: offer(!!p),
  };
}

/**
 * An assignment's record, only while that assignment is the one selected. While another is loading there is none, so no
 * decision or control drawn from the previous one can be used.
 * @template {{ panels: { control: { assignment: { projectId: string, id: string } } } }} M
 * @param {M | null} model @param {{ projectId: string, assignmentId: string } | null} selection @returns {M | null}
 */
export function modelFor(model, selection) {
  const a = model?.panels.control.assignment;
  return a && selection && a.projectId === selection.projectId && a.id === selection.assignmentId ? model : null;
}
