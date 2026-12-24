// @ts-check
// Draws the activity overview from the rows activity.js arranged. It offers only the controls the project bar offers, by
// the same rule, and answering a decision happens in Engineering Control, never here.

import { el, empty, timeTag } from "./dom.js";
import { ROLE_NAME } from "./conversation.js";
import { decisionLabel, isProduct } from "./view.js";

/** @typedef {import("./activity.js").Row} Row */
/** @typedef {ReturnType<typeof import("./activity.js").activitySummary>} Summary */
/**
 * @typedef {{ open: (projectId: string) => void, openDecision: (projectId: string, assignmentId: string) => void,
 *   control: (path: string, projectId: string, done?: string) => void, filter: (status: string) => void, gateOk: boolean }} ActivityUi
 */

/** @type {Array<[keyof Row["actions"], string, string, string | undefined, string]>} */
const CONTROLS = [
  ["continue", "Continue", "/api/project-continue", undefined, ""],
  ["pause", "Pause", "/api/project-pause", "Project paused.", ""],
  ["resume", "Resume", "/api/project-resume", "Project resumed.", "primary"],
  ["halt", "Halt", "/api/project-halt", "Project halted. Others continue.", "danger"],
  ["clear", "Clear halt", "/api/project-clear-halt", "Project halt cleared.", "primary"],
];

/** The figures across the top; those that name a status filter the list. @param {Summary} s @param {ActivityUi} ui @returns {Node[]} */
export function renderSummary(s, ui) {
  /** @param {string | number} value @param {string} label @param {string} [filter] */
  const figure = (value, label, filter) => {
    const inside = [el("strong", { text: String(value) }), el("span", { text: ` ${label}` })];
    return filter
      ? el("button", { type: "button", class: "figure", title: `Show ${label}`, onclick: () => ui.filter(filter) }, ...inside)
      : el("span", { class: "figure" }, ...inside);
  };
  return [
    figure(s.projects, s.projects === 1 ? "project" : "projects", "all"),
    figure(s.running, "running", "running"),
    figure(`${s.agents} of ${s.slots}`, "agent slots in use"),
    figure(s.decisions, s.decisions === 1 ? "decision waiting" : "decisions waiting", "waiting"),
    figure(s.paused, "paused", "paused"),
    figure(s.completed, "completed", "completed"),
  ];
}

/** @param {Row} row @param {ActivityUi} ui @param {string} called what the card's buttons call this project */
function card(row, ui, called) {
  /** @param {string} term @param {...(Node | string | null)} value */
  const fact = (term, ...value) => el("div", null, el("dt", { text: term }), el("dd", null, ...value));
  const controls = CONTROLS.filter(([name]) => row.actions[name].shown).map(([name, label, path, done, kind]) => el("button", {
    type: "button", class: kind, text: label, label: `${label} ${called}`, disabled: !ui.gateOk || row.actions[name].disabled, onclick: () => ui.control(path, row.id, done),
  }));
  const decisions = row.decisions.map((d) => el("button", {
    type: "button", class: "attention", text: "Open decision", label: `Open the decision for ${d.assignmentTitle} in ${called}`,
    title: `${decisionLabel(d.requestedDecision)}: ${d.assignmentTitle}`, onclick: () => ui.openDecision(d.projectId, d.assignmentId),
  }));
  return el("article", { class: `project-card status-${row.status}`, label: row.name },
    el("header", null,
      el("h3", null, el("button", { type: "button", class: "link", text: row.name, label: `Open ${called}`, title: `Open ${row.name}`, onclick: () => ui.open(row.id) })),
      el("span", { class: `status-pill status-${row.status}`, text: row.statusLabel }),
      row.held ? el("span", { class: "held", text: `Held back: ${row.held}` }) : null,
      el("span", { class: "card-actions" }, decisions[0] ?? null, ...controls)),
    el("dl", { class: "card-facts" },
      fact("Current assignment", row.assignment?.title ?? "None yet"),
      fact("Stage", row.stage),
      fact("Active agents", row.agents ? `${row.agents}: ${row.roles.map((r) => ROLE_NAME[r]).join(", ")}` : "None"),
      fact(isProduct() ? "Agent time" : "Agent time (simulated)", row.time),
      fact("Decisions waiting", String(row.pending)),
      fact("Corrections", row.corrections),
      fact(isProduct() ? "Runs used" : "Runs used (simulated)", row.runs),
      fact("Budget", row.budget),
      fact("Last activity", row.lastActivityAt ? timeTag(row.lastActivityAt) : "None yet")));
}

/** @param {Row[]} rows @param {ActivityUi} ui @returns {Node[]} */
export function renderRows(rows, ui) {
  // Projects may share a name; their buttons must not.
  const shared = (/** @type {Row} */ r) => rows.some((o) => o.id !== r.id && o.name === r.name);
  return rows.length ? rows.map((r) => card(r, ui, shared(r) ? `${r.name} (${r.id})` : r.name)) : [empty("No project matches. Change the search or the status filter.")];
}
