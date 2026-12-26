// @ts-check
// EXPERT mode: the detailed operational panels accepted in NEXUS-03B.1, moved here from app.js.

import { activityLine, approvalActions, decisionLabel, humanize, jsonPreview, stateClass, transcript, REJECT_NOTE, SYNTHETIC_LABEL, isProduct } from "./view.js";
import { block, details, digest, el, empty, kv, markdownNodes, notices, stamp, tag, zoneLine } from "./dom.js";
import { deliveryCard } from "./delivery.js";

/** @typedef {import("../../src/ui/model.js").AssignmentModel} AssignmentModel */
/** @typedef {import("../../src/ui/model.js").RunView} RunView */
/** @typedef {import("../../src/ui/model.js").CandidateView} CandidateView */
/** @typedef {import("../../src/ui/model.js").PanelName} PanelName */
/** @typedef {{ openDetails: Set<string>, exclusive: boolean, decide: (action: "approve" | "reject" | "confirm") => void, finished?: (action: "take" | "run-again", runId: string) => void, local?: boolean, live?: boolean, operational?: boolean }} Ui */

/**
 * Everything one expert panel displays. A panel is re-rendered when this changes, and each renderer below receives only
 * this, so a panel cannot show a value that would not cause it to be drawn again (that was defect D-UI-1).
 * @param {AssignmentModel} m
 */
const panelData = (m) => ({
  architect: m.panels.architect,
  implementer: { ...m.panels.implementer, assignmentState: m.panels.control.assignment.state },
  reviewer: m.panels.reviewer,
  control: { c: m.panels.control, gate: m.gate, maxAgentRuns: m.project.config.maxAgentRuns },
});
/** @typedef {ReturnType<typeof panelData>} PanelData */

/** @param {PanelName} name @param {AssignmentModel} m */
export function expertData(name, m) {
  return panelData(m)[name];
}

/** @param {Ui} ui @param {RunView[]} runs @param {string} prefix */
function transcriptBlock(ui, runs, prefix) {
  const lines = transcript(runs);
  const title = isProduct() ? "Session transcript" : ui.live ? "Session transcript (a role of this project is set to a real provider)" : ui.local ? "Session transcript (simulated reasoning, real local actions)" : "Session transcript (simulated)";
  if (lines.length === 0) return block(title, empty("No runs yet."));
  return block(title, el("div", { class: "log" }, ...lines.map((l) => el("div", { class: `line ${l.speaker}` }, el("span", { class: "at", text: stamp(l.at).slice(11) }), l.speaker === "nexus" ? "NEXUS > " : l.speaker === "agent" ? "agent > " : "", l.text))),
    details(ui.openDetails, `${prefix}-out`, "Raw session output (stored run records)", ...runs.map((r) => details(ui.openDetails, `${prefix}-out-${r.id}`, `${r.id} ${humanize(r.step)} - ${r.status}`,
      r.error ? el("div", { class: "line", text: `error: ${r.error}` }) : null,
      el("pre", { text: jsonPreview(r.output) }), r.outputClipped ? tag("clipped by the server", "warn") : null))));
}

/** What each run actually started with; later changes to the team do not alter it. @param {RunView[]} runs */
function configBlock(runs) {
  return block("Configuration of each run", runs.length ? el("ul", { class: "plain" }, ...runs.map((r) => el("li", { class: "mono", text: `${r.id} ${humanize(r.step)}: ${r.config
    ? [r.config.modelName, r.config.effortLabel ? `${r.config.effortLabel.toLowerCase()} effort` : "", r.config.connectionName].filter(Boolean).join(", ")
    : "not recorded"}` }))) : empty("No runs yet."));
}

/** @param {CandidateView[]} cs */
function candidateList(cs) {
  if (cs.length === 0) return empty("No candidate has been produced.");
  return el("ul", { class: "plain" }, ...cs.map((c) => el("li", null,
    tag(`#${c.ordinal}`, c.current ? "info" : ""), c.current ? tag("current", "ok") : null, digest(c.digest),
    c.summary ? el("div", { class: "summary prose" }, ...markdownNodes(c.summary)) : null,
    c.changes.length ? el("ul", null, ...c.changes.map((ch) => el("li", { class: "mono", text: `${ch.path} - ${ch.description}` }))) : null)));
}

/** @param {import("../../src/ui/model.js").SessionView[]} sessions */
const sessionList = (sessions) => block("Sessions", sessions.length ? el("ul", { class: "plain" }, ...sessions.map((s) => el("li", { class: "mono", text: `${s.id} ${s.agentId} adapter=${s.adapter} ${s.status}` }))) : empty("No session yet."));

/** The record's stand-in for a project that has no folder. It is not a place on this computer. */
const NO_WORKSPACE = "C:/synthetic/no-workspace/";
/** @param {string} root */
const workspaceWords = (root) => (root.startsWith(NO_WORKSPACE) ? "no workspace folder: this project has none on this computer" : `workspace ${root}`);

/** @param {PanelData["architect"]} p @param {Ui} ui @returns {Node[]} */
function architectPanel(p, ui) {
  const plan = p.instructions;
  return [
    block("Instructions to the implementer (architect's plan)", plan
      ? el("div", null, el("div", { class: "summary prose" }, ...markdownNodes(plan.summary)), el("ul", null, ...plan.tasks.map((t) => el("li", null, tag(t.id), ` ${t.description} `, ...t.requirementIds.map((r) => tag(r, "info"))))),
        el("div", { class: "digest", text: `${workspaceWords(plan.workspace.root)} allowed: ${plan.workspace.allowedPaths.join(", ")}` }))
      : empty("No plan yet: the architect has not completed an assessment for this assignment.")),
    block(`Requirements (snapshot ${p.requirements.id}, v${p.requirements.version})`,
      el("div", null, digest(p.requirements.digest), ` frozen ${stamp(p.requirements.frozenAt)}`),
      el("ul", { class: "plain" }, ...p.requirements.requirements.map((r) => el("li", null, tag(r.id, "info"), ` ${r.text}`)))),
    transcriptBlock(ui, p.runs, "architect"),
    configBlock(p.runs),
    sessionList(p.sessions),
    zoneLine(),
  ];
}

/** @param {PanelData["implementer"]} p @param {Ui} ui @returns {Node[]} */
function implementerPanel(p, ui) {
  const corrections = p.runs.filter((r) => r.step === "CORRECTION").length;
  return [
    block("Implementation activity", kv([["runs", String(p.runs.length)], ["correction runs", String(corrections)], ["state", humanize(p.assignmentState)]]), candidateList(p.candidates)),
    transcriptBlock(ui, p.runs, "implementer"),
    configBlock(p.runs),
    sessionList(p.sessions),
    zoneLine(),
  ];
}

/** @param {PanelData["reviewer"]} p @param {Ui} ui @returns {Node[]} */
function reviewerPanel(p, ui) {
  return [
    block("Verdicts", p.verdicts.length ? el("ul", { class: "plain" }, ...p.verdicts.map((v) => el("li", null, tag(v.verdict, v.verdict === "pass" ? "ok" : "bad"), ` candidate ${v.candidateId}, ${v.findingCount} finding(s), ${stamp(v.at)}`))) : empty("No review has been completed.")),
    block("Findings", p.findings.length ? el("ul", { class: "plain" }, ...p.findings.map((f) => el("li", null,
      tag(f.severity, f.severity === "blocking" ? "bad" : "warn"), tag(f.findingId), ...f.requirementIds.map((r) => tag(r, "info")), ` ${f.description} `, el("span", { class: "digest", text: `(${f.candidateId})` })))) : empty("No findings recorded.")),
    block("Verification history (architect assessment of each candidate)", p.verification.length ? el("ul", { class: "plain" }, ...p.verification.map((v) => el("li", null,
      tag(v.overall, v.overall === "pass" ? "ok" : "bad"), ` candidate ${v.candidateId} `, ...v.results.map((x) => tag(`${x.requirementId}: ${x.result}`, x.result === "met" ? "ok" : "bad")),
      el("ul", null, ...v.results.map((x) => el("li", { text: `${x.requirementId}: ${x.evidence.map((e) => `${e.kind}: ${e.ref}`).join("; ")}` }))),
      v.delivery ? el("p", { text: `Delivery instructions ${v.delivery.result}: ${v.delivery.evidence.map((e) => e.ref).join("; ")}` }) : null,
      v.ownerDecision ? el("p", { text: `For you to decide: ${v.ownerDecision}` }) : null))) : empty("No verification yet.")),
    block("Candidates", candidateList(p.candidates)),
    transcriptBlock(ui, p.runs, "reviewer"),
    configBlock(p.runs),
    zoneLine(),
  ];
}

/** @param {PanelData["control"]} d @param {Ui} ui @returns {Node} */
function approvalCard({ c, gate }, ui) {
  const a = c.approval;
  if (!a) return el("div", { class: "approval-none", text: "No approval is pending for this assignment." });
  const actions = approvalActions(a, c.controls);
  const gateOpen = gate.ok;
  return el("div", { class: "approval" },
    el("div", { class: "synthetic", text: isProduct() ? (ui.live ? "You are signed in as the owner. Each role works through the provider connection chosen for it; a model is called for it." : "You are signed in as the owner. No role of this project has a provider connection yet: nothing runs until a role is configured from its panel.") : ui.operational ? (ui.live ? "You are signed in as the owner. Roles set to a real provider connection call a model. A role that is not configured executes nothing." : "You are signed in as the owner. Agents are still scripted.") : SYNTHETIC_LABEL }),
    el("div", null, tag(a.kind, "warn"), tag(a.status), a.highImpact ? tag("high impact: two steps", "bad") : null, el("strong", { text: ` ${decisionLabel(a.requestedDecision)}` })),
    el("p", { text: a.summary }),
    el("div", { class: "actions" }, ...actions.map((x) => el("button", { type: "button", class: x.danger ? "danger" : "primary", disabled: !x.enabled || !gateOpen || ui.exclusive, onclick: () => ui.decide(x.action), text: ui.operational ? x.label.replace(" (synthetic)", "") : x.label }))),
    a.evidence.length ? el("ul", null, ...a.evidence.map((e) => el("li", { class: "mono", text: `${e.kind}: ${e.ref}` }))) : null,
    el("div", { class: "fine", text: REJECT_NOTE }),
    kv([
      ["request", a.requestId], ["requirements digest", digest(a.binding.requirementsDigest)],
      ["candidate", a.binding.candidateId ? el("span", null, a.binding.candidateId, " ", digest(a.candidateDigest ?? "")) : null],
    ]),
    ...c.controls.notes.map((n) => el("div", { class: "fine", text: n })),
    el("div", { class: "fine", text: `${ui.operational
      ? ui.live ? "A role of this project runs through a real provider connection: this decision can let that role's next step start, within the live runs you have authorised." : "Agents are scripted: this decision cannot authorise real AI agent work."
      : `Synthetic demonstration control: it records a decision with assurance 'synthetic' and cannot authorise real ${ui.local ? "AI " : ""}agent work.`}${ui.local ? " In this project it does let the deterministic adapter's fixed scripts write files, run programs and use a browser on this computer." : ""}` }));
}

/** @param {PanelData["control"]} d @param {Ui} ui @returns {Node[]} */
function controlPanel(d, ui) {
  const c = d.c;
  const a = c.assignment;
  const decisions = c.decisions;
  const pending = block("Pending approval", approvalCard(d, ui));
  return [
    ...notices(c.finishedWork, c.stops, ui),
    c.approval ? pending : null,
    block("Assignment status",
      el("div", null, el("strong", { text: `${a.projectId}/${a.id} ` }), a.title),
      kv([
        ["workflow state", el("span", { class: `chip ${stateClass(a.state)}`, text: humanize(a.state) })],
        ["blocked because", a.blockReason], ["suspended from", a.suspendedFrom ? humanize(a.suspendedFrom) : null], ["retry step", a.retryState ? humanize(a.retryState) : null],
        ["interrupted run", a.interruptedRunId], ["run in flight", a.running ? "yes" : null], ["unrecovered run", a.unrecoveredRun && !a.running ? "yes - use Recover" : null],
        ["corrections", `${a.correctionCycle} of ${a.maxCorrectionCycles ?? "no limit"}`], ["agent runs", `${a.runCount} of ${d.maxAgentRuns ?? "no limit"}`],
        ["agents", `${a.agents.architect} / ${a.agents.implementer} / ${a.agents.reviewer}`], ["updated", stamp(a.updatedAt)],
      ])),
    c.delivery ? deliveryCard(c.delivery, ui) : null,
    c.approval ? null : pending,
    block("Requirement snapshot", kv([["id", c.snapshot.id], ["version", String(c.snapshot.version)], ["digest", digest(c.snapshot.digest)], ["requirements", String(c.snapshot.requirementCount)], ["frozen", stamp(c.snapshot.frozenAt)]])),
    block("Activity and decisions (persistent record)", c.activity.length
      ? el("div", { class: "log" }, ...c.activity.map((i) => el("div", { class: `line src-${i.source}`, text: activityLine(i, stamp) })))
      : empty("Nothing recorded yet.")),
    details(ui.openDetails, "ctl-decisions", `Decision log (${decisions.length})`, decisions.length ? el("ul", { class: "plain" }, ...decisions.map((d) => el("li", { class: "mono", text:
      `${stamp(d.at).slice(11)} #${d.seq} ${d.phase} ${d.verdict ?? ""} -> ${d.outcome}${d.rejectCode ? ` ${d.rejectCode}` : ""} [${d.assurance}] ${d.principalId ?? "no principal"}${d.rejectDetail ? ` - ${d.rejectDetail}` : ""}` }))) : empty("No decisions recorded.")),
    details(ui.openDetails, "ctl-requests", `Approval requests (${c.requests.length})`, c.requests.length ? el("ul", { class: "plain" }, ...c.requests.map((r) => el("li", { class: "mono", text: `${r.id} ${r.requestedDecision} ${r.status} ${stamp(r.createdAt)}` }))) : empty("None.")),
    details(ui.openDetails, "ctl-transitions", `Workflow transitions (${c.transitions.length})`, el("ul", { class: "plain" }, ...c.transitions.map((t) => el("li", { class: "mono", text: `#${t.seq} ${t.from} -> ${t.to} (${t.event}) ${t.actor}${t.reason ? ` - ${t.reason}` : ""}` })))),
    details(ui.openDetails, "ctl-security", `Security events (${c.securityEvents.length})`, c.securityEvents.length ? el("ul", { class: "plain" }, ...c.securityEvents.map((e) => el("li", { class: "mono", text: `${stamp(e.at)} ${e.type} ${jsonPreview(e.detail, 300)}` }))) : empty("None.")),
    zoneLine(),
  ].filter((n) => n !== null);
}

/** @param {PanelName} name @param {AssignmentModel} m @param {Ui} ui @returns {Node[]} */
export function renderExpert(name, m, ui) {
  const data = panelData(m);
  if (name === "architect") return architectPanel(data.architect, ui);
  if (name === "implementer") return implementerPanel(data.implementer, ui);
  if (name === "reviewer") return reviewerPanel(data.reviewer, ui);
  return controlPanel(data.control, ui);
}
