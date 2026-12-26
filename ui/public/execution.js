// @ts-check
// Local execution (NEXUS-05), the pure part: what the server's model of adapters, permissions and records means in words,
// which choices a role's ceiling allows, and the sentences that say what is simulated and what is real. It decides
// nothing: the server checks every change again. All strings from the server may originate from an agent.

import { formatTime, humanize, isProduct } from "./view.js";

/** @typedef {"architect" | "implementer" | "reviewer"} Role */
/** @typedef {"Simulated" | "Connected" | "Ready" | "Restricted" | "Unsupported" | "Configuration required" | "Running" | "Interrupted"} Status */
/** @typedef {{ workspace: "none" | "read" | "write", terminal: "none" | "verify" | "develop", browser: boolean }} Permissions */
/** @typedef {{ id: string, label: string, available: boolean, why: string }} Capability */
/** @typedef {{ adapter: string, environment: string, permissions: Permissions, ceiling: Permissions, status: Status, reason: string, capabilities: Capability[], stage: string, guarantees: string[] }} RoleModel */
/** @typedef {{ id: string, name: string, selectable: boolean, note: string }} Choice */
/** @typedef {{ id: string, projectId: string, assignmentId: string, runId: string, role: Role | null, kind: string, summary: string, outcome: string, startedAt: string, endedAt: string | null, pid: number | null }} ExecutionRecord */
/** @typedef {{ id: string, kind: string, label: string, bytes: number, createdAt: string, runId: string }} Evidence */
/** @typedef {{ kind: string, role: Role, pid: number, startedAt: string }} RunningProcess */
/**
 * @typedef {{ id: string, workspace: string | null, location: string | null, visibleBrowser: boolean, roles: Record<Role, RoleModel>,
 *   running: Role[], processes: RunningProcess[], records: ExecutionRecord[], evidence: Evidence[],
 *   selected?: boolean, problem?: string | null,
 *   unfinishedSwitch?: { from: string, to: string, differing: string[], kept: string[] } | null }} ExecutionProject
 */
/** @typedef {{ enabled: boolean, adapters: Choice[], environments: Choice[], folders: string[], project: ExecutionProject | null }} ExecutionModel */

/** @type {Role[]} */
export const ROLES = ["architect", "implementer", "reviewer"];

export const HONEST = "AI reasoning is simulated. File, program and browser actions in this project are real, on this computer.";
export const OFF = "Local execution is off: NEXUS reads, writes and runs nothing on this computer.";
export const HOW_TO_START = "To switch it on, stop NEXUS, start it again with: npm run ui:execution, and open the address it prints.";
/** The server sends at most this many records and pieces of evidence, newest first. */
export const SHOWN = 60;

/** Whether work in this project really acts on the computer. @param {ExecutionModel | null | undefined} model */
export function usesFixture(model) {
  const p = model?.enabled ? model.project : null;
  return !!p && ROLES.some((r) => p.roles[r].adapter === "fixture");
}

/** @param {ExecutionModel | null | undefined} model */
export const isBusy = (model) => !!model?.enabled && !!model.project && (model.project.running.length > 0 || model.project.processes.length > 0);

/** The model is asked for again while something can change it; otherwise once is enough. @param {ExecutionModel | null | undefined} model */
export const needsPolling = (model) => usesFixture(model) || isBusy(model);

/** @param {Status | string} status */
export const statusClass = (status) => `xs-${String(status).toLowerCase().replaceAll(" ", "-")}`;

/**
 * The one collapsed line about a project: a status only where something local is there to have one.
 * @param {ExecutionModel | null | undefined} model @returns {{ status: Status | null, line: string }}
 */
export function cardSummary(model) {
  if (!model?.project) return { status: null, line: "Checking this computer\u2026" };
  if (!model.enabled) return { status: null, line: "Local execution is off" };
  const p = model.project;
  if (isBusy(model)) {
    const n = p.processes.length;
    return { status: "Running", line: n ? `${n} process${n === 1 ? "" : "es"} running` : `The ${p.running.join(" and ")} is working` };
  }
  // The application: a role works through its provider connection in the project's workspace. Nothing is simulated, and nothing says it is.
  if (isProduct()) return { status: null, line: !p.workspace ? "No workspace: nothing can run in this project" : p.records.length ? "Workspace ready; earlier local records are kept" : "Workspace ready for provider runs" };
  if (!usesFixture(model)) return { status: null, line: p.records.length ? "Simulated now; earlier records are kept" : "Simulated project: nothing runs here" };
  const local = ROLES.map((r) => p.roles[r]).filter((r) => r.adapter === "fixture");
  /** @type {Status[]} */
  const worst = ["Interrupted", "Configuration required", "Unsupported", "Restricted"];
  const status = worst.find((s) => local.some((r) => r.status === s)) ?? "Ready";
  if (status === "Interrupted" || status === "Configuration required") return { status, line: local.find((r) => r.status === status)?.reason ?? "" };
  const shots = p.evidence.filter((e) => e.kind === "screenshot").length;
  const records = p.records.length >= SHOWN ? `${SHOWN}+ records` : `${p.records.length} record${p.records.length === 1 ? "" : "s"}`;
  return { status, line: p.records.length || shots ? `${shots} screenshot${shots === 1 ? "" : "s"}, ${records}` : "Nothing has run yet" };
}

/** What to say beside a decision in a project whose actions are real. @param {string} requestedDecision */
export function decisionNote(requestedDecision) {
  return requestedDecision === "accept_candidate"
    ? "The reasoning was simulated. The files, test runs and browser checks behind this were real, on this computer."
    : "Work in this project is real on this computer: once it continues, fixed scripts write files, run programs and use a browser. Their reasoning is simulated.";
}

/** @type {Array<[Permissions["workspace"], string]>} */
const WORKSPACE = [["none", "No access"], ["read", "Read only"], ["write", "Read and change files"]];
/** @type {Array<[Permissions["terminal"], string]>} */
const TERMINAL = [["none", "No programs"], ["verify", "Tests, servers and read-only git"], ["develop", "Also scripts and git changes"]];

/** @param {Array<[string, string]>} levels @param {string} ceiling */
const upTo = (levels, ceiling) => (ceiling === "none" ? null : levels.slice(0, levels.findIndex(([v]) => v === ceiling) + 1).map(([value, label]) => ({ value, label })));

/** Only what the role's ceiling allows is offered; null means there is nothing to choose. @param {RoleModel} role */
export function accessChoices(role) {
  return { workspace: upTo(WORKSPACE, role.ceiling.workspace), terminal: upTo(TERMINAL, role.ceiling.terminal), browser: role.ceiling.browser };
}

/** @param {string[]} folders */
export function workspaceOptions(folders) {
  return [
    { value: "", label: isProduct() ? "No workspace (nothing can run without one)" : "No workspace (simulated only)" },
    { value: "new", label: "A new, empty workspace" },
    ...folders.map((f) => ({ value: `folder:${f}`, label: `Existing folder ${f}` })),
  ];
}

/** A refusal in the server's own words. @param {unknown} json */
export function refusalText(json) {
  const error = typeof json === "object" && json !== null ? /** @type {{ error?: { message?: unknown } }} */ (json).error : undefined;
  const message = typeof error?.message === "string" ? error.message : "";
  return message ? `Refused: ${message.slice(0, 300)}` : "The request was refused.";
}

/** @type {Record<string, string>} */
const KIND = {
  session: "Run", process: "Program", refusal: "Refused", "file-write": "File written", "file-delete": "File deleted", browser: "Browser",
  "workspace-changed": "Files changed during review", registration: "Workspace", permissions: "Settings", cleanup: "Cleanup", recovery: "Recovery",
  "branch-switch": "Branch switch",
};

/** @param {ExecutionRecord} r @returns {"" | "bad" | "waiting" | "working"} */
function toneOf(r) {
  if (r.kind === "refusal" || r.kind === "workspace-changed") return "bad";
  if (["failed", "timeout", "BROWSER_FAILED", "spawn-failed"].includes(r.outcome)) return "bad";
  if (["cancelled", "interrupted", "stopped", "still-alive"].includes(r.outcome)) return "waiting";
  return r.outcome === "running" ? "working" : "";
}

/** @param {ExecutionRecord[]} records @param {(iso: string) => string} [time] how to write an instant; UTC, as recorded, by default */
export function recordRows(records, time = formatTime) {
  return records.map((r) => ({
    id: r.id, kind: r.kind, runId: r.runId, pid: r.pid, summary: r.summary, outcome: r.outcome,
    what: r.kind === "cleanup" && r.outcome === "stopped" ? "Stopped" : KIND[r.kind] ?? humanize(r.kind),
    who: r.role ? humanize(r.role) : "NEXUS",
    when: time(r.startedAt).slice(11),
    tone: toneOf(r),
  }));
}

/** @typedef {import("../../src/ui/model.js").AssignmentModel} AssignmentModel */
/** A screenshot's entry, with whatever more the server records about it. @typedef {Evidence & { role?: Role, assignmentId?: string, candidateId?: string, candidateDigest?: string, viewport?: { width: number, height: number } | string }} Shot */
/** @typedef {{ role: Role | null, assignmentId: string | null, candidate: { ordinal: number | null, id: string, digest: string | null } | null, viewport: string | null }} ShotFacts */

/**
 * The note the browser wrote beside a screenshot: same run, same name. Two of a name in one run are told apart by order.
 * @param {Evidence} shot @param {Evidence[]} items
 */
export function metadataOf(shot, items) {
  const alike = (/** @type {string} */ kind, /** @type {string} */ label) => items.filter((e) => e.kind === kind && e.runId === shot.runId && e.label === label)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return alike("note", `metadata: ${shot.label}`)[alike("screenshot", shot.label).findIndex((e) => e.id === shot.id)];
}

/**
 * A screenshot with what its note records. A note that is unreadable, of another kind or about another image adds nothing.
 * @param {Shot} shot @param {string | null} text @returns {Shot}
 */
export function describedShot(shot, text) {
  let note;
  try { note = JSON.parse(text ?? "null"); } catch { return shot; }
  if (note?.schema !== "nexus.screenshot-metadata/1" || note.screenshot?.bytes !== shot.bytes) return shot;
  const { role, assignmentId } = note.owner ?? {};
  const candidate = typeof note.candidate === "string" ? note.candidate : "";
  return {
    ...shot,
    ...(ROLES.includes(role) ? { role } : {}),
    ...(typeof assignmentId === "string" && assignmentId ? { assignmentId } : {}),
    ...(candidate.startsWith("sha256:") ? { candidateDigest: candidate } : candidate ? { candidateId: candidate } : {}),
    ...(note.viewport ? { viewport: note.viewport } : {}),
  };
}

/**
 * Which agent took a screenshot, which candidate it shows and at what size, from the record only. The label is text an
 * agent chose, so nothing is read out of it; what is not recorded stays null.
 * @param {Shot} item @param {ExecutionRecord[]} records @param {AssignmentModel[]} models @returns {ShotFacts}
 */
export function screenshotFacts(item, records, models) {
  const record = records.find((r) => r.runId === item.runId && r.role);
  let role = item.role ?? record?.role ?? null;
  let assignmentId = item.assignmentId ?? record?.assignmentId ?? null;
  /** @type {ShotFacts["candidate"]} */
  let candidate = item.candidateId ? { ordinal: null, id: item.candidateId, digest: item.candidateDigest ?? null }
    : item.candidateDigest ? { ordinal: null, id: item.candidateDigest.slice(0, 19), digest: null } : null;
  for (const m of models) {
    const { architect, implementer, reviewer, control } = m.panels;
    const run = [...architect.runs, ...implementer.runs, ...reviewer.runs].find((r) => r.id === item.runId);
    if (run) { role ??= run.role; assignmentId ??= control.assignment.id; }
    // A reviewer's run is tied to what it reviewed by its verdict; an implementer's by the candidate it produced.
    const reviewed = reviewer.verdicts.find((v) => v.runId === item.runId)?.candidateId;
    const found = implementer.candidates.find((c) => (item.candidateId ? c.id === item.candidateId
      : item.candidateDigest ? c.digest === item.candidateDigest : c.runId === item.runId || c.id === reviewed));
    if (found) candidate = { ordinal: found.ordinal, id: found.id, digest: found.digest };
  }
  const size = item.viewport;
  const viewport = typeof size === "string" ? size : size && Number(size.width) && Number(size.height) ? `${Number(size.width)} \u00d7 ${Number(size.height)}` : null;
  return { role, assignmentId, candidate, viewport };
}

/** The file name one downloaded screenshot gets. @param {string} projectId @param {{ id: string, label: string }} item */
export function screenshotName(projectId, item) {
  const slug = (/** @type {string} */ text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return ["nexus", slug(projectId), slug(item.label), slug(item.id)].filter(Boolean).join("-") + ".png";
}

// ---- resource limits -------------------------------------------------------------------------------------------------

/**
 * The limits as a person reads them. `per` is how many of the server's units make one shown unit.
 * @type {ReadonlyArray<{ key: string, label: string, unit: string, per: number }>}
 */
export const LIMIT_FIELDS = Object.freeze([
  { key: "memoryMb", label: "Memory", unit: "MB", per: 1 },
  { key: "cpuPercent", label: "Processor share", unit: "%", per: 1 },
  { key: "processes", label: "Processes at once", unit: "", per: 1 },
  { key: "durationMs", label: "Time per program", unit: "seconds", per: 1000 },
  { key: "outputBytes", label: "Output per program", unit: "MB", per: 1024 * 1024 },
  { key: "diskMb", label: "Disk written per run", unit: "MB", per: 1 },
  { key: "concurrentProjects", label: "Projects running at once", unit: "", per: 1 },
  { key: "concurrentAgents", label: "Agents running at once", unit: "", per: 1 },
  { key: "browserInstances", label: "Browsers open at once", unit: "", per: 1 },
  { key: "agentTurns", label: "Agent turns per assignment", unit: "", per: 1 },
  { key: "assignmentMinutes", label: "Run time per assignment", unit: "minutes", per: 1 },
  { key: "correctionCycles", label: "Correction cycles per assignment", unit: "", per: 1 },
]);

/** A stored value in the unit shown, at most three decimals; nothing when it is not set, "no limit" where there is none (sent as null). @param {string} key @param {number | null | undefined} value */
export function showLimit(key, value) {
  const per = LIMIT_FIELDS.find((f) => f.key === key)?.per ?? 1;
  return value === undefined ? "" : value === null || !Number.isFinite(value) ? "no limit" : String(Math.round((value / per) * 1000) / 1000);
}

/**
 * What one level's boxes say, in the server's units. A blank box leaves that limit unset. A value that cannot be sent is
 * named, and then nothing is sent: a level is replaced as a whole, so dropping one would clear it.
 * @param {Record<string, string>} typed @param {Record<string, number>} set what the level holds now
 * @param {Readonly<Record<string, readonly [number, number]>>} ranges
 * @returns {{ limits: Record<string, number> } | { problem: string }}
 */
export function limitsToSend(typed, set, ranges) {
  /** @type {Record<string, number>} */
  const limits = {};
  for (const { key, label, unit, per } of LIMIT_FIELDS) {
    const text = String(typed[key] ?? "").trim();
    if (text === "") continue;
    const held = set[key];
    const value = held !== undefined && text === showLimit(key, held) ? held : per === 1 ? Number(text) : Math.round(Number(text) * per);
    const [low, high] = ranges[key] ?? [0, Number.MAX_SAFE_INTEGER];
    if (!Number.isInteger(value) || value < low || value > high) {
      return { problem: `${label} must be ${unit ? "" : "a whole number "}from ${showLimit(key, low)} to ${showLimit(key, high)}${unit ? ` ${unit}` : ""}.` };
    }
    limits[key] = value;
  }
  return { limits };
}
