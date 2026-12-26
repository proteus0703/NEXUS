// @ts-check
// Pure view helpers for the NEXUS operational UI. No DOM, no network, no clock: everything here is a function of its
// arguments, so it can be tested in Node without a browser. All strings it handles may come from an agent and are untrusted;
// callers must render them as text only.

/** @typedef {import("../../src/ui/model.js").RunView} RunView */
/** @typedef {import("../../src/ui/model.js").ApprovalView} ApprovalView */
/** @typedef {import("../../src/ui/model.js").Controls} Controls */
/** @typedef {import("../../src/ui/model.js").ActivityItem} ActivityItem */
/** @typedef {import("../../src/ui/model.js").AssignmentCore} AssignmentCore */

export const SYNTHETIC_LABEL = "SYNTHETIC OWNER - demonstration only, not authentication";

/** Stages drawn in the progress strip. Display only: the engine's transition table is the authority on the workflow. */
export const STAGES = [
  "ASSIGNED", "ARCHITECTURE_ASSESSMENT", "REQUIREMENTS_APPROVAL", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW",
  "ARCHITECT_ASSESSMENT", "AWAITING_OWNER_APPROVAL", "ACCEPTED",
];

/** @param {string} s @param {number} n */
export function clipText(s, n) {
  const text = String(s);
  return text.length <= n ? text : `${text.slice(0, Math.max(0, n - 1))}\u2026`;
}

/** "2026-12-17T10:00:03.000Z" -> "2026-12-17 10:00:03" (UTC, as recorded). @param {string | null | undefined} iso */
export function formatTime(iso) {
  if (typeof iso !== "string" || iso === "") return "";
  return iso.replace("T", " ").replace(/\.\d+Z?$/, "").replace(/Z$/, "");
}

/** "sha256:5376ab8a3a7d..." -> "sha256:5376ab8a3a7d\u2026" @param {string | null | undefined} d */
export function shortDigest(d) {
  if (typeof d !== "string" || d === "") return "";
  const colon = d.indexOf(":");
  const algo = colon >= 0 ? d.slice(0, colon + 1) : "";
  return `${algo}${d.slice(algo.length, algo.length + 12)}${d.length > algo.length + 12 ? "\u2026" : ""}`;
}

/** "ARCHITECTURE_ASSESSMENT" -> "Architecture assessment" @param {string} s */
export function humanize(s) {
  const t = String(s).toLowerCase().replaceAll("_", " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** CSS class for a workflow state chip. @param {string} state */
export function stateClass(state) {
  if (state === "ACCEPTED") return "state-done";
  if (state === "REJECTED" || state === "FAILED") return "state-bad";
  if (state === "PAUSED" || state === "HALTED" || state === "INTERRUPTED") return "state-suspended";
  if (state === "BLOCKED" || state === "REQUIREMENTS_APPROVAL" || state === "AWAITING_OWNER_APPROVAL") return "state-waiting";
  if (state === "ASSIGNED") return "state-idle";
  return "state-active";
}

/**
 * The progress strip. A suspended or blocked assignment is shown at the stage it will return to.
 * @param {Pick<AssignmentCore, "state" | "suspendedFrom" | "retryState">} a
 * @returns {Array<{ name: string, status: "done" | "current" | "todo" }>}
 */
export function stageStrip(a) {
  let at = a.state;
  if ((at === "PAUSED" || at === "HALTED") && a.suspendedFrom) at = a.suspendedFrom;
  if ((at === "BLOCKED" || at === "INTERRUPTED") && a.retryState) at = a.retryState;
  if (at === "CORRECTION") at = "INDEPENDENT_REVIEW";
  const index = STAGES.indexOf(at);
  return STAGES.map((name, i) => ({ name, status: index < 0 ? "todo" : i < index ? "done" : i === index ? "current" : "todo" }));
}

/**
 * One line describing what a run produced. Defensive: the output is untrusted and may be any shape.
 * @param {string} step @param {unknown} output
 */
export function summarizeOutput(step, output) {
  if (output === null || output === undefined) return "";
  if (typeof output !== "object" || Array.isArray(output)) return clipText(String(JSON.stringify(output)), 160);
  /** @type {Record<string, unknown>} */
  const o = /** @type {Record<string, unknown>} */ (output);
  const n = (/** @type {unknown} */ v) => (Array.isArray(v) ? v.length : 0);
  if (step === "ARCHITECTURE_ASSESSMENT") return `plan: ${clipText(String(o.summary ?? ""), 100)} (${n(o.tasks)} task(s))`;
  if (step === "IMPLEMENTATION" || step === "CORRECTION") return `${clipText(String(o.summary ?? ""), 80)} (${n(o.changes)} change(s))`;
  if (step === "VERIFICATION_BRIEFING") return "what the Reviewer is to verify";
  if (step === "INDEPENDENT_REVIEW") return `verdict ${String(o.verdict ?? "?")}, ${n(o.findings)} finding(s)`;
  if (step === "DELEGATION_DECISION") return `${n(o.decisions)} permission decision(s)`;
  if (step === "CONTINUATION_DECISION") return `unfinished step: ${String(o.next ?? "?")}`;
  if (step === "ARCHITECT_ASSESSMENT") return `assessment ${String(o.overall ?? "?")} over ${n(o.results)} requirement(s)`;
  return clipText(String(JSON.stringify(output)), 160);
}

/**
 * A simulated transcript for one role: the request NEXUS made and what came back, per run.
 * @param {RunView[]} runs
 * @returns {Array<{ at: string, speaker: "nexus" | "agent" | "note", text: string }>}
 */
export function transcript(runs) {
  /** @type {Array<{ at: string, speaker: "nexus" | "agent" | "note", text: string }>} */
  const lines = [];
  for (const r of runs) {
    lines.push({ at: r.startedAt, speaker: "nexus", text: `${humanize(r.step)} (attempt ${r.attempt}, cycle ${r.cycle}) - run ${r.id}` });
    if (r.status === "running") { lines.push({ at: r.startedAt, speaker: "note", text: "working..." }); continue; }
    const outcome = `${r.status}${r.turns === null ? "" : `, ${r.turns} turn(s)`}`;
    const detail = r.error ? clipText(r.error, 240) : summarizeOutput(r.step, r.output);
    lines.push({ at: r.endedAt ?? r.startedAt, speaker: "agent", text: detail ? `${outcome}: ${detail}` : outcome });
  }
  return lines;
}

/** @type {Record<string, string>} */
const DECISION_LABEL = {
  approve_requirements: "Approve requirements snapshot and the architect's plan",
  accept_candidate: "Accept the candidate (high impact)",
  retry_step: "Retry the blocked step",
  resume_interrupted_step: "Resume the interrupted step",
  extend_correction_limit: "Allow one more correction cycle",
  acknowledge_interrupted_run: "Acknowledge the interrupted run (the pause or halt stays in place)",
};
/** @param {string} requestedDecision */
export function decisionLabel(requestedDecision) {
  return DECISION_LABEL[requestedDecision] ?? humanize(requestedDecision);
}

/**
 * What the owner is told about one provider prompt that waits. @param {{ tool: string, role: string, cut: boolean }} p
 * @param {string} project the project's name @param {number} leftMs how long the owner still has @returns {string}
 */
export function promptLine(p, project, leftMs) {
  const left = Math.max(0, Math.ceil(leftMs / 1000));
  return `The provider's program (${p.role} of ${project}) asks to use its own tool ${p.tool}. Answer within ${left} s; no answer is a refusal.${p.cut ? " The request is longer than is shown here." : ""}`;
}

/** Said beside every Reject button: rejection ends the assignment, and there are ways to stop that do not. */
export const REJECT_NOTE = "Rejecting is final. To stop without ending the assignment, use Pause or Halt.";

/**
 * The buttons of the synthetic approval card. Every label carries "(synthetic)".
 * @param {ApprovalView} approval @param {Controls} controls
 * @returns {Array<{ action: "approve" | "reject" | "confirm", label: string, enabled: boolean, danger: boolean }>}
 */
export function approvalActions(approval, controls) {
  /** @type {Array<{ action: "approve" | "reject" | "confirm", label: string, enabled: boolean, danger: boolean }>} */
  const out = [];
  if (approval.stage === "confirmation") {
    out.push({ action: "confirm", label: "Step 2 of 2: confirm acceptance (synthetic)", enabled: controls.confirm, danger: false });
  } else {
    const verb = approval.recovery ? "Acknowledge" : approval.requestedDecision === "accept_candidate" ? "Accept, step 1 of 2" : "Approve";
    out.push({ action: "approve", label: `${verb} (synthetic)`, enabled: controls.approve, danger: false });
  }
  out.push({ action: "reject", label: "Reject (synthetic)", enabled: controls.reject, danger: true });
  return out;
}

/**
 * Text for a refused or failed request.
 * @param {unknown} body
 */
export function errorText(body) {
  if (typeof body === "object" && body !== null && "error" in body) {
    const e = /** @type {{ error?: unknown }} */ (body).error;
    if (typeof e === "object" && e !== null) {
      const { code, message } = /** @type {{ code?: unknown, message?: unknown }} */ (e);
      return `REFUSED ${String(code ?? "ERROR")}: ${clipText(String(message ?? ""), 300)}`;
    }
  }
  return "REFUSED: the server returned an unexpected response";
}

/** @param {ActivityItem} item @param {(iso: string) => string} [time] how to write its instant; UTC, as recorded, by default */
export function activityLine(item, time = formatTime) {
  return `${time(item.at).slice(11)}  [${item.source}] ${item.text}`;
}

/**
 * Pretty JSON for a run output, bounded. Never throws.
 * @param {unknown} value @param {number} limit
 */
export function jsonPreview(value, limit = 4000) {
  let text;
  try { text = JSON.stringify(value, null, 2); } catch { text = undefined; }
  return clipText(text ?? String(value), limit);
}

/**
 * A stable fingerprint used to skip re-rendering when nothing changed.
 * @param {unknown} value
 */
export function fingerprint(value) {
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

/**
 * Assignment key used in the page's location hash: "DEMO-1/A-2".
 * @param {string} projectId @param {string} assignmentId
 */
export function selectionToHash(projectId, assignmentId) {
  return `#${encodeURIComponent(projectId)}/${encodeURIComponent(assignmentId)}`;
}
/**
 * The overview and configuration as NEXUS has them now. `reached` is true only for NEXUS's own answers: `api` throws for
 * anything else. A refusal of NEXUS's own (signed out, say) is an answer, with nothing read.
 * @template {{ status: number, json: unknown }} A
 * @param {(path: string) => Promise<A>} api
 */
export async function readWorkspace(api) {
  const lost = { reached: false, o: undefined, c: undefined, overview: undefined, config: undefined };
  try {
    const [o, c] = await Promise.all([api("/api/overview"), api("/api/config")]);
    /** @param {unknown} json */
    const given = (json) => (typeof json === "object" && json !== null && /** @type {{ ok?: unknown }} */ (json).ok === true ? /** @type {{ result?: unknown }} */ (json).result : undefined);
    const overview = /** @type {import("../../src/ui/model.js").Overview | undefined} */ (given(o.json));
    const config = /** @type {import("../../src/ui/model.js").ConfigPayload | undefined} */ (given(c.json));
    if (overview !== undefined && !Array.isArray(overview?.projects)) return lost;
    return { reached: true, o, c, overview, config };
  } catch {
    return lost;
  }
}

/** @param {string} hash @returns {{ projectId: string, assignmentId: string } | null} */
export function selectionFromHash(hash) {
  const m = /^#([^/]+)\/([^/]*)$/.exec(hash);
  if (!m || m[1] === undefined || m[2] === undefined) return null;
  try { return { projectId: decodeURIComponent(m[1]), assignmentId: decodeURIComponent(m[2]) }; } catch { return null; }
}

/**
 * The control to return the keyboard to after a redraw: only one whose name picks it out, never a namesake that would act on
 * something else.
 * @template T @param {T[]} items @param {string} name @param {(item: T) => string} nameOf @returns {T | undefined}
 */
export function onlyNamed(items, name, nameOf) {
  const found = items.filter((i) => nameOf(i) === name);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Where a project's evidence package is asked for. A picture cannot be checked or redacted, so screenshots are named only
 * when the owner ticked for them.
 * @param {string} projectId @param {string} timeZone @param {boolean} screenshots
 */
export function exportPath(projectId, timeZone, screenshots) {
  return `/api/export?project=${encodeURIComponent(projectId)}&timeZone=${encodeURIComponent(timeZone)}${screenshots ? "&screenshots=include" : ""}`;
}

/** The package's fingerprint as the server sent it, or null: nothing else is shown as one. @param {string | null} header */
export const manifestDigest = (header) => (header !== null && /^[0-9a-f]{64}$/.test(header) ? header : null);

/**
 * The waiting question as the panel draws it: expert mode has its own block, and the other one is hidden there.
 * @param {(id: string) => HTMLElement} byId @param {boolean} expert @returns {HTMLElement | null}
 */
export function decisionCard(byId, expert) {
  return /** @type {HTMLElement | null} */ (expert ? byId("panel-control").querySelector(".approval") : byId("decision").querySelector(".decision"));
}

/**
 * The keyboard goes to the decision's heading, never to a button. Then the last button is scrolled into view where it was
 * not: on a small screen the buttons stand below the text they answer.
 * @param {Element} card @param {HTMLElement} title
 */
export function bringToDecision(card, title) {
  card.scrollIntoView?.({ block: "nearest" });
  title.tabIndex = -1;
  title.focus();
  const buttons = card.querySelectorAll("button");
  buttons[buttons.length - 1]?.scrollIntoView({ block: "nearest" });
}

let productUse = false;
/**
 * Whether the page shows the application as it is used: the owner signed in and work runs through real provider connections. Nothing is then
 * called simulated, because nothing is: a role has a provider connection or is Not configured. Set by the page from what the server says.
 * False in the synthetic test and demonstration environment, whose wording is unchanged.
 * @param {boolean} on
 */
export function setProduct(on) { productUse = on === true; }
export const isProduct = () => productUse;

/**
 * Token counts in words. Input includes what the model read again from its cache; that part is said where the provider said it.
 * @param {{ inputTokens: number, outputTokens: number, cachedInputTokens?: number, cachedPartial?: boolean }} u
 */
export function tokensLine(u) {
  return `${u.inputTokens} input tokens${u.cachedInputTokens === undefined ? "" : u.cachedPartial ? ` (at least ${u.cachedInputTokens} of them read again from cache; not every report said)` : ` (${u.cachedInputTokens} of them read again from cache)`} and ${u.outputTokens} output tokens`;
}
