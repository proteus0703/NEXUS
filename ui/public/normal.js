// @ts-check
// NORMAL mode: the three agent conversations and the Engineering Control centre. Presentation only: the same record, the
// same approval actions and the same controls as EXPERT mode. Each renderer receives only the data it is re-rendered on.

import { approvalActions, decisionLabel, isProduct, REJECT_NOTE, SYNTHETIC_LABEL } from "./view.js";
import { activityFeed, headline, isLong, messageType, workSummary, ROLE_NAME } from "./conversation.js";
import { formatSize } from "./compose.js";
import { decisionNote } from "./execution.js";
import { deliveryCard } from "./delivery.js";
import { clock, details, digest, el, empty, markdownNodes, marked, notices, stamp, timeTag, zoneLine, zoneName } from "./dom.js";

/** @typedef {import("../../src/ui/model.js").AssignmentModel} AssignmentModel */
/** @typedef {import("../../src/ui/model.js").Overview} Overview */
/** @typedef {import("./conversation.js").Item} Item */
/** @typedef {import("./conversation.js").Status} Status */
/** @typedef {{ openDetails: Set<string>, exclusive: boolean, decide: (action: "approve" | "reject" | "confirm") => void, recover?: () => void, removeFiles?: () => void, finished?: (action: "take" | "run-again", runId: string) => void, unattended?: (on: boolean) => void, correct?: () => void, delegate?: (on: boolean, classes: string[], disclosure: string) => void, allowEscalated?: (commands: string[]) => void, open: (projectId: string, assignmentId: string) => void, resolve?: (open: "role" | "consent" | "connection" | "project" | "limits", role: "architect" | "implementer" | "reviewer") => void, local?: boolean, live?: boolean, operational?: boolean, onHost?: boolean, openDelivery?: (what: "folder" | "application") => void }} Ui */
/**
 * How a conversation is being read: what is searched for, which long messages are open, and what its buttons do.
 * @typedef {{ query: string, expanded: Set<string>, toggle: (key: string) => void, copy: (text: string, what: string) => void, review: () => void }} ThreadView
 */
/** @type {ThreadView} */
const PLAIN = { query: "", expanded: new Set(), toggle: () => {}, copy: () => {}, review: () => {} };

/** @param {Item["from"]} from */
const senderName = (from) => (from === "owner" ? "You" : from === "nexus" ? "NEXUS" : ROLE_NAME[from]);

/** The message's text, shortened when it is long and nothing asks to see all of it. @param {Item} item @param {ThreadView} view @param {string} className @returns {Node[]} */
function body(item, view, className) {
  const long = isLong(item.text);
  const open = view.expanded.has(item.key) || (view.query !== "" && item.text.toLowerCase().includes(view.query.toLowerCase()));
  const text = el("div", { class: long && !open ? `${className} is-collapsed` : className }, ...markdownNodes(item.text, view));
  if (!long) return [text];
  const toggle = el("button", { type: "button", class: "quiet-button more", text: open ? "Show less" : "Show more", onclick: () => view.toggle(item.key) });
  toggle.setAttribute("aria-expanded", String(open));
  return [text, toggle];
}

/** @param {Item} item @param {ThreadView} view */
const copyButton = (item, view) => el("button", { type: "button", class: "quiet-button copy", text: "Copy", label: "Copy message", title: "Copy this message", onclick: () => view.copy(item.text, "message") });

/** @type {Record<string, string>} */
const NOTICE = { approval: "Approval needed", warning: "Warning", error: "Error" };

/** @param {Item} item @param {ThreadView} view @returns {Node} */
function message(item, view) {
  const type = messageType(item);
  if (type === "system") return el("div", { class: `msg msg-system tone-${item.tone || "plain"}` }, el("span", null, ...marked(item.text, view.query)), timeTag(item.at));
  if (type === "approval" || type === "warning" || type === "error") {
    return el("div", { class: `msg msg-notice msg-${type}` },
      el("div", { class: "msg-head" }, el("strong", { text: NOTICE[type] }), timeTag(item.at)),
      el("p", null, ...marked(item.text, view.query)),
      type === "approval" ? el("button", { type: "button", text: "Review decision", title: "Show the decision in Engineering Control", onclick: view.review }) : null);
  }
  if (type === "owner" || type === "note") {
    return el("div", { class: `msg msg-${type}` },
      item.text === "" ? null : el("div", { class: "bubble" }, ...body(item, view, "bubble-text")),
      item.files?.length ? el("ul", { class: "files" }, ...item.files.map((f) => el("li", null, el("span", { class: "file-name", text: f.name }), el("span", { class: "quiet", text: formatSize(f.size) })))) : null,
      el("div", { class: "caption" }, type === "note" ? el("span", { text: item.title }) : el("span", { text: "You" }), timeTag(item.at), item.text === "" ? null : copyButton(item, view)));
  }
  const head = type === "handover"
    ? [el("span", { class: "dot" }), el("span", { class: "who", text: `From ${senderName(item.from)}` }), el("span", { class: "subject" }, ...marked(item.title, view.query))]
    : [el("span", { class: "dot" }), el("span", { class: "who", text: item.title })];
  return el("div", { class: `msg msg-${type} from-${item.from}` },
    el("div", { class: "msg-head" }, ...head, timeTag(item.at), copyButton(item, view)),
    ...body(item, view, "prose"));
}

/** @param {Item[]} items @param {Status} status @param {string} emptyText @param {ThreadView} [view] @returns {Node[]} */
export function renderThread(items, status, emptyText, view = PLAIN) {
  const nodes = items.map((item) => {
    const node = /** @type {HTMLElement} */ (message(item, view));
    node.setAttribute("data-item", item.key); // lets the keyboard return to the same message after a redraw
    return /** @type {Node} */ (node);
  });
  if (status.busy) nodes.push(el("div", { class: "msg msg-typing", label: "Working" }, el("span"), el("span"), el("span")));
  return nodes.length ? nodes : [empty(emptyText)];
}

/** Everything the control centre displays. @param {AssignmentModel} m @param {Overview} overview */
export function controlData(m, overview) {
  const c = m.panels.control;
  const a = c.assignment;
  return {
    projectName: m.project.name,
    assignment: { id: a.id, projectId: a.projectId, title: a.title, correctionCycle: a.correctionCycle, maxCorrectionCycles: a.maxCorrectionCycles, runCount: a.runCount, maxAgentRuns: m.project.config.maxAgentRuns },
    headline: headline(m),
    gate: m.gate,
    approval: c.approval,
    controls: c.controls,
    finishedWork: c.finishedWork,
    correctable: c.correctable,
    recoverable: c.recoverable,
    leftovers: c.leftovers,
    unattended: c.unattended,
    delegation: c.delegation,
    stops: c.stops,
    approving: {
      requirements: m.panels.architect.requirements.requirements,
      tasks: m.panels.architect.instructions?.tasks.map((t) => t.description) ?? [],
      files: m.panels.implementer.candidates.find((x) => x.current)?.changes ?? [],
    },
    summary: workSummary(m),
    activity: activityFeed(m),
    // This project's only. What waits in other projects is in the project list, the waiting counter and Approvals.
    others: overview.pending.filter((p) => p.projectId === a.projectId && p.assignmentId !== a.id),
    completed: overview.projects.filter((p) => p.id === a.projectId).flatMap((p) => p.assignments.filter((x) => x.state === "ACCEPTED").map((x) => ({ projectId: p.id, id: x.id, title: x.title }))),
    delivery: c.delivery,
    evidence: {
      snapshot: c.snapshot,
      candidates: m.panels.implementer.candidates.map((x) => ({ ordinal: x.ordinal, digest: x.digest })),
      decisions: c.decisions.map((d) => ({ at: d.at, verdict: d.verdict, outcome: d.outcome, assurance: d.assurance })),
      request: c.approval ? { id: c.approval.requestId, summary: c.approval.summary, evidence: c.approval.evidence } : null,
    },
  };
}
/** @typedef {ReturnType<typeof controlData>} ControlData */

/** @param {ControlData} d @returns {Node} */
function subject(d) {
  const a = d.approval;
  if (a?.requestedDecision === "approve_requirements") {
    return el("div", { class: "subject-list" }, el("h4", { text: "What you are approving" }),
      el("ul", null, ...d.approving.requirements.map((r) => el("li", { text: r.text }))),
      d.approving.tasks.length ? el("p", { text: `The architect's plan has ${d.approving.tasks.length} task(s); the full text is in the Architect panel.` }) : null);
  }
  if (a?.requestedDecision === "accept_candidate") {
    return el("div", { class: "subject-list" }, el("h4", { text: "What you are accepting" }),
      el("ul", null, ...d.approving.files.map((f) => el("li", null, el("code", { text: f.path }), ` ${f.description}`))),
      el("p", { text: d.summary.filter((s) => s.label !== "Implementation").map((s) => `${s.label}: ${s.value}`).join(". ") + "." }));
  }
  return el("div", { class: "subject-list" }, el("p", { text: a?.summary ?? "" }));
}

/** Whether the provider's permission requests are put to the owner (NXR-1). @param {{ on: boolean, refused: number }} u @param {ControlData} d @param {Ui} ui */
function unattendedNodes(u, d, ui) {
  return el("div", { class: "actions" },
    el("p", { class: "note-line", text: u.on
      ? "Unattended: you are not asked. What the Implementer's connection did not approve beforehand is refused at once."
      : "The Implementer's provider asks you about anything its connection did not approve beforehand, and waits for your answer." }),
    u.refused ? el("p", { class: "note-line", text: `${u.refused} request(s) refused while unattended.` }) : null,
    el("button", { type: "button", class: "quiet-button", disabled: !d.gate.ok || ui.exclusive, onclick: () => ui.unattended?.(!u.on), text: u.on ? "Ask me again" : "Do not ask me; refuse instead" }));
}

const DISPOSITION = { ALLOWED: "Allowed", REFUSED: "Refused", WAITING: "Waits for the Architect", ARCHITECT_ALLOWED: "Allowed by the Architect", ARCHITECT_REFUSED: "Refused by the Architect", ESCALATED: "Needs you" };
/** The forms ticked but not yet delegated, kept across redraws, by assignment. @type {Map<string, Set<string>>} */
const ticked = new Map();

/** What the owner unticked or ticked of the commands now put to them, kept across redraws, by question. @type {Map<string, Map<string, boolean>>} */
const picks = new Map();
/** The commands put to the owner, each to be picked. What the Architect refused is not picked beforehand. @param {NonNullable<ControlData["delegation"]>["allowable"]} list @param {string} key @param {boolean} off @param {Ui} ui */
function allowNodes(list, key, off, ui) {
  const picked = picks.get(key) ?? new Map(list.map((c) => [c.digest, !c.refused]));
  picks.set(key, picked);
  const rows = list.map((c) => {
    const box = el("input", { type: "checkbox" });
    /** @type {HTMLInputElement} */ (box).checked = picked.get(c.digest) === true;
    /** @type {HTMLInputElement} */ (box).disabled = off;
    box.addEventListener("change", () => picked.set(c.digest, /** @type {HTMLInputElement} */ (box).checked));
    return el("label", null, box, ` ${c.command}${c.script === null ? "" : ` (runs: ${c.script})`}${c.refused ? " - the Architect refused this" : ""}`);
  });
  return el("div", null, el("p", { class: "note-line", text: "Needs your permission:" }), ...rows,
    el("div", { class: "actions" }, el("button", { type: "button", class: "primary", disabled: off, onclick: () => ui.allowEscalated?.(list.map((c) => c.digest).filter((d) => picked.get(d))), text: "Allow the ticked commands and continue" })));
}

/** What is delegated, or may be, and every request with what became of it (NXR-1). @param {NonNullable<ControlData["delegation"]>} g @param {ControlData} d @param {Ui} ui */
export function delegationNodes(g, d, ui) {
  const key = `${d.assignment.projectId}/${d.assignment.id}`;
  const chosen = ticked.get(key) ?? new Set();
  ticked.set(key, chosen);
  const off = !d.gate.ok || ui.exclusive;
  const commands = g.commands.length ? el("ul", null, ...g.commands.map((c) => el("li", { text: c }))) : el("p", { class: "note-line", text: "The plan lists no commands." });
  const forms = g.forms.map((f) => {
    const box = el("input", { type: "checkbox" });
    /** @type {HTMLInputElement} */ (box).checked = g.on ? f.granted : chosen.has(f.id);
    /** @type {HTMLInputElement} */ (box).disabled = g.on || off;
    box.addEventListener("change", () => { if (/** @type {HTMLInputElement} */ (box).checked) chosen.add(f.id); else chosen.delete(f.id); });
    return el("label", null, box, f.judged ? ` The Architect may allow ${f.name}` : ` NEXUS may allow ${f.name}`);
  });
  const offer = g.offered ? [
    ...g.disclosure.lines.map((line) => el("p", { class: "note-line", text: line })),
    el("p", { class: "note-line", text: "Commands listed in the plan:" }), commands, ...forms,
    el("div", { class: "actions" }, el("button", { type: "button", class: "quiet-button", disabled: off,
      onclick: () => ui.delegate?.(!g.on, g.on ? [] : [...chosen], g.disclosure.digest), text: g.on ? "Take the delegation back" : "Delegate this for this assignment" })),
  ] : [];
  const asked = g.requests.map((r) => el("li", { text: `${r.command}: ${DISPOSITION[/** @type {keyof typeof DISPOSITION} */ (r.disposition)] ?? r.disposition}${r.why ? ` (${r.why})` : ""}` }));
  return el("div", null,
    el("p", { class: "note-line", text: g.on ? "Delegated: NEXUS answers permission requests within what you delegated." : "Nothing is delegated." }),
    g.allowable.length ? allowNodes(g.allowable, `${key}/${g.allowable.map((c) => c.digest).join()}`, off, ui) : null,
    offer.length ? details(ui.openDetails, `delegation-${key}`, "Delegated permissions", ...offer) : null,
    asked.length ? details(ui.openDetails, `requests-${key}`, `Permission requests (${g.requests.length})`, el("ul", null, ...asked)) : null);
}

/** The status line and, when one is waiting, the decision. Kept outside the scrolling area. @param {ControlData} d @param {Ui} ui @returns {Node[]} */
function decisionNodes(d, ui) {
  const h = d.headline;
  const status = el("div", { class: `headline tone-${h.tone}` }, el("h3", { text: h.title }), el("p", { text: h.detail }));
  const a = d.approval;
  const why = notices(d.finishedWork, d.stops, ui);
  const fix = h.fix;
  const open = fix?.open;
  if (fix && open && ui.resolve) {
    const label = { role: `Open ${ROLE_NAME[fix.role]} settings`, consent: `Give consent for the ${ROLE_NAME[fix.role]}`, connection: "Open Providers", project: "Open project settings", limits: "Open Limits" }[open];
    why.unshift(el("div", { class: "actions" }, el("button", { type: "button", class: "primary", text: label, onclick: () => ui.resolve?.(open, fix.role) })));
  }
  if (d.correctable) {
    why.push(el("div", { class: "actions" }, el("button", { type: "button", class: "primary", disabled: !d.gate.ok || ui.exclusive, onclick: () => ui.correct?.(), text: "Send these findings to the Implementer" })),
      el("p", { class: "note-line", text: "The Implementer corrects them, then they are reviewed and assessed again. It uses one correction cycle. Retry, by contrast, only repeats the assessment." }));
  }
  if (d.recoverable) {
    why.push(el("div", { class: "actions" }, el("button", { type: "button", class: "primary", disabled: !d.gate.ok || ui.exclusive, onclick: () => ui.recover?.(), text: "Reopen this assignment" })),
      el("p", { class: "note-line", text: "An execution limit ended it. Reopening runs nothing and keeps the record. A finished report is then offered for use; otherwise the step can be run again." }));
  }
  if (d.leftovers?.length) {
    why.push(el("ul", { class: "note-line" }, ...d.leftovers.map((f) => el("li", { text: f.path }))),
      el("div", { class: "actions" }, el("button", { type: "button", class: "danger", disabled: !d.gate.ok || ui.exclusive, onclick: () => ui.removeFiles?.(), text: "Delete these files" })),
      el("p", { class: "note-line", text: "These files appeared outside the approved plan during a run; NEXUS cannot tell who made them. Twenty at most are deleted at a time. Deleting them runs nothing and cannot be undone. A finished report is then offered for use." }));
  }
  if (d.unattended) why.push(unattendedNodes(d.unattended, d, ui));
  if (d.delegation) why.push(delegationNodes(d.delegation, d, ui));
  if (!a) return [status, ...why, ...d.controls.notes.map((n) => el("p", { class: "note-line", text: n }))];
  const actions = approvalActions(a, d.controls).map((x) => el("button", {
    type: "button", class: x.danger ? "danger" : "primary", disabled: !x.enabled || !d.gate.ok || ui.exclusive,
    onclick: () => ui.decide(x.action), text: x.label.replace(" (synthetic)", ""),
  }));
  return [el("div", { class: "decision" },
    status,
    el("p", { class: "decision-title", text: decisionLabel(a.requestedDecision) }),
    el("p", { class: "synthetic", text: isProduct() ? (ui.live ? "You are signed in as the owner. Each role works through the provider chosen for it; a model is called for it. A role that is not configured executes nothing." : "You are signed in as the owner. No role of this project is configured, so nothing runs.") : ui.operational ? (ui.live ? "You are signed in as the owner. Roles set to a real provider connection call a model. A role that is not configured executes nothing." : "You are signed in as the owner. Agents are still scripted.") : SYNTHETIC_LABEL }),
    ui.local ? el("p", { class: "local-note", text: decisionNote(a.requestedDecision) }) : null,
    el("div", { class: "actions" }, ...actions),
    el("p", { class: "note-line", text: REJECT_NOTE }),
    ...why,
    d.gate.ok ? null : el("p", { class: "note-line", text: `Controls are disabled: ${d.gate.reasons.join("; ")}` }),
    ...d.controls.notes.map((n) => el("p", { class: "note-line", text: n })),
    subject(d))];
}

/** @param {ControlData} d @param {Ui} ui @returns {Node[]} */
function bodyNodes(d, ui) {
  const a = d.assignment;
  const ev = d.evidence;
  return [
    el("section", { class: "card" },
      el("h4", { text: a.title }),
      el("p", { class: "quiet", text: d.projectName }),
      el("dl", { class: "facts" }, ...d.summary.flatMap((s) => [el("dt", { text: s.label }), el("dd", { text: s.value })]))),
    d.delivery ? deliveryCard(d.delivery, ui) : null,
    d.others.length ? el("section", { class: "card" }, el("h4", { text: "Also waiting for you" }),
      ...d.others.map((p) => el("div", { class: "waiting-item" }, el("span", null, el("strong", { text: p.assignmentTitle }), ` ${decisionLabel(p.requestedDecision)}`),
        el("button", { type: "button", class: "quiet-button", text: "Open", label: `Open ${p.assignmentTitle}`, onclick: () => ui.open(p.projectId, p.assignmentId) })))) : null,
    el("section", { class: "card" }, el("h4", { text: "Activity" }),
      d.activity.length ? el("ol", { class: "activity" }, ...d.activity.map((i) => el("li", { class: `tone-${i.tone || "plain"}` }, el("time", { text: clock(i.at), title: `${stamp(i.at)} ${zoneName(i.at)}` }), el("span", { text: i.text }))))
        : empty("Nothing has happened yet."), d.activity.length ? zoneLine() : null),
    d.completed.length ? el("section", { class: "card" }, el("h4", { text: "Completed assignments" }),
      ...d.completed.map((x) => el("div", { class: "waiting-item" }, el("span", null, el("strong", { text: x.title }), " accepted"),
        el("button", { type: "button", class: "quiet-button", text: "Open", label: `Open ${x.title}`, onclick: () => ui.open(x.projectId, x.id) })))) : null,
    details(ui.openDetails, "normal-evidence", "Technical evidence",
      el("p", null, `Requirements version ${ev.snapshot.version} `, digest(ev.snapshot.digest)),
      ...ev.candidates.map((c) => el("p", null, `Candidate ${c.ordinal} `, digest(c.digest))),
      el("p", { text: `Agent runs ${a.runCount}${a.maxAgentRuns === null ? "" : ` of ${a.maxAgentRuns}`}. Corrections ${a.correctionCycle}${a.maxCorrectionCycles === null ? "" : ` of ${a.maxCorrectionCycles}`}.` }),
      ...ev.decisions.map((x) => el("p", { class: "mono", text: `${stamp(x.at)} ${x.verdict ?? ""} ${x.outcome}, assurance ${x.assurance}` })),
      ev.request ? el("div", null, el("p", { class: "mono", text: `Open request ${ev.request.id}: ${ev.request.summary}` }),
        ...ev.request.evidence.map((e) => el("p", { class: "mono", text: `${e.kind}: ${e.ref}` }))) : null),
  ].filter((n) => n !== null);
}

/** @param {ControlData} d @param {Ui} ui @returns {{ decision: Node[], body: Node[] }} */
export function renderControl(d, ui) {
  return { decision: decisionNodes(d, ui), body: bodyNodes(d, ui) };
}

/**
 * What a panel says while it has no assignment to show. With no project at all there is nothing to add one to, so it says
 * that, and offers to make a project where asked to: on a phone the list's own button is out of sight.
 * @param {{ hasProject: boolean, loading: boolean, newProject?: () => void }} s @returns {HTMLElement}
 */
export function nothingYet(s) {
  if (s.loading) return empty("Loading the conversation\u2026");
  if (s.hasProject) return empty("No assignment yet. Choose New assignment to create one.");
  return el("div", { class: "empty" },
    el("p", { text: "No project yet. A project holds what should be built, its team and its history." }),
    s.newProject ? el("button", { type: "button", class: "primary", text: "New project", onclick: s.newProject }) : null);
}
