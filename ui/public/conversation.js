// @ts-check
// Reads the server's model of the persistent record as conversations, statuses and plain-language summaries. Pure: no DOM,
// network or clock. It decides nothing about workflow; it only describes what the record already says. All strings may come
// from an agent and are untrusted: callers render them as text.

import { humanize } from "./view.js";

/** @typedef {import("../../src/ui/model.js").AssignmentModel} AssignmentModel */
/** @typedef {import("../../src/ui/model.js").Overview} Overview */
/** @typedef {import("../../src/ui/model.js").RunView} RunView */
/** @typedef {import("../../src/ui/model.js").RequestView} RequestView */
/** @typedef {import("../../src/ui/model.js").Role} Role */
/** @typedef {"owner" | "agent" | "handover" | "system" | "note"} ItemKind */
/** @typedef {import("./compose.js").AttachmentInfo} AttachmentInfo */
/** @typedef {{ key: string, at: string, kind: ItemKind, from: Role | "owner" | "nexus", title: string, text: string, tone: "" | "waiting" | "bad" | "done", level?: "error" | "warning", files?: AttachmentInfo[] }} Item */
/** @typedef {{ role: Role, at: string, text: string, files?: AttachmentInfo[] }} Note */
/** @typedef {{ label: string, tone: "working" | "waiting" | "next" | "idle" | "done" | "stopped" | "bad", busy: boolean }} Status */
/** @typedef {{ title: string, detail: string, tone: Status["tone"], holder: Role | "owner" | null, fix?: { open: "role" | "consent" | "connection" | "project" | "limits" | null, how: string, role: Role } }} Headline */

/** @type {Record<Role, string>} */
export const ROLE_NAME = { architect: "Architect", implementer: "Implementer", reviewer: "Reviewer" };

/** @type {Record<string, Role>} */
const STEP_ROLE = {
  ARCHITECTURE_ASSESSMENT: "architect", ARCHITECT_ASSESSMENT: "architect", IMPLEMENTATION: "implementer",
  CORRECTION: "implementer", INDEPENDENT_REVIEW: "reviewer", DELEGATION_DECISION: "architect", CONTINUATION_DECISION: "architect", VERIFICATION_BRIEFING: "architect",
};

/** Order of things that carry the same timestamp. */
const RANK = { handover: 1, response: 2, waiting: 3, decision: 4, state: 5, note: 6 };

/** @param {unknown} v @returns {Record<string, unknown>} */
const obj = (v) => (typeof v === "object" && v !== null && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : {});
/** @param {unknown} v */
const str = (v) => (typeof v === "string" ? v : "");
/** @param {unknown} v @returns {Array<Record<string, unknown>>} */
const rows = (v) => (Array.isArray(v) ? v.map(obj) : []);
/** @param {unknown} v */
const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") : "");
/** @param {number} n @param {string} word */
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** @param {string} a @param {string} b */
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {AssignmentModel} m @returns {RunView[]} */
function allRuns(m) {
  const p = m.panels;
  return [...p.architect.runs, ...p.implementer.runs, ...p.reviewer.runs].sort((x, y) => compare(x.startedAt, y.startedAt));
}

/** The role a request concerns. @param {AssignmentModel} m @param {{ requestedDecision: string, createdAt: string }} r @returns {Role} */
function requestRole(m, r) {
  if (r.requestedDecision === "approve_requirements" || r.requestedDecision === "accept_candidate") return "architect";
  if (r.requestedDecision === "extend_correction_limit") return "reviewer";
  const last = allRuns(m).filter((x) => x.startedAt <= r.createdAt).at(-1);
  return last ? last.role : "architect";
}

/** @param {AssignmentModel} m @param {string} requestedDecision */
function decisionSubject(m, requestedDecision) {
  if (requestedDecision === "approve_requirements") return "the requirements and the plan";
  if (requestedDecision === "accept_candidate") {
    const current = m.panels.implementer.candidates.find((c) => c.current);
    return current ? `candidate ${current.ordinal}` : "the candidate";
  }
  if (requestedDecision === "retry_step") return "a retry of the blocked step";
  if (requestedDecision === "resume_interrupted_step") return "resuming the interrupted step";
  if (requestedDecision === "extend_correction_limit") return "one more correction cycle";
  return "the interrupted run";
}

/** @param {AssignmentModel} m @param {RequestView} r */
function ownerSentence(m, r) {
  const subject = decisionSubject(m, r.requestedDecision);
  if (r.status === "rejected") return `Rejected ${subject}.`;
  if (r.requestedDecision === "accept_candidate") return `Accepted ${subject}.`;
  if (r.requestedDecision === "acknowledge_interrupted_run") return "Acknowledged the interrupted run.";
  return `Approved ${subject}.`;
}

/** @param {AssignmentModel} m @param {string} at */
function candidateBefore(m, at) {
  return m.panels.implementer.candidates.filter((c) => c.createdAt <= at).at(-1);
}

/** @param {Array<Record<string, unknown>>} findings */
const findingList = (findings) => findings.map((f) => `- **${str(f.severity).replace("_", "-")}** (${ids(f.requirementIds)}): ${str(f.description)}`).join("\n");

/** A review's reply: its verdict and findings, then how each requirement stood and what was not checked. @param {Record<string, unknown>} o */
export function reviewText(o) {
  const findings = rows(o.findings);
  const blocking = findings.filter((f) => f.severity === "blocking").length;
  const lead = o.verdict === "pass" ? "**Passed.**" : `**Not passed.** ${count(blocking, "blocking finding")}.`;
  const said = findings.length ? `${lead}\n\n${findingList(findings)}` : `${lead} No findings.`;
  if (!Array.isArray(o.checks)) return `${said}\n\nNo check of each requirement was recorded for this review.`;
  const checks = rows(o.checks).map((k) => `**${str(k.requirementId)}: ${str(k.result)}.** ${str(k.method)}\n\n${cited(k.evidence)}`);
  const missed = Array.isArray(o.notPerformed) ? o.notPerformed.filter((n) => typeof n === "string") : [];
  return [said, "The Reviewer's own account of each requirement:", ...checks, ...(missed.length ? [`**Not checked:**\n\n${missed.map((n) => `- ${n}`).join("\n")}`] : [])].join("\n\n");
}

/** What one role was given when a run started, or null for a repeat attempt. @param {AssignmentModel} m @param {RunView} run @returns {Omit<Item, "key" | "at" | "kind" | "tone"> | null} */
function handover(m, run) {
  if (run.attempt > 1) return null;
  if (run.step === "ARCHITECTURE_ASSESSMENT") {
    const s = m.panels.architect.requirements;
    return { from: "nexus", title: `Requirements, version ${s.version}`, text: s.requirements.map((r) => `- **${r.id}** ${r.text}`).join("\n") };
  }
  if (run.step === "IMPLEMENTATION") {
    const plan = m.panels.architect.instructions;
    return { from: "architect", title: "Approved plan", text: plan ? plan.tasks.map((t) => `- ${t.description}`).join("\n") : "The approved plan." };
  }
  if (run.step === "DELEGATION_DECISION") {
    const asked = (run.asked ?? []).map((c) => `- ${c}`).join("\n");
    return { from: "implementer", title: "Permissions waiting", text: asked || "Permissions wait for a decision." };
  }
  if (run.step === "VERIFICATION_BRIEFING") return { from: "implementer", title: "Ready for review", text: "The work is reported. Please say what the Reviewer is to verify." };
  if (run.step === "CONTINUATION_DECISION") return { from: "implementer", title: "Unfinished step", text: "Runs of this step reached the turn limit. Please look at how far it got." };
  if (run.step === "CORRECTION") {
    if (run.asked?.length) return { from: "architect", title: "Please continue", text: run.asked.map((c) => `- ${c}`).join("\n") };
    const review = m.panels.reviewer.runs.filter((r) => r.status === "completed" && r.startedAt <= run.startedAt).at(-1);
    const rejected = rejectedAssessment(m, run.startedAt);
    if (rejected && (!review || rejected.at >= review.startedAt)) return { from: "architect", title: "Please correct", text: rejected.text };
    const blocking = rows(obj(review?.output).findings).filter((f) => f.severity === "blocking");
    return { from: "reviewer", title: "Please correct", text: blocking.length ? findingList(blocking) : "The review did not pass." };
  }
  const candidate = candidateBefore(m, run.startedAt);
  const name = candidate ? `Candidate ${candidate.ordinal}` : "The candidate";
  if (run.step === "INDEPENDENT_REVIEW") {
    const files = candidate?.changes.map((c) => `- \`${c.path}\` ${c.description}`).join("\n") ?? "";
    return { from: "implementer", title: `${name} for review`, text: files || "No changed files were reported." };
  }
  return { from: "reviewer", title: `${name} passed review`, text: "Please assess it against the requirements." };
}

/** A completed run's output as a chat message. @param {RunView} run */
function reply(run) {
  const o = obj(run.output);
  const unreadable = "Finished, but the report cannot be shown here. Expert mode has the stored record.";
  if (run.step === "ARCHITECTURE_ASSESSMENT") {
    const tasks = rows(o.tasks).map((t, i) => `${i + 1}. ${str(t.description)} (${ids(t.requirementIds)})`).join("\n");
    return o.summary || tasks ? `${str(o.summary)}\n\n${tasks}` : unreadable;
  }
  if (run.step === "IMPLEMENTATION" || run.step === "CORRECTION") {
    const files = rows(o.changes).map((c) => `- \`${str(c.path)}\` ${str(c.description)}`).join("\n");
    const answers = rows(o.findingResponses).map((r) => `- ${str(r.findingId)} ${str(r.response)}: ${str(r.rationale)}`).join("\n");
    const parts = [str(o.summary), files && `**Files changed**\n${files}`, answers && `**Findings answered**\n${answers}`].filter(Boolean);
    return parts.length ? parts.join("\n\n") : unreadable;
  }
  if (run.step === "DELEGATION_DECISION") {
    const lines = rows(o.decisions).map((d) => `- **${str(d.decision)}**: ${str(d.reason)}`).join("\n");
    return lines || unreadable;
  }
  if (run.step === "CONTINUATION_DECISION") {
    const lead = o.next === "continue" ? "**Continue.**" : o.next === "owner" ? "**This needs you.**" : "";
    return lead ? `${lead} ${str(o.reason)}` : unreadable;
  }
  if (run.step === "VERIFICATION_BRIEFING") return str(o.instructions) || unreadable;
  if (run.step === "INDEPENDENT_REVIEW") {
    if (o.verdict !== "pass" && o.verdict !== "fail") return unreadable;
    return reviewText(o);
  }
  if (o.overall !== "pass" && o.overall !== "fail") return unreadable;
  const results = rows(o.results);
  const delivery = obj(o.delivery);
  const unmet = results.filter((r) => standing(r) === "defect");
  const unsure = results.filter((r) => standing(r) === "unsure");
  const open = results.filter((r) => standing(r) === "open");
  const rest = results.filter((r) => standing(r) !== "defect");
  const parts = [unmet.length ? "are not met" : "", unsure.length ? "were reported not met, with no established cause" : "", open.length ? "could not be verified" : ""].filter(Boolean);
  const about = { defect: "are not right", unsure: "were reported not right, with no established cause", open: "could not be verified", met: "" }[standing(delivery)];
  const heading = parts.length ? `**Some requirements ${parts.join(", and some ")}.**${about ? `\n\n**The delivery instructions ${about}.**` : ""}`
    : about ? `**All requirements are met, but the delivery instructions ${about}.**` : "**All requirements are met.**";
  // Everything the Architect cited for each requirement is shown, met or not: the unmet ones first, each by itself.
  return [
    heading,
    ...unmet.map((r) => `**${str(r.requirementId)} is not met.**\n\n${cited(r.evidence)}`),
    ...rest.map((r) => `**${str(r.requirementId)} ${said(r)}.**\n\n${cited(r.evidence)}`),
    ...(standing(delivery) === "met" ? [] : [`**The delivery instructions ${said(delivery)}:**\n\n${cited(delivery.evidence)}`]),
    ...(str(o.ownerDecision) ? [`**For you to decide:** ${str(o.ownerDecision)}`] : []),
  ].join("\n\n");
}

/**
 * Where a result of the Architect's stands. Only an unmet one it classed as the work's own fault is "not met"; one put down to access or
 * tools was not verified, and one with no cause is neither. Nothing absent (no delivery result) counts against the work.
 * @param {Record<string, unknown>} r
 */
const standing = (r) => (r.result === "unmet" ? (r.cause === "implementation" ? "defect" : r.cause === "operational" ? "open" : "unsure")
  : r.result === "unverified" ? "open" : "met");

/** @param {Record<string, unknown>} r */
const said = (r) => ({ defect: r.requirementId === undefined ? "are not right" : "is not met",
  unsure: r.requirementId === undefined ? "were reported not right, cause not established" : "was reported not met, cause not established",
  open: `could not be verified${r.cause === "operational" ? ": access or a tool stood in the way" : ""}`,
  met: str(r.result) })[standing(r)];

/** What the Architect cited, as one line, for the activity list. @param {unknown} evidence */
const reasons = (evidence) => rows(evidence).map((e) => str(e.ref)).filter(Boolean).join("; ") || "no reason was given";

/** What the Architect cited, one to a line. @param {unknown} evidence */
const cited = (evidence) => rows(evidence).map((e) => `- ${str(e.kind) === "file" ? "File: " : str(e.kind) === "note" ? "" : `${str(e.kind)}: `}${str(e.ref)}`).join("\n") || "- no reason was given";

/** The Architect's latest assessment begun by then, if it did not pass. @param {AssignmentModel} m @param {string} at */
function rejectedAssessment(m, at) {
  const last = m.panels.architect.runs.filter((r) => r.step === "ARCHITECT_ASSESSMENT" && r.status === "completed" && r.startedAt <= at).at(-1);
  const o = obj(last?.output);
  if (!last || o.overall !== "fail") return null;
  const delivery = obj(o.delivery);
  return { at: last.startedAt, text: [
    ...(standing(delivery) === "met" ? [] : [`**The delivery instructions ${said(delivery)}:**\n\n${cited(delivery.evidence)}`]),
    ...rows(o.results).filter((r) => standing(r) !== "met").map((r) => `**Requirement ${str(r.requirementId)} ${said(r)}:**\n\n${cited(r.evidence)}`),
    ...(str(o.ownerDecision) ? [`**The owner was asked to decide:** ${str(o.ownerDecision)}`] : []),
  ].join("\n\n") };
}

/** @type {Record<string, string>} */
const RUN_PROBLEM = {
  blocked: "reported that it is blocked.",
  failed: "could not finish this step.",
  invalid: "sent a reply that is not a valid report, so it was not accepted.",
  interrupted: "was interrupted before finishing.",
  discarded: "finished after the assignment had changed, so the result was set aside.",
};

/** @type {Record<string, { text: string, tone: Item["tone"], level?: Item["level"] }>} */
const STATE_LINE = {
  PAUSE: { text: "Paused.", tone: "" },
  RESUME: { text: "Resumed.", tone: "" },
  HALT: { text: "Halted.", tone: "bad", level: "warning" },
  CLEAR_HALT: { text: "Halt cleared.", tone: "" },
  OWNER_ACCEPTED: { text: "Assignment complete.", tone: "done" },
  OWNER_REJECTED: { text: "The assignment was rejected and closed.", tone: "bad", level: "warning" },
  OWNER_ABANDONED: { text: "The assignment was ended unfinished. It was not accepted.", tone: "bad", level: "warning" },
  BOUND_EXCEEDED: { text: "A limit was reached and the assignment stopped.", tone: "bad", level: "warning" },
  AGENT_FAILED: { text: "The assignment stopped because a step failed.", tone: "bad", level: "error" },
};

/** @param {Role} role @param {AssignmentModel} m @param {Note[]} notes @returns {Item[]} */
export function conversationFor(role, m, notes) {
  /** @type {Array<Item & { rank: number }>} */
  const items = [];
  /** @param {number} rank @param {string} key @param {string} at @param {ItemKind} kind @param {Item["from"]} from @param {string} title @param {string} text @param {Item["tone"]} [tone] @param {Pick<Item, "level" | "files">} [more] */
  const add = (rank, key, at, kind, from, title, text, tone = "", more = {}) => items.push({ rank, key, at, kind, from, title, text, tone, ...more });

  for (const run of m.panels[role].runs) {
    const given = handover(m, run);
    if (given) add(RANK.handover, `${run.id}-h`, run.startedAt, "handover", given.from, given.title, given.text);
    if (run.status === "running") continue;
    const at = run.endedAt ?? run.startedAt;
    if (run.status === "completed") add(RANK.response, `${run.id}-r`, at, "agent", role, ROLE_NAME[role], reply(run));
    else add(RANK.response, `${run.id}-r`, at, "system", "nexus", "", `The ${role} ${RUN_PROBLEM[run.status] ?? "did not finish."}`, "bad", { level: "error" });
  }
  for (const r of m.panels.control.requests) {
    if (requestRole(m, r) !== role) continue;
    if (r.status === "pending" || r.status === "awaiting_confirmation") {
      add(RANK.waiting, `${r.id}-w`, r.createdAt, "system", "nexus", "", `Waiting for you to decide on ${decisionSubject(m, r.requestedDecision)}.`, "waiting");
    } else if ((r.status === "approved" || r.status === "rejected") && r.resolvedAt) {
      add(RANK.decision, `${r.id}-d`, r.resolvedAt, "owner", "owner", "You", ownerSentence(m, r));
    }
  }
  for (const t of m.panels.control.transitions) {
    const line = STATE_LINE[t.event];
    if (line) add(RANK.state, `t${t.seq}`, t.at, "system", "nexus", "", line.text, line.tone, line.level ? { level: line.level } : {});
  }
  notes.forEach((n, i) => { if (n.role === role) add(RANK.note, `note-${i}`, n.at, "note", "owner", "Not sent. Demonstration only.", n.text, "", n.files?.length ? { files: n.files } : {}); });

  // Why the step of this role is not being run, said in its own panel.
  const step = m.panels.control.assignment;
  if (step.held && STEP_ROLE[step.state] === role && !step.running) {
    add(RANK.waiting, `held-${step.state}`, step.updatedAt, "system", "nexus", "", `${step.held.retryable ? "Waiting to start" : "Cannot start"}: ${step.held.reason}${step.held.fix ? ` ${step.held.fix.how}` : ""}`, "waiting", step.held.retryable ? {} : { level: "warning" });
  }

  return items.sort((x, y) => compare(x.at, y.at) || x.rank - y.rank).map(({ rank: _rank, ...item }) => item);
}

/**
 * What sort of message this is, for its appearance and its label.
 * @param {Item} item @returns {"owner" | "agent" | "handover" | "system" | "note" | "approval" | "warning" | "error"}
 */
export function messageType(item) {
  if (item.kind !== "system") return item.kind;
  if (item.level) return item.level;
  return item.tone === "waiting" ? "approval" : "system";
}

/** @param {Role} role @param {AssignmentModel} m @returns {Status} */
export function panelStatus(role, m) {
  const c = m.panels.control;
  const a = c.assignment;
  /** @param {string} label @param {Status["tone"]} tone */
  const s = (label, tone) => ({ label, tone, busy: tone === "working" });
  if (c.halted || a.state === "HALTED") return s("Halted", "stopped");
  if (a.state === "PAUSED") return s("Paused", "stopped");
  const mine = STEP_ROLE[a.state] === role;
  if (mine && a.running) return s("Working", "working");
  if (mine && a.unrecoveredRun) return s("Interrupted", "bad");
  if (a.state === "ACCEPTED") return s("Completed", "done");
  if (a.state === "REJECTED" || a.state === "FAILED") return s("Stopped", "bad");
  if (mine && a.held) return a.held.retryable ? s("Waiting", "next") : s("Blocked", "bad");
  if (a.state === "BLOCKED" && c.approval && requestRole(m, c.approval) === role) return s("Blocked", "bad");
  if (c.approval && requestRole(m, c.approval) === role) return s("Waiting for you", "waiting");
  if (mine) return s("Up next", "next");
  return s("Idle", "idle");
}

/** @type {Record<string, string>} */
const DECISION_DETAIL = {
  approve_requirements: "Approve the requirements and the architect's plan.",
  accept_candidate: "Accept the finished work, or reject it.",
  retry_step: "A step is blocked. Allow a retry, or reject the assignment.",
  resume_interrupted_step: "A step was interrupted. Allow it to run again, or reject the assignment.",
  extend_correction_limit: "The correction limit is reached. Allow one more cycle, or reject.",
  acknowledge_interrupted_run: "A run was interrupted. Acknowledge it before the work can continue.",
};

/** @type {Record<string, string>} */
const STEP_DETAIL = {
  ARCHITECTURE_ASSESSMENT: "Planning the work from the requirements.",
  IMPLEMENTATION: "Building from the approved plan.",
  INDEPENDENT_REVIEW: "Reviewing the candidate independently.",
  VERIFICATION_BRIEFING: "Preparing the Reviewer's instructions.",
  CORRECTION: "Correcting what the review found.",
  ARCHITECT_ASSESSMENT: "Checking the candidate against the requirements.",
};

/** The one-line answer to "what is happening and do you need me?". @param {AssignmentModel} m @returns {Headline} */
export function headline(m) {
  const c = m.panels.control;
  const a = c.assignment;
  /** @param {string} title @param {string} detail @param {Status["tone"]} tone @param {Headline["holder"]} [holder] */
  const h = (title, detail, tone, holder = null) => ({ title, detail, tone, holder });
  if (c.halted || a.state === "HALTED") return h("Halted", "Nothing runs until you clear the halt.", "stopped");
  if (a.state === "ACCEPTED") return h("Complete", "You accepted this work.", "done");
  if (a.state === "REJECTED") return h("Rejected", "This assignment is closed.", "bad");
  if (a.state === "FAILED") return h("Stopped", "This assignment cannot continue.", "bad");
  if (a.state === "PAUSED") return h("Paused", "Resume when you are ready.", "stopped");
  if (c.approval) {
    const detail = c.approval.stage === "confirmation" ? "Confirm the acceptance to finish (step 2 of 2)." : DECISION_DETAIL[c.approval.requestedDecision] ?? "A decision is waiting.";
    return h("Your decision is needed", detail, "waiting", "owner");
  }
  if (c.finishedWork?.length && !a.running) return h("Finished work is waiting", "Use it, or allow the step to run again. Nothing is repeated until you choose.", "waiting", "owner");
  if (a.unrecoveredRun && !a.running) return h("A run was interrupted", "Recover it to continue.", "bad");
  if (a.state === "ASSIGNED") return h("Not started", "Press Start to give it to the architect.", "idle");
  const role = STEP_ROLE[a.state];
  if (!role) return h(humanize(a.state), a.blockReason ?? "", "waiting");
  if (a.running) return h(`${ROLE_NAME[role]} is working`, STEP_DETAIL[a.state] ?? "", "working", role);
  if (a.held?.retryable) return h(`Waiting to start the ${role}`, a.held.reason, "next", role);
  if (a.held) {
    const fix = a.held.fix;
    const blocked = h(`Blocked: the ${role} cannot start`, fix ? `${a.held.reason}. ${fix.how}` : a.held.reason, "waiting", "owner");
    return fix ? { ...blocked, fix: { ...fix, role } } : blocked;
  }
  return h(`Ready for the ${role}`, "Press Continue to run the next step.", "next", role);
}

/** @type {Record<string, string>} */
const EVENT_LINE = {
  START: "Started. The architect has the requirements.",
  ARCHITECTURE_COMPLETED: "Architect finished the plan.",
  REQUIREMENTS_APPROVED: "You approved the requirements and the plan.",
  IMPLEMENTATION_COMPLETED: "Implementer produced a candidate.",
  REVIEW_BRIEFED: "Architect told the Reviewer what to verify.",
  REVIEW_PASSED: "Reviewer passed the candidate.",
  CORRECTION_COMPLETED: "Implementer submitted a correction.",
  CORRECTION_LIMIT_REACHED: "Correction limit reached.",
  ASSESSMENT_PASSED: "Architect confirmed the requirements are met.",
  ASSESSMENT_FAILED: "Architect did not pass the work.",
  DELIVERY_REJECTED: "Architect rejected the delivery instructions.",
  OWNER_ACCEPTED: "You accepted the work. Assignment complete.",
  OWNER_REJECTED: "You rejected the assignment.",
  OWNER_ABANDONED: "You ended the assignment unfinished. It was not accepted.",
  PAUSE: "You paused the work.",
  RESUME: "You resumed the work.",
  HALT: "You halted all work.",
  CLEAR_HALT: "You cleared the halt.",
  AGENT_BLOCKED: "An agent reported that it is blocked.",
  OUTPUT_INVALID: "A reply was not a valid report and was not accepted.",
  AGENT_FAILED: "A step failed.",
  BOUND_EXCEEDED: "A limit was reached and the assignment stopped.",
  INTERRUPT_DETECTED: "A run was interrupted.",
  RECOVER_RETRY: "You allowed the interrupted step to run again.",
  UNBLOCK_RETRY: "You allowed a retry.",
  EXTEND_CORRECTION_LIMIT: "You allowed one more correction.",
  ASSESSMENT_CORRECTION: "Architect found requirements not met. Sent back to the Implementer.",
  LIMIT_REVIEW_REQUESTED: "A step is unfinished at its turn limit. The Architect looks at it.",
  IMPLEMENTATION_CONTINUED: "The Implementer continues the unfinished step.",
  CORRECTION_CONTINUED: "The Implementer continues the unfinished correction.",
  NO_PROGRESS: "The same requirements keep being rejected. Waiting for you.",
  LIMIT_RECOVERED: "You reopened the assignment.",
  DECISIONS_REQUESTED: "Permissions wait for the Architect's decision.",
  DECISIONS_GRANTED: "Architect allowed what was asked. The Implementer continues.",
  DECISIONS_CLOSED: "Architect decided. The work goes to review.",
  DECISIONS_ESCALATED: "A permission needs your decision.",
  DECISIONS_OWNER_GRANTED: "You allowed the command. The Implementer continues.",
  ASSESSMENT_SENT_TO_CORRECTION: "You sent the Architect's findings to the Implementer.",
  SUSPENDED_RUN_INTERRUPTED: "A run was interrupted while the work was suspended.",
  RECOVERY_ACKNOWLEDGED: "You acknowledged the interrupted run.",
};

/** @param {AssignmentModel} m @returns {Array<{ at: string, text: string, tone: Item["tone"] }>} */
export function activityFeed(m) {
  return m.panels.control.transitions.map((t) => {
    let text = EVENT_LINE[t.event] ?? humanize(t.event);
    // The stop-only grant of a signed-out page is not the owner signing anything.
    if (t.event === "HALT" && t.actor === "owner:halt-without-sign-in") text = "All work was halted without signing in.";
    if (t.event === "REVIEW_FAILED") {
      const review = m.panels.reviewer.runs.filter((r) => r.status === "completed" && r.startedAt <= t.at).at(-1);
      text = `Reviewer found ${count(rows(obj(review?.output).findings).filter((f) => f.severity === "blocking").length, "blocking issue")}.`;
    }
    if (t.event === "DELIVERY_REJECTED") {
      const last = m.panels.architect.runs.filter((r) => r.step === "ARCHITECT_ASSESSMENT" && r.status === "completed" && r.startedAt <= t.at).at(-1);
      text = `Architect rejected the delivery instructions: ${reasons(obj(obj(last?.output).delivery).evidence)}. Sent back to the Implementer.`;
    }
    return { at: t.at, text, tone: STATE_LINE[t.event]?.tone ?? "" };
  });
}

/** @param {AssignmentModel} m @returns {Array<{ label: string, value: string }>} */
export function workSummary(m) {
  const current = m.panels.implementer.candidates.find((c) => c.current);
  const verdict = m.panels.reviewer.verdicts.at(-1);
  const verified = m.panels.reviewer.verification.at(-1);
  const corrections = m.panels.implementer.runs.filter((r) => r.step === "CORRECTION" && r.status === "completed").length;
  const review = !verdict ? "Not reviewed yet"
    : verdict.verdict === "pass" ? (corrections ? `Passed after ${count(corrections, "correction")}` : "Passed")
      : `Not passed, ${count(verdict.findingCount, "finding")}`;
  return [
    { label: "Implementation", value: current ? `Candidate ${current.ordinal}, ${count(current.changes.length, "file")} changed` : "Nothing yet" },
    { label: "Review", value: review },
    { label: "Verification", value: verified ? `${verified.results.filter((r) => r.result === "met").length} of ${verified.results.length} requirements met` : "Not verified yet" },
  ];
}

/** Assignments that became complete between two polls. @param {Overview | null} before @param {Overview} after */
export function newlyCompleted(before, after) {
  if (!before) return [];
  return after.projects.flatMap((p) => p.assignments
    .filter((a) => a.state === "ACCEPTED" && before.projects.find((x) => x.id === p.id)?.assignments.some((x) => x.id === a.id && x.state !== "ACCEPTED"))
    .map((a) => ({ projectId: p.id, assignmentId: a.id, title: a.title })));
}

/** @type {Record<string, string>} */
const REFUSAL = {
  HALTED: "Everything is halted. Clear the halt first.",
  ILLEGAL_TRANSITION: "That isn't possible in the assignment's current state.",
  RUN_IN_FLIGHT: "An agent is already working on this assignment.",
  GATE_CLOSED: "Controls are disabled: NEXUS could not confirm that this is its own data folder. Restart NEXUS: if it will not start, it prints why.",
  STALE_REQUEST: "That decision is out of date. Review the current request.",
  DUPLICATE_DECISION: "That decision was already recorded.",
  CONFIRMATION_UNAVAILABLE: "The second step is no longer available. You can only reject this request.",
  RECOVERY_REQUIRED: "An earlier run was left unfinished. Recover it first.",
};

/** A refusal in words. @param {unknown} body */
export function friendlyError(body) {
  const e = obj(obj(body).error);
  const code = str(e.code);
  if (REFUSAL[code]) return REFUSAL[code];
  const message = str(e.message);
  return message ? `The request was refused: ${message.slice(0, 200)}` : "The request was refused.";
}

/** Long enough that the conversation shows its beginning and lets the owner open the rest. @param {string} text */
export const isLong = (text) => text.length > 900 || text.split("\n").length > 24;
