// @ts-check
// The project list. It draws what the server reported for each project; choosing one only changes what is shown.

import { el } from "./dom.js";
import { filterProjects, initials, statusLabel } from "./workspace.js";

/** @typedef {import("../../src/ui/model.js").ProjectSummary} ProjectSummary */

/**
 * @param {ProjectSummary[]} projects
 * @param {{ selected: string | null, query: string, showArchived: boolean, onSelect: (projectId: string) => void }} opts
 * @returns {Node[]}
 */
export function renderProjects(projects, opts) {
  const shown = filterProjects(projects, opts.query, opts.showArchived);
  if (shown.length === 0) return [el("li", { class: "empty", text: opts.query.trim() ? "No project matches." : "No projects yet." })];
  return shown.map((p) => {
    const label = p.archived ? "Archived" : statusLabel(p.status);
    const running = p.running > 0;
    const decisions = p.pending > 0 ? `, ${p.pending} decision${p.pending === 1 ? "" : "s"} waiting` : "";
    const button = el("button", {
      type: "button", class: `project status-${p.archived ? "idle" : p.status}${running ? " is-running" : ""}`,
      title: `${p.name}: ${label}${decisions}${p.note ? `. ${p.note}` : ""}`, label: `${p.name}, ${label}${running ? ", agents working" : ""}${decisions}`,
      onclick: () => opts.onSelect(p.id),
    },
      el("span", { class: "project-dot" }),
      el("span", { class: "project-short", text: initials(p.name) }),
      el("span", { class: "project-name", text: p.name }),
      el("span", { class: "project-state", text: p.note && !running ? "Held back" : label }),
      p.pending > 0 ? el("span", { class: "badge", text: String(p.pending) }) : null);
    if (p.id === opts.selected) button.setAttribute("aria-current", "true");
    return el("li", null, button);
  });
}
