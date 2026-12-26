// @ts-check
// Arranges the server's project summaries into the activity overview. Pure: no DOM, network or clock. Every figure comes
// from the server's record; anything that is not measured is left out rather than estimated.

import { projectActions } from "./controls.js";
import { humanize, isProduct } from "./view.js";
import { statusLabel } from "./workspace.js";

/** @typedef {import("../../src/ui/model.js").Overview} Overview */
/** @typedef {import("../../src/ui/model.js").AssignmentSummary} AssignmentSummary */
/** @typedef {import("../../src/ui/model.js").PendingSummary} PendingSummary */
/** @typedef {import("../../src/ui/model.js").Role} Role */
/** @typedef {{ query: string, status: string, sort: string }} Selection */

/** Short spans are not spelled out to the second, so the page is not redrawn on every poll. @param {number} ms */
export function durationText(ms) {
  if (ms <= 0) return "none yet";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 && minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

/** The assignment a project is about right now. @param {AssignmentSummary[]} list */
function current(list) {
  const latest = [...list].sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : a.lastActivityAt > b.lastActivityAt ? -1 : 0));
  const open = latest.filter((a) => a.state !== "ACCEPTED" && a.state !== "REJECTED" && a.state !== "FAILED");
  return latest.find((a) => a.running) ?? latest.find((a) => a.pendingDecision !== null) ?? open[0] ?? latest[0];
}

/** @param {Overview} o */
export function activityRows(o) {
  return o.projects.map((p) => {
    const a = current(p.assignments);
    const executed = p.assignments.reduce((sum, x) => sum + (x.executedMs ?? 0), 0);
    const unmeasured = p.assignments.reduce((sum, x) => sum + (x.unmeasuredRuns ?? 0), 0);
    return {
      id: p.id, name: p.name, archived: p.archived, status: p.status, statusLabel: p.archived ? "Archived" : statusLabel(p.status),
      assignment: a ? { id: a.id, title: a.title } : null,
      stage: a ? humanize(a.state) : "No assignment",
      roles: /** @type {Role[]} */ (p.assignments.flatMap((x) => (x.activeRole ? [x.activeRole] : []))),
      agents: p.running,
      held: p.note,
      time: unmeasured ? `${durationText(executed)}, ${unmeasured} interrupted not counted` : durationText(executed),
      pending: p.pending,
      decisions: o.pending.filter((x) => x.projectId === p.id),
      corrections: a ? a.maxCorrectionCycles === null ? `${a.correctionCycle}` : `${a.correctionCycle} of ${a.maxCorrectionCycles}` : "none yet",
      used: p.runs,
      runs: p.settings.maxRuns === null ? `${p.runs}` : `${p.runs} of ${p.settings.maxRuns}`,
      budget: `${p.units} of ${p.settings.budgetUnits} units${isProduct() ? "" : " (simulated)"}`,
      lastActivityAt: p.assignments.reduce((last, x) => ((x.lastActivityAt ?? "") > last ? x.lastActivityAt : last), ""),
      actions: projectActions(p, o.halted !== null),
    };
  });
}
/** @typedef {ReturnType<typeof activityRows>[number]} Row */

/** @param {Overview} o */
export function activitySummary(o) {
  const live = o.projects.filter((p) => !p.archived);
  const count = (/** @type {string} */ status) => live.filter((p) => p.status === status).length;
  return {
    projects: live.length,
    running: live.filter((p) => p.running > 0).length,
    agents: o.usage.running,
    slots: o.limits.maxAgentSlots,
    decisions: o.pending.length,
    paused: count("paused"),
    completed: count("completed"),
  };
}

/** What needs the owner comes first. @param {Row} r */
const urgency = (r) => (r.pending > 0 ? 0 : r.status === "halted" ? 1 : r.agents > 0 ? 2 : r.status === "paused" ? 3 : r.status === "completed" ? 5 : 4);

/** @param {Row} a @param {Row} b */
const attention = (a, b) => urgency(a) - urgency(b) || b.pending - a.pending;

/** @type {Record<string, (a: Row, b: Row) => number>} */
const ORDER = {
  attention,
  activity: (a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : a.lastActivityAt > b.lastActivityAt ? -1 : 0),
  name: () => 0,
  runs: (a, b) => b.used - a.used,
};

/** Status "all" leaves out archived projects; "archived" shows only them. @param {Row[]} rows @param {Selection} s */
export function selectRows(rows, s) {
  const wanted = s.query.trim().toLowerCase();
  const byName = (/** @type {Row} */ a, /** @type {Row} */ b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" });
  return rows
    .filter((r) => (s.status === "archived" ? r.archived : !r.archived && (s.status === "all" || r.status === s.status)))
    .filter((r) => r.name.toLowerCase().includes(wanted) || (r.assignment?.title.toLowerCase().includes(wanted) ?? false))
    .sort((a, b) => (ORDER[s.sort] ?? attention)(a, b) || byName(a, b));
}
