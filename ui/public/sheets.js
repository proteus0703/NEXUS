// @ts-check
// The dialogs: the decision inbox, team presets, projects, limits and the evidence export (providers and connections are in providers.js). Each returns a
// title and its content. Typed text is kept in the draft, so a redraw loses nothing. Nothing here grants an approval:
// the inbox only opens the decision where it is made.

import { effectiveTimeZone, el, kv, zoneNote } from "./dom.js";
import { picker } from "./picker.js";
import { choiceEditor, field, input } from "./config-editor.js";
import { connectionSheet, providersSheet } from "./providers.js";
import { defaultStanding } from "./wizard.js";
import { accessSheet, blueprintSettings, compareSheet, evidenceSheet, newWorkspaceFields, resourceSection, workspaceSettings } from "./execution-view.js";
import { decisionLabel, isProduct, tokensLine } from "./view.js";
import { ageText, choiceProblem, withProvider } from "./workspace.js";

/** @typedef {import("../../src/ui/model.js").ConfigPayload} ConfigPayload */
/** @typedef {import("../../src/ui/model.js").Overview} Overview */
/** @typedef {import("../../src/ui/model.js").AgentChoice} AgentChoice */
/** @typedef {import("../../src/ui/model.js").Role} Role */
/** @typedef {Record<string, unknown>} Draft */
/** @typedef {import("./execution.js").ExecutionModel} ExecutionModel */
/**
 * @typedef {{ overview: Overview, config: ConfigPayload, projectId: string | null, ages: Map<string, number>, draft: Draft,
 *   post: (path: string, body: Record<string, unknown>, done?: string) => Promise<Record<string, unknown> | undefined>,
 *   show: (name: string, draft?: Draft) => void, redraw: () => void, close: () => void,
 *   openDecision: (projectId: string, assignmentId: string) => void, selectProject: (projectId: string) => void, selectAssignment: (projectId: string, assignmentId: string) => void,
 *   execution: ExecutionModel | null, refusal: string,
 *   picture: (projectId: string, evidenceId: string, label: string) => Node,
 *   evidenceText: (projectId: string, evidenceId: string) => Promise<string | null>,
 *   download: (projectId: string, evidenceId: string, name: string) => void,
 *   assignmentOf: (projectId: string, assignmentId: string) => Promise<import("../../src/ui/model.js").AssignmentModel | null>,
 *   setup: SetupReport | null, preferences: import("../../src/ui/model.js").Preferences | null,
 *   save: (patch: Record<string, unknown>) => void, checkSetup: () => void,
 *   operational?: boolean, account?: Node | null,
 *   providerRecord?: (path: string) => Promise<unknown>, resetWindows?: () => void,
 *   resources?: import("./execution-view.js").ResourceLimits | null,
 *   exportEvidence: (projectId: string, screenshots: boolean) => Promise<{ name: string, digest: string | null } | undefined>,
 *   saveResources: (projectId: string | null, limits: Record<string, number>) => void }} Ui
 */
/** The server's read-only account of what was detected (GET /api/setup). @typedef {{ mode: string, sections: Array<{ id: string, title: string, items: Array<{ label: string, state: string, detail: string, action?: string, usable?: string }> }> }} SetupReport */
/** @typedef {{ title: string, body: Node[] }} Sheet */

/** @type {Role[]} */
const ROLES = ["architect", "implementer", "reviewer"];
/** @type {Record<Role, string>} */
const ROLE = { architect: "Architect", implementer: "Implementer", reviewer: "Reviewer" };
/** @type {Record<string, string>} */
const BILLING = { local: "local, no cost", subscription: "subscription", usage: "usage billed", credits: "paid credits", unknown: "billing unknown" };

/** @param {string} text @param {() => void} onclick @param {string} [kind] @param {boolean} [disabled] @param {string} [name] */
const button = (text, onclick, kind = "", disabled = false, name = undefined) => el("button", { type: "button", class: kind, text, onclick, disabled, label: name });
/** @param {string} text */
const note = (text) => el("p", { class: "quiet", text });
/** @param {...(Node | null)} nodes */
const actions = (...nodes) => el("div", { class: "actions" }, ...nodes);

/** The dialog's own way on or out, held in view while the dialog scrolls. Never a section's action. @param {...(Node | null)} nodes */
const footer = (...nodes) => el("div", { class: "actions dialog-footer" }, ...nodes);

/** A number typed into the draft, or what it was before. @param {unknown} v @param {number} fallback */
const whole = (v, fallback) => (String(v).trim() !== "" && Number.isInteger(Number(v)) ? Number(v) : fallback);
/**
 * A count of runs: emptied means none.
 * @param {unknown} v @param {number | null} fallback
 */
const runCount = (v, fallback) => (String(v ?? "").trim() === "" ? null : Number.isInteger(Number(v)) ? Number(v) : fallback);

// ---- decisions -----------------------------------------------------------------------------------------------------------

/** @param {Ui} ui @returns {Sheet} */
export function inboxSheet(ui) {
  const list = ui.overview.pending;
  return {
    title: list.length === 1 ? "1 decision waiting" : `${list.length} decisions waiting`,
    body: list.length === 0 ? [note("Nothing is waiting for you.")] : [
      note(`${ui.operational ? "" : "Approvals here are synthetic. "}Open a decision to see its evidence and answer it in Engineering Control.`),
      ...list.map((p) => el("article", { class: "inbox-item" },
        el("header", null, el("strong", { text: decisionLabel(p.requestedDecision) }), el("span", { class: `tag ${p.highImpact ? "warn" : ""}`.trim(), text: p.highImpact ? "High impact" : "Decision" })),
        el("dl", { class: "facts" },
          el("dt", { text: "Project" }), el("dd", { text: p.projectName }),
          el("dt", { text: "Assignment" }), el("dd", { text: p.assignmentTitle }),
          el("dt", { text: "Asked by" }), el("dd", { text: ROLE[p.role] }),
          el("dt", { text: "What it does" }), el("dd", { text: p.impact }),
          el("dt", { text: "Summary" }), el("dd", { text: p.summary }),
          el("dt", { text: "Waiting" }), el("dd", { text: ageText(ui.ages.get(p.requestId) ?? 0) }),
          el("dt", { text: "State" }), el("dd", { text: p.status === "awaiting_confirmation" ? "Step 1 recorded, awaiting confirmation" : "Awaiting your decision" })),
        actions(button("Open decision", () => ui.openDecision(p.projectId, p.assignmentId), "primary", false, `Open the decision for ${p.assignmentTitle} in ${p.projectName}`)))),
    ],
  };
}

// ---- team presets --------------------------------------------------------------------------------------------------------

/** @param {ConfigPayload} config @param {AgentChoice} c */
function describe(config, c) {
  const provider = config.providers.find((p) => p.id === c.providerId);
  const model = provider?.models.find((m) => m.id === c.modelId);
  const effort = model?.efforts.find((e) => e.id === c.effort)?.label;
  const connection = config.connections.find((x) => x.id === c.connectionId);
  return `${model?.name ?? c.modelId}${effort ? `, ${effort.toLowerCase()} effort` : ""}${connection ? ` on ${connection.name}` : ""} (${provider?.name ?? c.providerId}, ${BILLING[connection?.billing?.[c.modelId] ?? model?.billing ?? "unknown"]})`;
}

/** A team to start a new preset from: each role on the first connection that works. @param {ConfigPayload} config */
function blankTeam(config) {
  const first = config.connections.find((c) => c.status === "connected");
  const choice = withProvider(config, { providerId: "", connectionId: "", modelId: "", effort: null }, first?.providerId ?? "openai");
  return { architect: { ...choice }, implementer: { ...choice }, reviewer: { ...choice } };
}

/** @param {Ui} ui @returns {Sheet} */
export function presetsSheet(ui) {
  const { config, draft } = ui;
  const current = ui.overview.projects.find((p) => p.id === ui.projectId);
  return {
    title: "Team presets",
    body: [
      note("A preset names a provider, connection, model and effort for each role. It holds no credential. Applying it copies the team into a project for later runs."),
      actions(button("New preset", () => ui.show("preset", { name: "", team: blankTeam(config) }), "primary")),
      ...config.presets.map((p) => el("section", { class: "preset" },
        el("header", null, el("strong", { text: p.name }), p.problems.length ? el("span", { class: "tag warn", text: "Needs attention", title: p.problems.join("; ") }) : null),
        el("dl", { class: "facts" }, ...ROLES.flatMap((r) => [el("dt", { text: ROLE[r] }), el("dd", { text: describe(config, p.team[r]) })])),
        actions(
          current ? button(`Apply to ${current.name}`, () => { void ui.post("/api/preset-apply", { projectId: current.id, presetId: p.id }, `${p.name} applies to later runs of ${current.name}.`); }, "", p.problems.length > 0, `Apply ${p.name} to ${current.name}`) : null,
          button("Edit", () => ui.show("preset", { id: p.id, name: p.name, team: structuredClone(p.team) }), "quiet-button", false, `Edit ${p.name}`),
          button("Duplicate", () => ui.show("preset", { name: `${p.name} copy`, team: structuredClone(p.team) }), "quiet-button", false, `Duplicate ${p.name}`),
          draft.removing === p.id
            ? button("Confirm removal", () => { draft.removing = null; void ui.post("/api/preset-remove", { id: p.id }, "Preset removed. Projects keep their teams."); }, "danger")
            : button("Remove", () => { draft.removing = p.id; ui.redraw(); }, "quiet-button", false, `Remove ${p.name}`)))),
    ],
  };
}

/** @param {Ui} ui @returns {Sheet} */
export function presetSheet(ui) {
  const { config, draft } = ui;
  const team = /** @type {Record<Role, AgentChoice>} */ (draft.team);
  return {
    title: draft.id ? "Edit preset" : "New preset",
    body: [
      input(draft, "name", "Preset name", { placeholder: "Night shift team" }),
      el("div", { class: "role-columns" }, ...ROLES.map((r) => el("fieldset", { class: `role-${r}` },
        el("legend", { text: ROLE[r] }),
        ...choiceEditor(config, team[r], ROLE[r], (next) => { team[r] = next; ui.redraw(); })))),
      note("The same model may fill several roles. Each role still has its own identity, session and permissions."),
      footer(
        button("Save preset", () => { void ui.post("/api/preset-save", { ...(draft.id ? { id: draft.id } : {}), name: draft.name, team }, "Preset saved.").then((r) => { if (r) ui.show("presets"); }); }, "primary", ROLES.some((r) => choiceProblem(config, team[r]) !== null)),
        button("Cancel", () => ui.show("presets"))),
    ],
  };
}

// ---- projects and limits -----------------------------------------------------------------------------------------------

/** How long the destination box has been left alone before the drive is asked. */
const FREE_SPACE_WAIT_MS = 300;

/** @param {Ui} ui @param {((path: string) => Promise<unknown>) | undefined} [get] reads the provider record, to check the default team @returns {Sheet} */
export function newProjectSheet(ui, get = ui.providerRecord) {
  const { config, draft } = ui;
  // In the application a project always has a destination of the owner's choosing: the start of a new one is a new folder somewhere.
  if (isProduct() && ui.execution?.enabled && !draft.workspace) { draft.workspace = "path"; draft.createFolder = draft.mode !== "existing"; }
  // A workspace is offered only while local execution is on.
  const workspace = ui.execution?.enabled ? String(draft.workspace ?? "") : "";
  const testApp = workspace !== "" && draft.testApp === true;
  const makes = workspace === "path" && draft.createFolder === true;
  const blueprint = ui.execution?.enabled ? String(draft.blueprint ?? "").trim() : "";
  const onDisk = workspace === "" ? "Nothing is created on disk."
    : workspace === "new" ? "Its workspace folder is created on this computer, inside NEXUS's execution folder."
      : workspace === "path" ? (makes ? "One new, empty folder is made for it where you say." : "It works in your existing folder, where it is.")
        : "It works in an existing folder on this computer.";
  // What is about to be used, said in full before anything is created. It follows the destination as it is typed: it is drawn
  // again by itself, never the whole sheet, which would replace the box and lose the owner's place in it.
  const destination = () => (workspace === "path" ? String(draft.path ?? "").trim() : "");
  const summary = el("div", { class: "sheet-group" });
  /** @type {HTMLButtonElement} */
  let createButton;
  // The answer is drawn by whichever drawing of the sheet is current when it comes.
  const ask = () => {
    const path = destination();
    if (!path || draft.freeFor === path) return;
    draft.freeFor = path;
    draft.free = undefined;
    draft.folderProblem = undefined;
    void ui.post("/api/host-folders", { path }).then((r) => {
      if (draft.freeFor !== path) return;
      draft.free = r?.freeBytes;
      draft.folderProblem = /** @type {{ problem?: string | null } | undefined} */ (r?.listing)?.problem;
      /** @type {(() => void) | undefined} */ (draft.paint)?.();
    });
  };
  const paint = () => {
    const path = destination();
    const known = path !== "" && draft.freeFor === path;
    const rows = [
      known && draft.free !== undefined ? ["Free space there", el("span", { text: draft.free === null ? "Not available: check that the drive is connected" : sizeText(Number(draft.free)) })] : null,
      // A folder that is to exist already is said not to; one that is to be made is not there yet by design.
      known && !makes && draft.folderProblem ? ["Folder", el("span", { class: "warn", text: String(draft.folderProblem) })] : null,
      workspace === "path" ? ["Project folder", el("span", { class: "mono path", text: path ? `${path}${makes ? " (new, made by NEXUS)" : " (existing, used where it is)"}` : "Not given yet" })] : null,
      blueprint ? ["Blueprint folder", el("span", { class: "mono path", text: `${blueprint} (read only)` })] : null,
    ].filter((row) => row !== null);
    const shown = rows.length > 0;
    summary.hidden = !shown;
    summary.replaceChildren(...(shown ? [el("h3", { text: "What will be used" }), kv(/** @type {Array<[string, Node]>} */ (rows))] : []));
    createButton.disabled = (workspace === "path" && path === "") || (useTeam && workspace !== "" && data === null);
  };
  const retype = () => {
    clearTimeout(/** @type {number | undefined} */ (draft.freeWait));
    draft.freeWait = setTimeout(() => { draft.freeWait = undefined; ask(); }, FREE_SPACE_WAIT_MS);
    paint();
  };
  // The default team of the setup wizard: offered for a project with a workspace, and set through the same request as by hand.
  const saved = ui.overview.providerSetup?.operational ? /** @type {Array<[Role, string]>} */ (ROLES.flatMap((role) => { const id = ui.preferences?.defaultTeam?.[role]; return id ? [[role, id]] : []; })) : [];
  const useTeam = draft.useTeam !== false;
  // What each saved default is now, from the provider record: said before the project is made.
  if (saved.length && get && draft.providers === undefined) {
    draft.providers = null;
    void get("/api/providers").catch(() => null).then((data) => { draft.providers = data ?? false; ui.redraw(); });
  }
  const data = /** @type {import("../../src/runner/model.js").ProvidersModel | null | false | undefined} */ (get ? draft.providers : false);
  const standings = data ? saved.map(([role, id]) => ({ role, ...defaultStanding(data, id) })) : [];
  const team = saved.filter(([role]) => standings.find((s) => s.role === role)?.state !== "removed");
  const toggle = button("Use my default team", () => { draft.useTeam = !useTeam; ui.redraw(); }, "quiet-button");
  toggle.setAttribute("aria-pressed", String(useTeam));
  const create = async () => {
    const made = await ui.post("/api/project-create", { name: draft.name ?? "", requirements: draft.requirements ?? "", presetId: draft.presetId ?? "", ...(workspace ? { workspace, testApp } : {}), ...(workspace === "path" ? { path: destination(), ...(makes ? { createFolder: true } : {}) } : {}), ...(blueprint ? { blueprint } : {}) }, "Project created.");
    if (!made) return;
    const projectId = String(made.projectId);
    if (workspace && useTeam) for (const [role, connectionId] of team) await ui.post("/api/provider-role", { projectId, role, connectionId });
    ui.selectProject(projectId);
  };
  draft.paint = paint;
  if (!draft.freeWait) ask(); // a path that came from Browse, or from before: nothing is being typed
  const sheet = {
    title: "New project",
    body: [
      note(`A ${ui.operational ? "new" : "synthetic"} project: it gets its own requirements, team, history and approvals. ${onDisk}`),
      input(draft, "name", "Project name", { placeholder: "Address book" }),
      testApp ? note("The built-in application's own three requirements are used.")
        : input(draft, "requirements", "Requirements, one per line", { placeholder: "Finds items by name.", multiline: true }),
      // Operational use with providers: each role is configured from its own panel, once the project exists. The demonstration's presets are not offered.
      ui.overview.providerSetup?.operational ? note("After creating it, configure each role with the button on its panel. Nothing runs for a role until you do. Each assignment then says what it requires.")
        : field("Team", picker({
          label: "Team preset", value: String(draft.presetId ?? ""),
          options: [{ value: "", label: "Default team" }, ...config.presets.map((p) => ({ value: p.id, label: p.name, disabled: p.problems.length > 0 }))],
          onPick: (v) => { draft.presetId = v; ui.redraw(); },
        })),
      ...(saved.length ? [actions(toggle), note(workspace ? team.length ? `${useTeam ? "Set" : "Not set"} for this project: ${team.map(([role]) => ROLE[role]).join(", ")}. You can change each on its panel.` : "None of your default team can be set." : "Your default team is set on a project that has a workspace: choose one below, or set the roles later."),
        data === null ? note("Checking your default team...") : null,
        data === false && get ? note("The provider record could not be read, so your default team was not checked.") : null,
        ...standings.filter((s) => s.state !== "ready").map((s) => el("p", { class: "warn", text: s.state === "removed" ? `${ROLE[s.role]}: its saved connection has been removed. It is not set on the project.` : `${ROLE[s.role]}: ${s.text}` }))] : []).filter((n) => n !== null),
      ...newWorkspaceFields(ui, retype),
      summary,
      ...(ui.refusal ? [el("p", { class: "warn", text: ui.refusal })] : []),
      footer(
        createButton = /** @type {HTMLButtonElement} */ (button("Create project", () => void create(), "primary")),
        button("Cancel", () => ui.close())),
    ],
  };
  paint();
  return sheet;
}

// ---- assignments --------------------------------------------------------------------------------------------------------

const PARAGRAPHS = "Each paragraph (separated by an empty line) is one requirement the plan and the review must cover.";
const REQUIRES = "Requirements and instructions";

/** @param {Ui} ui @returns {Sheet} */
export function newAssignmentSheet(ui) {
  const { draft } = ui;
  const project = ui.overview.projects.find((p) => p.id === draft.projectId);
  if (!project) return { title: "New assignment", body: [note("That project is no longer listed.")] };
  return {
    title: "New assignment",
    body: [
      note(`In "${project.name}". The project's requirements apply to it as well; say here what this task is to deliver and how it is judged. ${PARAGRAPHS}`),
      input(draft, "title", "Assignment title", { placeholder: "CSV export" }),
      input(draft, "requirements", REQUIRES, { multiline: true, rows: 12, placeholder: "What to build, what to deliver and the acceptance criteria." }),
      ...(ui.refusal ? [el("p", { class: "warn", text: ui.refusal })] : []),
      footer(
        button("Create assignment", () => {
          void ui.post("/api/assignments", { projectId: project.id, title: String(draft.title ?? "").trim(), requirements: String(draft.requirements ?? "") }, "Assignment created.")
            .then((made) => { if (made) ui.selectAssignment(project.id, String(made.assignmentId)); });
        }, "primary"),
        button("Cancel", () => ui.close())),
    ],
  };
}

/** View / edit: what the assignment requires, the project's requirements beside it and every revision. @param {Ui} ui @returns {Sheet} */
export function assignmentSheet(ui) {
  const { draft } = ui;
  const record = /** @type {import("../../src/ui/model.js").AssignmentRequirements} */ (draft.record);
  const planned = record.state !== "ASSIGNED";
  const locked = record.refusal !== null;
  const text = input(draft, "requirements", REQUIRES, { multiline: true, rows: 12 });
  if (locked) text.querySelector("textarea")?.setAttribute("readonly", "");
  const name = input(draft, "title", "Assignment title");
  if (record.final) name.querySelector("input")?.setAttribute("readonly", "");
  return {
    title: "View / edit assignment",
    body: [
      record.refusal ? el("p", { class: "warn", text: `${record.refusal.charAt(0).toUpperCase()}${record.refusal.slice(1)}.` }) : null,
      !locked && planned ? el("p", { class: "warn", text: "Saving changed requirements voids the plan and its approval and returns the assignment to the Architect. Files already in the workspace and the record of earlier runs stay as they are." }) : null,
      record.work.runs > 0 ? note(`Work so far: ${record.work.runs} run(s), ${record.work.candidates} implementation candidate(s). The files they left are in the project's workspace.`) : null,
      name, text, note(PARAGRAPHS),
      el("h3", { text: "Project requirements" }),
      record.projectRequirements.length ? el("ul", null, ...record.projectRequirements.map((q) => el("li", { text: q.text }))) : note("This project states none of its own."),
      el("h3", { text: "Revision history" }),
      el("ol", null, ...record.revisions.map((v) => el("li", null,
        el("div", { class: "quiet", text: `Revision ${v.number}${v.current ? " (current)" : ""}, ${v.frozenAt.slice(0, 16).replace("T", " ")} UTC` }),
        el("pre", { class: "revision", text: v.requirements || "No requirements of its own." })))),
      ...(ui.refusal ? [el("p", { class: "warn", text: ui.refusal })] : []),
      footer(
        record.final ? null : button("Save", () => {
          void ui.post("/api/assignment-revise", { projectId: draft.projectId, assignmentId: draft.assignmentId, title: String(draft.title ?? "").trim(), requirements: String(draft.requirements ?? "") }, "Saved.")
            .then((saved) => { if (saved) ui.close(); });
        }, "primary"),
        button(record.final ? "Close" : "Cancel", () => ui.close())),
    ].filter((node) => node !== null),
  };
}

/** @param {Ui} ui @returns {Sheet} */
export function projectSheet(ui) {
  const { config, draft } = ui;
  const p = ui.overview.projects.find((x) => x.id === draft.projectId);
  if (!p) return { title: "Project", body: [note("That project is no longer listed.")] };
  return {
    title: "Project settings",
    body: [
      input(draft, "name", "Project name"),
      actions(button("Rename", () => { void ui.post("/api/project-rename", { projectId: p.id, name: draft.name }, "Renamed."); })),
      el("h3", { text: "Team" }),
      el("dl", { class: "facts" }, ...ROLES.flatMap((r) => [el("dt", { text: ROLE[r] }), el("dd", { text: p.team[r].unconfigured ? "Not configured: use the button on its panel" : `${p.team[r].modelName}${p.team[r].effortLabel ? `, ${p.team[r].effortLabel.toLowerCase()} effort` : ""} on ${p.team[r].connectionName} (${p.team[r].providerName})` })])),
      ui.overview.providerSetup?.operational ? actions(button("Open Providers", () => ui.show("providers")))
        : field("Apply a preset to later runs", picker({
          label: "Apply a preset", value: "", placeholder: p.presetName ?? "Choose a preset",
          options: config.presets.map((x) => ({ value: x.id, label: x.name, disabled: x.problems.length > 0 })),
          onPick: (v) => { void ui.post("/api/preset-apply", { projectId: p.id, presetId: v }, "Preset applied to later runs."); },
        })),
      ...workspaceSettings(ui, p.id),
      ...blueprintSettings(ui, p),
      ...stepTimeSettings(ui, p),
      ...executionSettings(ui, p),
      ...artifactSettings(ui, p),
      ...storageSettings(ui, p),
      ...effortSection(ui, p),
      el("h3", { text: "Limits" }),
      input(draft, "agentSlots", "Agents working at once", { number: true }),
      input(draft, "maxRuns", "Runs allowed (empty: no limit)", { number: true }),
      input(draft, "budgetUnits", isProduct() ? "Budget of run units" : "Budget units", { number: true }),
      note(isProduct() ? `Used so far: ${p.runs} runs, ${p.units} units. Units are NEXUS's own count of runs, not money: the money limit is below.` : `Used so far: ${p.runs} runs, ${p.units} units. Units are a stand-in, not money.`),
      input(draft, "budgetUsd", "Money limit for provider runs, USD (empty: none)"),
      note("Held against what providers report as their estimate, over all of this project's provider runs. It is not a ceiling at the provider."),
      actions(button("Save limits", () => { void ui.post("/api/project-settings", { projectId: p.id, agentSlots: whole(draft.agentSlots, p.settings.agentSlots), maxRuns: runCount(draft.maxRuns, p.settings.maxRuns), budgetUnits: whole(draft.budgetUnits, p.settings.budgetUnits), ...moneyPatch(draft.budgetUsd, p.settings.budgetUsd) }, "Project limits saved."); }, "primary")),
      el("h3", { text: "Archive" }),
      note("Archiving hides the project and stops new work. Nothing is deleted."),
      actions(button(p.archived ? "Restore project" : "Archive project", () => { void ui.post("/api/project-archive", { projectId: p.id, archived: !p.archived }, p.archived ? "Project restored." : "Project archived."); })),
    ],
  };
}

const LEVEL_NAME = /** @type {Record<string, string>} */ ({ low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Maximum" });
const LEVEL_OPTIONS = Object.entries(LEVEL_NAME).map(([value, label]) => ({ value, label }));
const NO_CEILING = { value: "", label: "No ceiling" };

/** One decision in words. @param {Overview["projects"][number]["effort"]["history"][number]} row */
export function effortLine(row) {
  const what = row.status === "exempt" ? "left as configured (local model)" : row.status === "refused" ? "no permitted setting, nothing sent" : row.applied === null ? "no setting sent"
    : `${(LEVEL_NAME[row.applied] ?? row.applied).toLowerCase()} effort, ${row.mode === "auto" ? "automatic" : "fixed"}`;
  const used = row.usage === null ? "usage unknown" : tokensLine(row.usage);
  return `${ROLE[row.role]}, ${row.step.toLowerCase().replaceAll("_", " ")}: ${what}. ${row.rationale.join("; ")}. ${row.status === "refused" ? (row.via === "simulated" ? "Simulation only: no provider was asked or admitted, and no model was called" : "The provider program was not started") : row.via === "simulated" ? "Simulated: no model was called" : used}.`;
}

/**
 * How much reasoning effort this project's runs may use (NEXUS-10), what was chosen lately, and the approval a run is
 * waiting for. @param {Ui} ui @param {Overview["projects"][number]} p @returns {Node[]}
 */
function effortSection(ui, p) {
  const { settings, grants, history } = p.effort;
  const set = (/** @type {Record<string, unknown>} */ change) => { void ui.post("/api/effort-settings", { projectId: p.id, ...change }, "Effort settings saved."); };
  const escalate = (/** @type {string} */ assignmentId, /** @type {string | null} */ level) => { void ui.post("/api/effort-escalate", { projectId: p.id, assignmentId, level }, level === null ? "Approval taken back." : "Approved."); };
  const title = (/** @type {string} */ id) => p.assignments.find((a) => a.id === id)?.title ?? id;
  /** The latest decision of each assignment that wanted more than it may use without you. */
  const waiting = new Map(history.filter((r) => r.awaitingApproval !== null && !grants.some((g) => g.assignmentId === r.assignmentId)).map((r) => [r.assignmentId, r.awaitingApproval]));
  return [
    el("h3", { text: "Reasoning effort" }),
    note("Automatic effort is chosen per run from the task's words and step; no model is asked. Local models keep their own setting. A change applies from the next run."),
    field("Project ceiling", picker({ label: "Project effort ceiling", value: settings.ceiling ?? "", options: [NO_CEILING, ...LEVEL_OPTIONS], onPick: (v) => set({ ceiling: v || null }) })),
    ...ROLES.map((r) => field(`${ROLE[r]} ceiling`, picker({ label: `${ROLE[r]} effort ceiling`, value: settings.roleCeilings[r] ?? "", options: [NO_CEILING, ...LEVEL_OPTIONS], onPick: (v) => set({ roleCeilings: { [r]: v || null } }) }))),
    field("Ask me above", picker({ label: "Effort that needs approval", value: settings.approvalAbove, options: LEVEL_OPTIONS, onPick: (v) => set({ approvalAbove: v }) })),
    actions(button(settings.economy ? "Turn economy mode off" : "Turn economy mode on", () => set({ economy: !settings.economy }))),
    note(settings.economy ? "Economy mode is on: ordinary work runs one step lower. Security, data and architecture work is not lowered below high." : "Economy mode is off."),
    ...[...waiting].map(([id, level]) => actions(button(`Allow ${(LEVEL_NAME[String(level)] ?? String(level)).toLowerCase()} effort for "${title(id)}"`, () => escalate(id, String(level))))),
    ...grants.map((g) => actions(button(`Take back ${(LEVEL_NAME[g.level] ?? g.level).toLowerCase()} effort for "${title(g.assignmentId)}"`, () => escalate(g.assignmentId, null)))),
    ...(history.length ? [el("ul", { class: "plain" }, ...history.slice(0, 8).map((row) => el("li", { text: effortLine(row) })))] : [note("No run has been decided yet.")]),
  ];
}

/** @type {Array<[string, string]>} */
const EXECUTION = [["maxTurnsPerRun", "Turns in one provider run (Claude Code and Ollama; Codex takes no turn limit)"], ["maxAgentRuns", "Agent runs for one assignment"], ["maxStepAttempts", "Attempts at one step"], ["maxCorrectionCycles", "Correction cycles (5 unless you choose otherwise)"]];
/** What is typed: a number, "none" for no limit, or nothing for the project's own. Anything else goes as typed, for the server to refuse. @param {string} typed */
const limitValue = (typed) => (typed === "" ? "default" : typed.toLowerCase() === "none" ? null : Number.isFinite(Number(typed)) ? Number(typed) : typed);

/** How far an assignment is carried before the owner is asked. @param {Ui} ui @param {import("../../src/ui/model.js").ProjectSummary} p @returns {Node[]} */
function executionSettings(ui, p) {
  const { draft } = ui;
  const { limits, set } = p.executionLimits;
  const typed = (/** @type {number | null | undefined} */ v) => (v === undefined ? "" : v === null ? "none" : String(v));
  for (const [key] of EXECUTION) draft[key] ??= typed(set[key]);
  const save = () => {
    /** @type {Record<string, unknown>} */
    const change = {};
    for (const [key] of EXECUTION) {
      const value = String(draft[key] ?? "").trim();
      if (value !== typed(set[key])) change[key] = limitValue(value);
    }
    if (Object.keys(change).length > 0) void ui.post("/api/execution-policy", { projectId: p.id, ...change }, "Execution limits saved.");
  };
  return [
    el("h3", { text: "Advanced: execution limits" }),
    note("Provider defaults are recommended and need no setting: each provider's program then manages its own runs. Correction cycles are NEXUS's own and stop at 5 for you to decide; type another number, or none. Reaching one never ends an assignment: a run stopped at its turn limit is continued while it makes progress, and at the others the work waits for you. Type a number, none for no limit, or leave a box empty to keep the project's own."),
    note("Not changed here: a provider's own limits and subscription allowances, money limits, consent, and the safeguards on a run's output and on the computer."),
    el("dl", { class: "facts" }, ...EXECUTION.flatMap(([key, label]) => [el("dt", { text: label }), el("dd", { text: limits[key] === null ? (key === "maxCorrectionCycles" ? "No limit, as you chose" : "Provider default (no NEXUS limit)") : `${limits[key]}, a limit set in NEXUS` })])),
    ...EXECUTION.map(([key, label]) => input(draft, key, label)),
    actions(button("Save execution limits", save), button("Use provider defaults", () => {
      // Correction cycles go back to NEXUS's own default: none at all is only ever chosen by name.
      for (const [key] of EXECUTION) draft[key] = key === "maxCorrectionCycles" ? "" : "none";
      void ui.post("/api/execution-policy", { projectId: p.id, ...Object.fromEntries(EXECUTION.map(([key]) => [key, key === "maxCorrectionCycles" ? "default" : null])) }, "Provider defaults restored.");
    })),
  ];
}

const MINUTE = 60_000;
/** @type {Array<["project" | Role, string, string]>} */
const TIMED = [["project", "timeProject", "Every role, in minutes"], ["architect", "timeArchitect", "Architect only, in minutes"], ["implementer", "timeImplementer", "Implementer only, in minutes"], ["reviewer", "timeReviewer", "Reviewer only, in minutes"]];
/** A typed number of minutes in milliseconds; anything else goes as typed, for the server to refuse. @param {string} typed */
const milliseconds = (typed) => (Number.isFinite(Number(typed)) ? Math.round(Number(typed) * MINUTE) : typed);

/** Where generated files may be removed (runner/artifacts.ts). @param {Ui} ui @param {import("../../src/ui/model.js").ProjectSummary} p @returns {Node[]} */
function artifactSettings(ui, p) {
  const { draft } = ui;
  draft.artifactFolders ??= (p.artifactFolders ?? []).join(", ");
  const save = () => void ui.post("/api/artifact-folders", { projectId: p.id, folders: String(draft.artifactFolders ?? "").split(",").map((f) => f.trim()).filter(Boolean) }, "Folders saved.");
  return [
    el("h3", { text: "Generated files" }),
    note("Tests and builds can leave files in the project folder. In the folders named here (for example coverage, or var/jobhost), NEXUS deletes the files a run's commands made outside the plan. None by default."),
    input(draft, "artifactFolders", "Folders, separated by commas"),
    actions(button("Save folders", save)),
  ];
}

/** @param {number} bytes */
export function sizeText(bytes) {
  const units = ["bytes", "KiB", "MiB", "GiB", "TiB"];
  const at = bytes < 1024 ? 0 : Math.min(units.length - 1, Math.floor(Math.log2(bytes) / 10));
  return at === 0 ? `${bytes} bytes` : `${(bytes / 1024 ** at).toFixed(1)} ${units[at]}`;
}

/** A measured size, said as what it is. @param {{ bytes: number | null, basis: string, note?: string }} size */
const measuredText = (size) => size.bytes === null ? `Unavailable${size.note ? `: ${size.note}` : ""}` : `${sizeText(size.bytes)}${size.basis === "estimate" ? " (estimate)" : ""}`;

/**
 * What a project in a folder of the owner's takes up, its delivery folder, and Purge development files. Measured only when asked for.
 * @param {Ui} ui @param {import("../../src/ui/model.js").ProjectSummary} p @returns {Node[]}
 */
function storageSettings(ui, p) {
  const { draft } = ui;
  const shown = /** @type {import("../../src/runner/storage-model.js").ProjectStorage | undefined} */ (draft.storage);
  const load = () => void ui.post("/api/project-storage", { projectId: p.id }).then((r) => { if (r) { draft.storage = r; ui.redraw(); } });
  const head = [el("h3", { text: "Storage" }), actions(button(shown ? "Measure again" : "Show storage", load))];
  if (!shown) return head;
  const s = shown.storage;
  if (!s) return [...head, note("This project has no folder of your own, so its storage is not measured separately.")];
  const d = shown.delivered;
  const plan = shown.purge;
  const purged = /** @type {import("../../src/runner/storage-model.js").Purged | undefined} */ (draft.purged);
  const free = plan ? plan.files.reduce((sum, f) => sum + f.bytes, 0) : 0;
  const build = d?.assignmentId ?? shown.accepted;
  return [
    ...head,
    kv(/** @type {Array<[string, Node]>} */ ([
      ["Project folder", el("span", { class: "mono path", text: s.folder })],
      ["Free on its drive", el("span", { text: s.freeBytes === null ? "Unavailable" : sizeText(s.freeBytes) })],
      ...[["Project folder in all", s.total], ["Completed deliverable", s.completed], ["Temporary files and caches", s.temporary], ["Run folders", s.runFolders], ["Engineering history kept by NEXUS", s.history], ["Safely reclaimable", s.reclaimable], ...s.providers.map((x) => [x.provider, x]), ...(shown.allProjects ? [[`All ${shown.projects.length} projects with folders`, shown.allProjects]] : [])]
        .map(([label, size]) => [label, el("span", { text: measuredText(/** @type {import("../../src/runner/storage-model.js").Size} */ (size)) })]),
    ])),
    d === null ? note(shown.accepted ? "No delivery folder has been built yet." : "The delivery folder is built when an assignment is accepted.")
      : d.state === "complete" ? note(`Delivered to ${d.folder}.${d.extras.length ? ` Files there that NEXUS did not put there: ${d.extras.join(", ")}.` : ""}`)
        : el("p", { class: "warn", text: `The delivery folder ${d.folder} is not complete: ${d.problem ?? "building it was interrupted"}.` }),
    ...(d?.state === "complete" ? (d.notes ?? []).map((text) => note(text)) : []),
    ...(build ? [actions(button("Build the delivery folder", () => { void ui.post("/api/project-deliver", { projectId: p.id, assignmentId: build }).then((r) => { if (r) load(); }); }))] : []),
    ...(purged ? [purged.kept.length
      ? el("p", { class: "warn", text: `Purge was not complete. ${sizeText(purged.reclaimed)} recovered. Still there: ${purged.kept.map((k) => `${k.path} (${sizeText(k.bytes)}, ${k.why})`).join(", ")}.` })
      : note(`Purged ${purged.removed.map((r) => r.path).join(", ")}: ${sizeText(purged.reclaimed)} recovered.`)] : []),
    ...(plan && plan.files.length ? [
      note(`Purging removes ${plan.files.map((f) => `${f.path} (${sizeText(f.bytes)})`).join(", ")}, about ${sizeText(free)}. It keeps ${plan.keeps.join(", ")}.`),
      // The server asks for the password and lists exactly this before anything is deleted. What it then says is what is shown.
      actions(button("Purge development files", () => { void ui.post("/api/project-purge", { projectId: p.id, files: plan.files }).then((r) => { if (r) { draft.purged = r; load(); } }); })),
    ] : [note("Development files can be purged once every assignment of the project is accepted or rejected.")]),
  ];
}

/** How long one step may run in this project (D11). @param {Ui} ui @param {import("../../src/ui/model.js").ProjectSummary} p @returns {Node[]} */
function stepTimeSettings(ui, p) {
  const t = p.timeLimits;
  const { draft } = ui;
  for (const [name, key] of TIMED) draft[key] ??= t.set[name] === undefined ? "" : String((t.set[name] ?? 0) / MINUTE);
  const from = { role: "set for this role", project: "set for this project", installation: "the installation's maximum" };
  const save = () => {
    /** @type {Record<string, unknown>} */
    const change = {};
    for (const [name, key] of TIMED) {
      const typed = String(draft[key] ?? "").trim();
      const now = t.set[name];
      if (typed === "" ? now === undefined : milliseconds(typed) === now) continue;
      change[name] = typed === "" ? null : milliseconds(typed);
    }
    if (Object.keys(change).length > 0) void ui.post("/api/time-limits", { projectId: p.id, ...change }, "Time limits saved.");
  };
  return [
    el("h3", { text: "Time limit for one step" }),
    note(`A step that runs longer is stopped. No limit can pass ${t.maxText} (set under Limits). A change applies to runs that start afterwards.`),
    el("dl", { class: "facts" }, ...ROLES.flatMap((r) => [el("dt", { text: ROLE[r] }), el("dd", { text: `${t.roles[r].text}, ${t.roles[r].setBy === "installation" && t.roles[r].requestedMs === t.roles[r].ms ? "no time set, so the installation's longest" : from[t.roles[r].setBy]}` })])),
    ...TIMED.map(([, key, label]) => input(draft, key, label, { number: true })),
    note("Leave a box empty to set nothing of its own."),
    actions(button("Save time limits", save)),
  ];
}

/** The longest limit any step of any project may be given. @param {Ui} ui @returns {Node[]} */
function maxStepSetting(ui) {
  const max = ui.overview.maxStepMs;
  if (typeof max !== "number") return [];
  ui.draft.maxStepMinutes ??= String(max / MINUTE);
  return [
    el("h3", { text: "Longest step" }),
    note("No project can give a step a longer time limit than this."),
    input(ui.draft, "maxStepMinutes", "Longest time limit for one step, in minutes", { number: true }),
    actions(button("Save longest step", () => { void ui.post("/api/time-limits", { maxMs: milliseconds(String(ui.draft.maxStepMinutes ?? "").trim()) }, "Longest step saved."); })),
  ];
}

/** Keeping this computer awake while work runs: the owner's choice, what is true now, and what it cannot do. @param {Ui} ui */
function awakeSection(ui) {
  const awake = ui.overview.keepAwake;
  if (!awake) return [];
  return [
    el("h3", { text: "Sleep while work runs" }),
    note(awake.detail),
    note(awake.limits),
    awake.state === "unsupported" ? null : actions(button(awake.enabled ? "Let this computer sleep" : "Keep this computer awake while work runs",
      () => { void ui.post("/api/keep-awake", { enabled: !awake.enabled }, awake.enabled ? "Off." : "On."); })),
  ].filter((n) => n !== null);
}

/** @param {Ui} ui @returns {Sheet} */
export function limitsSheet(ui) {
  const { draft } = ui;
  const l = ui.overview.limits;
  return {
    title: "Limits",
    body: [
      note(isProduct() ? "These bound how much runs at once and in total. A run over a limit waits for a free slot, or is refused with the reason. Money limits are set on a project and on a connection." : "These bound the simulation. A run over a limit waits for a free slot, or is refused with the reason."),
      input(draft, "maxActiveProjects", "Projects working at once", { number: true }),
      input(draft, "maxAgentSlots", "Agents working at once", { number: true }),
      input(draft, "providerSlots", "Agents at once on one provider", { number: true }),
      input(draft, "maxRunsTotal", "Runs allowed in total (empty: no limit)", { number: true }),
      input(draft, "budgetUnits", isProduct() ? "Budget of run units (NEXUS's own count, not money)" : "Budget units (simulated)", { number: true }),
      actions(
        button("Save limits", () => { void ui.post("/api/limits", {
          maxActiveProjects: whole(draft.maxActiveProjects, l.maxActiveProjects), maxAgentSlots: whole(draft.maxAgentSlots, l.maxAgentSlots),
          providerSlots: whole(draft.providerSlots, l.providerSlots), maxRunsTotal: runCount(draft.maxRunsTotal, l.maxRunsTotal), budgetUnits: whole(draft.budgetUnits, l.budgetUnits),
        }, "Limits saved."); }, "primary"),
        button("Close", () => ui.close())),
      ...maxStepSetting(ui),
      ...awakeSection(ui),
      ...resourceSection(ui),
    ],
  };
}

// ---- evidence package --------------------------------------------------------------------------------------------------

/**
 * Asking for a package, and keeping the fingerprint of the one just saved. The box for screenshots starts unticked.
 * @param {Ui} ui @returns {Sheet}
 */
export function exportSheet(ui) {
  const { draft } = ui;
  const box = /** @type {HTMLInputElement} */ (el("input", { type: "checkbox" }));
  box.checked = draft.screenshots === true;
  box.addEventListener("change", () => { draft.screenshots = box.checked; });
  const sent = /** @type {{ name: string, digest: string | null, screenshots: boolean } | undefined} */ (draft.sent);
  const send = () => {
    const screenshots = draft.screenshots === true;
    draft.busy = true;
    draft.sent = undefined;
    ui.redraw();
    void ui.exportEvidence(String(draft.projectId), screenshots).then((saved) => {
      draft.busy = false;
      draft.sent = saved ? { ...saved, screenshots } : undefined;
      ui.redraw();
    });
  };
  return {
    title: "Export evidence",
    body: [
      note(`A .zip file with the record and evidence of ${String(draft.name)}, built by NEXUS on this computer and saved by your browser. Look through it before you pass it on.`),
      el("label", { class: "check" }, box, el("span", { text: "Include screenshots" })),
      el("p", { class: "warn", text: "NEXUS cannot check or redact a picture: look at each before you pass the package on." }),
      footer(button("Export", send, "primary", draft.busy === true), button("Close", () => ui.close())),
      ...(sent ? [
        el("p", { text: `Saved ${sent.name}, ${sent.screenshots ? "with" : "without"} screenshots.` }),
        ...(sent.digest ? [
          note("SHA-256 of the package's manifest:"),
          el("p", { class: "fingerprint", text: sent.digest }),
          note("Keep this outside this computer to show later that the package did not change."),
        ] : [note("The server sent no fingerprint for this package.")]),
      ] : []),
    ],
  };
}

// ---- setup guide ------------------------------------------------------------------------------------------------------

/** @type {Record<string, [string, string]>} state: the words shown and the mark's class */
const STATES = {
  ready: ["Ready", "xs-ready"], unavailable: ["Unavailable", "xs-unsupported"], unverified: ["Not verified", "xs-unverified"],
  "approval-required": ["Needs your approval", "xs-approval"], "not-built": ["Not built", "xs-not-built"], simulated: ["Simulated", "xs-simulated"],
  blocked: ["Blocked", "xs-blocked"],
};

/** A state this page does not know is never taken for a good one. @param {string} state */
export function setupState(state) {
  const [word, cls] = (Object.hasOwn(STATES, state) ? STATES[state] : STATES.unverified) ?? ["Not verified", "xs-unverified"];
  return { word, cls };
}

/** @param {string} state */
const stateBadge = (state) => { const s = setupState(state); return el("span", { class: `xs ${s.cls}`, text: s.word }); };

/** What a section's step says about itself. @param {SetupReport["sections"][number]} section */
function sectionSummary(section) {
  const ready = section.items.filter((i) => i.state === "ready").length;
  if (ready === section.items.length && ready > 0) return "Ready";
  const only = section.items.length === 1 ? section.items[0] : undefined;
  return only ? setupState(only.state).word : `${ready} of ${section.items.length} ready`;
}

/** Where a section of the guide leads. Opening a dialog changes nothing by itself. @type {Record<string, [string, string, (ui: Ui) => Draft | undefined]>} */
const LEADS = {
  providers: ["Open providers", "providers", () => undefined],
  limits: ["Open limits", "limits", (ui) => ({ ...ui.overview?.limits, projectId: ui.projectId ?? "" })],
  team: ["Open team presets", "presets", () => undefined],
  project: ["New project", "new-project", () => ({ name: "", requirements: "", presetId: "" })],
  approvals: ["Open approvals", "inbox", () => undefined],
};

/** What the owner has so far, from the live record. @param {Ui} ui @param {string} section @returns {string | null} */
function soFar(ui, section) {
  if (!ui.overview) return null;
  if (section === "project") {
    const n = ui.overview.projects.filter((p) => !p.archived).length;
    return n === 0 ? "You have no project yet." : n === 1 ? "You have 1 project." : `You have ${n} projects.`;
  }
  if (section === "approvals") {
    const n = ui.overview.pending.length;
    return n === 0 ? "Nothing is waiting for your decision." : n === 1 ? "1 decision is waiting for you." : `${n} decisions are waiting for you.`;
  }
  return null;
}

/** One section at a time. It reports and explains; it has no control that installs, approves or switches anything on. @param {Ui} ui @returns {Sheet} */
export function setupSheet(ui) {
  const title = "Setup guide";
  const report = ui.setup;
  if (!report) return { title, body: [note("The setup report is not available from this server.")] };
  const sections = report.sections;
  const at = Math.min(Math.max(whole(ui.draft.step ?? 0, 0), 0), Math.max(sections.length - 1, 0));
  const section = sections[at];
  const go = (/** @type {number} */ step) => { ui.draft.step = step; ui.redraw(); };
  const operational = report.mode === "operational";
  const lead = Object.hasOwn(LEADS, section?.id ?? "") ? LEADS[section?.id ?? ""] : undefined;
  const count = soFar(ui, section?.id ?? "");
  const open = (/** @type {string} */ name, /** @type {Draft | undefined} */ draft) => {
    // Leaving the guide this way is remembered too, so that it does not open by itself again.
    if (ui.preferences && ui.preferences.setupDismissed !== true) ui.save({ setupDismissed: true });
    ui.show(name, draft);
  };
  return {
    title,
    body: [
      el("p", { class: `setup-mode${operational ? "" : " is-demonstration"}` },
        el("strong", { text: isProduct() ? "Your NEXUS." : operational ? "Operational mode." : "Demonstration mode." }),
        isProduct() ? " A role calls an AI model only through a provider and model you chose for it on its panel and consented to. A role with no connection is Not configured and runs nothing."
          : operational ? " Your sign-in and records are real. A role calls an AI model only where you set it to a provider connection you consented to; every other role is simulated." : " Agent reasoning is simulated and no AI model is called.",
        " This screen only reports: it installs nothing and changes nothing."),
      el("div", { class: "setup" },
        el("ol", { class: "setup-steps", label: "Sections" }, ...sections.map((s, i) => {
          const step = el("button", { type: "button", class: "setup-step", onclick: () => go(i) },
            el("span", { class: "setup-step-title", text: s.title }), el("span", { class: "quiet", text: sectionSummary(s) }));
          if (i === at) step.setAttribute("aria-current", "step");
          return el("li", null, step);
        })),
        el("section", { class: "setup-panel" }, el("h3", { text: section?.title ?? "" }), ...(section?.items ?? []).map((item) =>
          el("div", { class: "setup-item" },
            el("div", { class: "setup-item-head" }, el("strong", { text: item.label }), stateBadge(item.state)),
            el("p", { class: "quiet", text: item.detail }),
            item.action ? el("p", { class: "setup-action", text: `What to do: ${item.action}` }) : null,
            item.usable ? el("p", { class: "setup-action", text: `Still usable: ${item.usable}` }) : null)),
          count ? el("p", { text: count }) : null,
          lead ? actions(button(lead[0], () => open(lead[1], lead[2](ui)), "primary")) : null)),
      footer(
        button("Back", () => go(at - 1), "", at === 0),
        button("Next", () => go(at + 1), "primary", at >= sections.length - 1),
        button("Check again", () => ui.checkSetup(), "quiet-button"),
        button("Done", () => ui.close(), "quiet-button")),
      note("Check again re-reads this report. Programs, rights, folder permissions and the browser were looked at when NEXUS started: restart NEXUS to look at them again."),
      note("You can open this again from Settings."),
    ],
  };
}

// ---- settings ----------------------------------------------------------------------------------------------------------

/** Time zones whose name contains what was typed, a handful at most. @param {string} query @returns {string[]} */
export function matchingZones(query) {
  const wanted = query.trim().toLowerCase().replaceAll(" ", "_");
  return wanted === "" ? [] : Intl.supportedValuesOf("timeZone").filter((z) => z.toLowerCase().includes(wanted)).slice(0, 8);
}

/** @param {Ui} ui @returns {Sheet} */
export function settingsSheet(ui) {
  const p = ui.preferences;
  const chosen = String(/** @type {{ timeZone?: unknown } | null} */ (p)?.timeZone ?? "local") || "local";
  const zone = (/** @type {string} */ timeZone) => ui.save({ timeZone });
  const own = button("Use this computer's time zone", () => zone("local"));
  own.setAttribute("aria-pressed", String(chosen === "local"));
  const utc = button("Use UTC", () => zone("UTC"));
  utc.setAttribute("aria-pressed", String(chosen === "UTC"));
  const results = el("div", { class: "zone-results" });
  const search = input(ui.draft, "zoneQuery", "Or find another time zone", { placeholder: "Type a city or region", changed: () => fill() });
  const fill = () => {
    const found = matchingZones(String(ui.draft.zoneQuery ?? ""));
    results.replaceChildren(...found.map((z) => button(z, () => { ui.draft.zoneQuery = ""; zone(z); }, "quiet-button", false, `Use ${z}`)));
  };
  fill();
  const col = p?.col ?? 50;
  const row = p?.row ?? 50;
  return {
    title: "Settings",
    body: [
      el("h3", { text: "Time zone" }),
      el("p", { text: zoneNote() }),
      chosen !== "local" && chosen !== effectiveTimeZone() ? el("p", { class: "warn", text: `${chosen} is not known here, so this computer's zone is used.` }) : null,
      actions(own, utc),
      search,
      results,
      el("h3", { text: "Layout" }),
      note(`Columns ${col} / ${100 - col}, rows ${row} / ${100 - row}. Drag a divider between the panels, or focus one and use the arrow keys.`),
      actions(button("Reset panel sizes", () => ui.save({ col: 50, row: 50, max: null }))),
      note("Drag a dialog by its title bar, size it from its edges and corners, and double-click the title bar to maximise it. NEXUS keeps where you leave each kind of dialog."),
      actions(button("Reset window positions and sizes", () => ui.resetWindows?.())),
      ...(ui.account ? [el("h3", { text: "Owner account" }), ui.account] : []),
      ...(ui.operational && ui.overview?.providerSetup?.operational ? [
        el("h3", { text: "Providers and default team" }),
        note("Find AI programs on this computer, set them up and choose the team a new project is offered."),
        actions(button("Open setup wizard", () => ui.show("setup-wizard", {}))),
      ] : []),
      ...(ui.setup ? [
        el("h3", { text: "Setup guide" }),
        note("What is ready on this computer, what is not, and what to do about it."),
        actions(button("Open setup guide", () => ui.show("setup", {}))),
      ] : []),
    ].filter((n) => n !== null),
  };
}

/** @type {Record<string, (ui: Ui) => Sheet>} */
export const SHEETS = {
  inbox: inboxSheet, providers: providersSheet, connection: connectionSheet,
  presets: presetsSheet, preset: presetSheet, "new-project": newProjectSheet, "new-assignment": newAssignmentSheet, assignment: assignmentSheet, project: projectSheet, limits: limitsSheet,
  access: accessSheet, evidence: evidenceSheet, compare: compareSheet, export: exportSheet, setup: setupSheet, settings: settingsSheet,
};
/** Sheets that list live data and are redrawn as it changes. The others hold typing and are redrawn only on request. */
export const LIVE_SHEETS = ["inbox", "providers", "presets", "access"];

/**
 * What to send for the money limit: nothing where it was not touched, null where it was emptied, and otherwise what was
 * typed, as a number where it is one, so that the server refuses what is not.
 * @param {unknown} typed @param {number | undefined} now
 */
export function moneyPatch(typed, now) {
  if (typed === undefined) return {};
  const text = String(typed).trim();
  if (text === String(now ?? "")) return {};
  if (text === "") return { budgetUsd: null };
  return { budgetUsd: Number.isFinite(Number(text)) ? Number(text) : text };
}
