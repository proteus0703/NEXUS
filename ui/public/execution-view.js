// @ts-check
// Local execution (NEXUS-05), drawn: a role's execution and access, a project's workspace, and what really happened on
// this computer. Every string from the server is put into the page as text only. Nothing here fetches: screenshots and
// logs are asked of app.js, which holds the access key.

import { field, input } from "./config-editor.js";
import { block, details, el, kv, stamp, zoneLine, zoneName } from "./dom.js";
import {
  accessChoices, cardSummary, describedShot, HONEST, LIMIT_FIELDS, limitsToSend, showLimit, HOW_TO_START, isBusy, metadataOf, OFF, recordRows, ROLES, screenshotFacts, screenshotName, statusClass, usesFixture, workspaceOptions,
} from "./execution.js";
import { picker } from "./picker.js";
import { humanize, isProduct } from "./view.js";
import { connectionState } from "./workspace.js";

/** @typedef {import("./execution.js").Role} Role */
/** @typedef {import("./execution.js").Status} Status */
/** @typedef {import("./execution.js").ExecutionModel} ExecutionModel */
/** @typedef {import("./execution.js").ExecutionProject} ExecutionProject */
/** @typedef {import("./execution.js").Evidence} Evidence */
/** @typedef {import("./sheets.js").Ui} SheetUi */
/** @typedef {import("./sheets.js").Sheet} Sheet */
/**
 * What the in-page views need from the page around them.
 * @typedef {{
 *   model: ExecutionModel | null | undefined, openDetails: Set<string>,
 *   post: (path: string, body: Record<string, unknown>, done?: string) => Promise<unknown>,
 *   picture: (projectId: string, evidenceId: string, label: string) => Node,
 *   openEvidence: (item: Evidence) => void, openAccess: (role: Role) => void, openSettings: () => void, openCompare?: () => void,
 * }} View
 */

/** A status, told apart by its words and its mark, not only by its colour. @param {Status} status @param {string} [text] */
export const badge = (status, text = status) => el("span", { class: `xs ${statusClass(status)}`, text });

/** @param {string} text */
const quiet = (text) => el("p", { class: "quiet", text });
/** @param {string} text */
const sub = (text) => el("h5", { text });
/** @param {string} text @param {() => void} onclick @param {string} [kind] @param {string} [name] @param {boolean} [disabled] */
const button = (text, onclick, kind = "", name = undefined, disabled = false) => el("button", { type: "button", class: kind, text, onclick, label: name, disabled });
const offNotes = () => [el("p", { class: "local-note", text: OFF }), quiet(HOW_TO_START)];

/** @param {string} text @param {boolean} checked @param {(next: boolean) => void} onChange @param {boolean} [disabled] */
function checkbox(text, checked, onChange, disabled = false) {
  const box = /** @type {HTMLInputElement} */ (el("input", { type: "checkbox", disabled }));
  box.checked = checked;
  box.addEventListener("change", () => onChange(box.checked));
  return el("label", { class: "check" }, box, el("span", { text }));
}

/** @param {ExecutionModel} model @param {string} id */
const adapterName = (model, id) => model.adapters.find((a) => a.id === id)?.name ?? id;

/** @param {import("./execution.js").RoleModel} role */
const capabilityList = (role) => el("ul", { class: "caps" }, ...role.capabilities.map((c) => el("li", { class: `cap ${c.available ? "yes" : "no"}` },
  el("span", { class: "cap-name", text: c.label }),
  // An available capability's `why` still matters: it says what "available" does not protect against.
  el("span", { class: "cap-why", text: c.available ? c.why || "Available" : `Not available: ${c.why}` }))));

// ---- one role ---------------------------------------------------------------------------------------------------------

/** What the stand-in for a provider is held to; it runs outside the local execution choices below. */
const STAND_IN = [
  "A program of NEXUS's own stands in for a provider and runs on this computer. No model is called and nothing is charged.",
  "NEXUS stops it at its time limit and on halt, and records whether it ended.",
  "On Windows it also runs inside a job that holds it to the memory, processor and process limits of its assignment and gives it no folder to write. Where that job cannot be set up, and on other systems, it runs without these; each run's record says what held it.",
  "The operating system does not restrict its reading of files or its network.",
  "Activation: none. No real model can be called in this version.",
];

/**
 * How far the selected agent reaches and what holds for it now.
 * @param {import("./execution.js").RoleModel} r @param {import("../../src/ui/model.js").RoleConfigView | null | undefined} config
 */
function assurance(r, config) {
  const standIn = config?.note?.startsWith("SYNTHETIC") === true;
  return el("div", { class: "assurance" },
    el("p", null, el("strong", { text: `${standIn ? "Simulation" : r.stage}.` }), " What applies to this choice now:"),
    el("ul", null, ...(standIn ? STAND_IN : r.guarantees).map((line) => el("li", { text: line }))));
}

/**
 * The line about execution in a role's configuration box.
 * @param {View} view @param {Role} role @param {import("../../src/ui/model.js").RoleConfigView | null} [config]
 */
export function popRow(view, role, config) {
  const model = view.model;
  const open = () => button("Execution and access", () => view.openAccess(role), "quiet-button");
  if (!model?.project) return el("div", { class: "pop-access" }, quiet("Checking this computer\u2026"));
  const r = model.project.roles[role];
  if (!model.enabled) return el("div", { class: "pop-access" }, el("div", { class: "pop-access-line" }, el("span", { class: "quiet", text: "Local execution is off." }), open()), assurance(r, config));
  return el("div", { class: "pop-access" },
    el("div", { class: "pop-access-line" }, badge(r.status), el("span", { text: adapterName(model, r.adapter) }), open()),
    r.adapter === "fixture" ? quiet("The provider and model above are not called by this adapter: it runs a fixed script. AI reasoning is simulated; its actions are real.") : null,
    assurance(r, config));
}

/** @param {SheetUi} ui @param {Role} role */
function connectionFacts(ui, role) {
  const project = ui.overview.projects.find((p) => p.id === ui.draft.projectId);
  const team = project?.team[role];
  if (!team) return null;
  const connection = ui.config.connections.find((c) => c.id === team.connectionId);
  const provider = ui.config.providers.find((p) => p.id === team.providerId);
  const state = connectionState({ provider, connection, testing: false, missing: [] });
  const fixture = ui.execution?.project?.roles[role].adapter === "fixture" && ui.execution.enabled;
  return kv([
    ["Provider connection", el("span", null, `${team.connectionName} `,
      state.tone === "ok" ? badge("Connected", "Connected (simulated)") : el("span", { class: `conn-state tone-${state.tone}`, text: team.problem ?? state.label }))],
    ["Model", fixture ? `${team.modelName}: no model is called by the deterministic adapter.` : `${team.modelName}: simulated, nothing is sent to it.`],
  ]);
}

/** A project's settings as the settings dialog expects them. @param {SheetUi} ui @param {string} projectId */
function settingsDraft(ui, projectId) {
  const p = ui.overview.projects.find((x) => x.id === projectId);
  return p ? { projectId, name: p.name, agentSlots: p.settings.agentSlots, maxRuns: p.settings.maxRuns ?? "", budgetUnits: p.settings.budgetUnits, budgetUsd: String(p.settings.budgetUsd ?? "") } : { projectId };
}

/** @param {SheetUi} ui @returns {Sheet} */
export function accessSheet(ui) {
  const role = /** @type {Role} */ (ui.draft.role ?? "architect");
  const title = `${humanize(role)}: execution and access`;
  const model = ui.execution;
  const project = model?.project;
  const projectId = String(ui.draft.projectId ?? "");
  if (!model || !project || project.id !== projectId) return { title, body: [quiet("Checking this computer\u2026")] };
  if (isProduct()) {
    // The application: a role works through its provider connection or not at all. There is no adapter to choose and no script behind it.
    const team = ui.overview.projects.find((p) => p.id === projectId)?.team[role];
    const pick = el("div", { class: "segmented role-switch", label: "Which agent" }, ...ROLES.map((x) => {
      const b = button(humanize(x), () => { ui.draft.role = x; ui.redraw(); });
      b.setAttribute("aria-pressed", String(x === role));
      return b;
    }));
    pick.setAttribute("role", "group");
    return {
      title: `${humanize(role)}: provider connection`,
      body: [
        pick,
        kv([["Provider connection", !team || team.unconfigured ? "Not configured" : `${team.connectionName} (${team.providerName})`], ["Model", !team || team.unconfigured ? "None: nothing runs for this role" : team.modelName]]),
        !team || team.unconfigured ? el("p", { class: "warn", text: team?.problem ? team.problem.charAt(0).toUpperCase() + team.problem.slice(1) : "Configure this role with the button on its panel." }) : null,
        quiet("What the role may do in the workspace (which of the provider's tools, and its permission mode) is part of its connection, and is what you consent to. Change it under Providers."),
        el("div", { class: "actions" }, button("Open Providers", () => ui.show("providers"), "primary")),
      ].filter((n) => n !== null),
    };
  }
  const r = project.roles[role];
  const on = model.enabled;
  // The server refuses a change while a run is using the settings, so nothing is offered then.
  const busy = on && project.running.length > 0;
  /** @param {Record<string, unknown>} change */
  const save = (change) => { void ui.post("/api/execution-role", { projectId, role, ...change }); };
  /** @param {"adapter" | "environment"} key @param {string} label @param {import("./execution.js").Choice[]} choices */
  const listed = (key, label, choices) => field(label, picker({
    label, value: r[key], disabled: busy,
    options: choices.map((c) => ({ value: c.id, label: c.name, note: !on && c.selectable ? "Local execution is off." : c.note, disabled: !on || !c.selectable })),
    onPick: (v) => save({ [key]: v }),
  }));
  const choices = accessChoices(r);
  /** @param {"workspace" | "terminal"} key @param {string} label @param {Array<{ value: string, label: string }> | null} options @param {string} none */
  const level = (key, label, options, none) => (options ? field(label, picker({ label, value: r.permissions[key], disabled: busy, options, onPick: (v) => save({ [key]: v }) })) : field(label, quiet(none)));
  const roles = el("div", { class: "segmented role-switch", label: "Which agent" }, ...ROLES.map((x) => {
    const b = button(humanize(x), () => { ui.draft.role = x; ui.redraw(); });
    b.setAttribute("aria-pressed", String(x === role));
    return b;
  }));
  roles.setAttribute("role", "group");
  return {
    title,
    body: [
      roles,
      ...(!on ? offNotes() : r.adapter === "fixture" ? [el("p", { class: "local-note", text: HONEST })] : []),
      ui.refusal ? el("p", { class: "warn", text: ui.refusal }) : null,
      busy ? el("p", { class: "warn", text: "A run is using these settings. Pause the project first, or wait for the run to finish, to change them." }) : null,
      el("div", { class: "access-status" }, badge(r.status), el("span", { text: r.reason })),
      connectionFacts(ui, role),
      el("div", { class: "access" },
        listed("adapter", "Execution adapter", model.adapters),
        listed("environment", "Execution environment", model.environments),
        ...(on ? [
          level("workspace", "Workspace access", choices.workspace, "No workspace access is part of this role."),
          level("terminal", "Terminal access", choices.terminal, "No programs are part of this role."),
          field("Browser access", choices.browser ? checkbox("May use a browser", r.permissions.browser, (v) => save({ browser: v }), busy) : quiet("No browser is part of this role.")),
        ] : [])),
      on && r.adapter === "simulated" ? quiet("These access limits apply once a local adapter is chosen.") : null,
      on && r.adapter === "fixture" && !project.location ? el("div", { class: "actions" }, button("Choose a workspace", () => ui.show("project", settingsDraft(ui, projectId)), "primary")) : null,
      el("h3", { text: "What this agent can do" }),
      capabilityList(r),
      on ? quiet("Settings can only take away from what the role allows. A change saves at once; while a run is active, pause the project first.") : null,
    ].filter((n) => n !== null),
  };
}

// ---- workspaces -------------------------------------------------------------------------------------------------------

/** The workspace part of a new project. @param {SheetUi} ui @param {() => void} [typed] called as the destination is typed or pasted @returns {Node[]} */
export function newWorkspaceFields(ui, typed = undefined) {
  const { draft } = ui;
  const model = ui.execution;
  if (!model) return [quiet("Checking this computer\u2026")];
  if (!model.enabled) return offNotes();
  const chosen = String(draft.workspace ?? "");
  const existing = draft.mode === "existing";
  /** @param {string} v */
  const pick = (v) => { draft.workspace = v; if (v === "") draft.testApp = false; ui.redraw(); };
  return [
    el("h3", { text: "Project folder" }),
    field("Start from", picker({
      label: "Start from", value: existing ? "existing" : "new",
      options: [{ value: "new", label: "Create a new project" }, { value: "existing", label: "Open an existing project folder" }],
      onPick: (v) => { draft.mode = v; draft.browsing = ""; draft.workspace = v === "existing" || isProduct() ? "path" : ""; draft.createFolder = v !== "existing" && isProduct(); draft.testApp = false; ui.redraw(); },
    })),
    ...(existing ? [
      ...folderField(ui, "path", "Existing project folder", "C:\\Projects\\my-app", false, typed),
      quiet("A folder on the computer NEXUS runs on. NEXUS works in it where it is: nothing is copied, moved or reorganised, no repository is created, and its version control and history stay yours."),
    ] : [
      // In the application the owner says where on their disks a new project goes; NEXUS's own folders are not offered.
      ...(isProduct() ? [] : [field("Where the new project is kept", picker({
        label: "Where the new project is kept", value: chosen === "path" ? "path" : chosen,
        options: [...workspaceOptions(model.folders), { value: "path", label: "A new folder at a place you choose" }],
        onPick: (v) => { draft.createFolder = v === "path"; draft.browsing = ""; pick(v); },
      }))]),
      ...(chosen === "path" ? [
        ...folderField(ui, "path", "Full path of the new folder", "C:\\Projects\\address-book", true, typed),
        quiet("NEXUS makes this one new, empty folder on the computer it runs on. The folder that is to hold it must already be there."),
      ] : []),
    ]),
    ...(isProduct() ? [quiet("The roles' providers read, write and run in the project folder. A project without one cannot run.")] : [
      checkbox("Use the built-in greeting test application", draft.testApp === true, (v) => { draft.testApp = v; ui.redraw(); }, chosen === "" || chosen === "path"),
      quiet("The greeting application is the only thing the deterministic adapter can build. With it, the agents really write, test, serve and browse it; their reasoning is simulated."),
    ]),
    el("h3", { text: "Requirements and blueprint documents (optional)" }),
    ...folderField(ui, "blueprint", "Blueprint folder", "C:\\Projects\\my-app-docs"),
    quiet("A separate folder of requirement or engineering documents, outside every project folder. NEXUS reads it and hands its text documents to the Architect and the Reviewer with their task, within limits; the Implementer gets the requirements and the approved plan. Nothing in it is changed, and nothing starts by choosing it. After the project is created, Project settings shows which documents are handed over and which are not."),
  ];
}

/** The name a folder has at the end of its path. @param {string} path */
const lastName = (path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
/** @param {string} folder @param {string} name */
export const pathIn = (folder, name) => `${folder.replace(/[\\/]+$/, "")}${folder.includes("/") && !folder.includes("\\") ? "/" : "\\"}${name}`;
/** A folder name made from a project's name, for a new folder. @param {unknown} name */
export const folderNameFor = (name) => String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "new-project";

/**
 * A path on the computer NEXUS runs on: a box to type or correct it in, and Browse, which lists that computer's folders as the server
 * reads them (never this device's own files). With `makes`, Browse chooses the folder that is to hold a new one.
 * @param {SheetUi} ui @param {string} key @param {string} label @param {string} placeholder @param {boolean} [makes]
 * @param {() => void} [changed] called as the box is typed in, for what has to follow it without the sheet being drawn again
 * @returns {Node[]}
 */
export function folderField(ui, key, label, placeholder, makes = false, changed = undefined) {
  const { draft } = ui;
  const open = draft.browsing === key;
  /** @param {string} path */
  const look = (path) => {
    void ui.post("/api/host-folders", { path }).then((r) => {
      if (!r || draft.browsing !== key) return;
      draft.listing = r.listing;
      ui.redraw();
    });
  };
  const typed = String(draft[key] ?? "").trim();
  const start = () => { draft.browsing = key; draft.listing = null; ui.redraw(); look(makes && typed ? typed.replace(/[\\/]+[^\\/]*$/, "") : typed); };
  const box = input(draft, key, label, { placeholder, changed });
  const row = el("div", { class: "actions" },
    button(open ? "Close the folder list" : "Browse\u2026", () => { if (open) { draft.browsing = ""; ui.redraw(); } else start(); }, "quiet-button", `Browse for the ${label.toLowerCase()}`),
    typed && !makes ? button("Clear", () => { draft[key] = ""; ui.redraw(); }, "quiet-button", `Clear the ${label.toLowerCase()}`) : null);
  return [box, row, ...(open ? [folderList(ui, key, look, makes)] : [])];
}

/**
 * What Browse shows: where it is, the way up, the drives, and the folders there. Only folder names are listed.
 * @param {SheetUi} ui @param {string} key @param {(path: string) => void} look @param {boolean} makes
 */
function folderList(ui, key, look, makes) {
  const { draft } = ui;
  const listing = /** @type {{ path: string | null, parent: string | null, folders: string[], drives: string[], problem: string | null, more: boolean } | null} */ (draft.listing ?? null);
  if (!listing) return el("div", { class: "folder-browser" }, quiet("Reading the folders of the computer NEXUS runs on\u2026"));
  const here = listing.path;
  const choose = () => {
    if (here === null) return;
    draft[key] = makes ? pathIn(here, folderNameFor(draft.name)) : here;
    draft.browsing = "";
    ui.redraw();
  };
  return el("div", { class: "folder-browser", label: "Folders on the computer NEXUS runs on" },
    el("p", { class: "quiet", text: "Folders on the computer NEXUS runs on, not on the device this page is open on." }),
    listing.problem ? el("p", { class: "warn", text: listing.problem }) : null,
    here === null ? el("p", { class: "quiet", text: "Choose a drive." }) : kv([["Looking in", el("span", { class: "mono path", text: here })]]),
    el("div", { class: "actions" },
      ...listing.drives.map((d) => button(d, () => look(d), "quiet-button", `Drive ${d}`)),
      listing.parent !== null ? button("Up one folder", () => look(String(listing.parent)), "quiet-button") : null),
    listing.folders.length ? el("ul", { class: "plain folder-names" }, ...listing.folders.map((name) => el("li", null,
      button(name, () => look(pathIn(String(here), name)), "quiet-button", `Open the folder ${name}`))))
      : here !== null && !listing.problem ? quiet("No folders in here.") : null,
    listing.more ? quiet("Only the first 500 folders are listed. Type the path to reach another.") : null,
    here !== null ? el("div", { class: "actions" },
      button(makes ? `Make the new folder inside ${lastName(here) || here}` : `Choose ${lastName(here) || here}`, choose, "primary")) : null);
}

/** @typedef {{ included: Array<{ path: string, bytes: number }>, omitted: Array<{ path: string, why: string }>, includedBytes: number, complete: boolean, enumerationComplete: boolean, limits: { maxFileBytes: number, maxTotalBytes: number, maxEntries: number, maxDepth: number }, statement: string }} Delivery */

/** The limits a blueprint folder is read under, in words. @param {Delivery["limits"]} l */
export const blueprintLimits = (l) => `Limits: text documents only, up to ${Math.round(l.maxFileBytes / 1024)} KB each and ${Math.round(l.maxTotalBytes / 1024)} KB together, at most ${l.maxEntries} entries, folders up to ${l.maxDepth} deep.`;

/**
 * What of the blueprint folder is handed over, and what is not: every document and every entry left out, by name. A delivery that is
 * not the whole folder is called partial in so many words, never complete.
 * @param {Delivery} d @returns {Node[]}
 */
export function deliveryList(d) {
  return [
    el("p", { class: d.complete ? "quiet" : "warn", text: d.statement }),
    d.enumerationComplete ? null : el("p", { class: "warn", text: "The list below is itself incomplete: NEXUS stopped listing at a limit, could not read part of the folder, or did not open an excluded directory." }),
    quiet(blueprintLimits(d.limits)),
    el("h4", { text: `Handed over (${d.included.length}, ${d.includedBytes} bytes)` }),
    d.included.length ? el("ul", { class: "plain" }, ...d.included.map((f) => el("li", null, el("span", { class: "mono path", text: f.path }), el("span", { class: "quiet", text: ` ${f.bytes} bytes` })))) : quiet("Nothing."),
    el("h4", { text: `Not handed over (${d.omitted.length})` }),
    d.omitted.length ? el("ul", { class: "plain" }, ...d.omitted.map((f) => el("li", null, el("span", { class: "mono path", text: f.path }), el("span", { class: "quiet", text: `: ${f.why}` })))) : quiet("Nothing."),
  ].filter((n) => n !== null);
}

/**
 * The project's blueprint folder in its settings: what is chosen, whether it can be read now, how much of it the Architect and the
 * Reviewer are handed, and changing or removing it. Removing is its own button and its own request: an empty box changes nothing.
 * @param {SheetUi} ui @param {{ id: string, blueprint?: { path: string, problem: string | null, delivery?: { included: number, omitted: number, complete: boolean, enumerationComplete: boolean, statement: string } | null } | null }} p @returns {Node[]}
 */
export function blueprintSettings(ui, p) {
  const { draft } = ui;
  const now = p.blueprint ?? null;
  // Read when it is needed, never kept: the box is typed into without the sheet being drawn again.
  const typed = () => String(draft.blueprint ?? "").trim();
  /** @param {Record<string, unknown>} body @param {string} done */
  const send = (body, done) => { void ui.post("/api/project-blueprint", { projectId: p.id, ...body }, done).then((r) => { if (r) { draft.blueprint = ""; draft.browsing = ""; draft.delivery = r.delivery ?? null; ui.redraw(); } }); };
  const show = () => { void ui.post("/api/blueprint-summary", { projectId: p.id }).then((r) => { if (r) { draft.delivery = r.delivery ?? null; ui.redraw(); } }); };
  const shown = /** @type {Delivery | null} */ (draft.delivery ?? null);
  const save = /** @type {HTMLButtonElement} */ (button(now ? "Change the blueprint folder" : "Use this blueprint folder", () => { if (typed()) send({ action: "set", path: typed() }, "Blueprint folder saved."); }, "", "Save the blueprint folder", typed() === ""));
  return [
    el("h3", { text: "Requirements and blueprint documents" }),
    now ? kv([["Blueprint folder", el("span", { class: "mono path", text: now.path })]]) : quiet("No blueprint folder. The Architect and the Reviewer work from the project's requirements alone."),
    now?.problem ? el("p", { class: "warn", text: `${now.problem} A run for the Architect or the Reviewer does not start until this folder can be read again, or you change or remove it. No other folder is used in its place.` }) : null,
    now && !now.problem && now.delivery ? el("p", { class: now.delivery.complete ? "quiet" : "warn", text: now.delivery.statement }) : null,
    now ? quiet("NEXUS reads this folder when a task for the Architect or the Reviewer is made and hands them its text documents, within limits. They cannot open the folder themselves, so a document that is not handed over is not available to them. Nothing in the folder is changed.") : null,
    now && !now.problem ? el("div", { class: "actions" }, button(shown ? "Read the folder again" : "Show what is handed over", show, "quiet-button", "Show which blueprint documents are handed over")) : null,
    ...(now && shown ? deliveryList(shown) : []),
    ...folderField(ui, "blueprint", now ? "Another blueprint folder" : "Blueprint folder", "C:\\Projects\\my-app-docs", false, () => { save.disabled = typed() === ""; }),
    el("div", { class: "actions" },
      save,
      now ? button("Remove the blueprint folder", () => send({ action: "remove" }, "Blueprint folder removed."), "quiet-button") : null),
    ui.refusal && typed() ? el("p", { class: "warn", text: ui.refusal }) : null,
  ].filter((n) => n !== null);
}

/**
 * A branch switch that never finished, with files of both branches in the workspace: nothing runs until the owner chooses.
 * @param {SheetUi} ui @param {string} projectId @param {ExecutionProject["unfinishedSwitch"]} found @returns {Node[]}
 */
function switchChoice(ui, projectId, found) {
  if (!found) return [];
  const keep = (/** @type {string} */ branch) => button(`Keep the files and record them on ${branch}`, () => { void ui.post("/api/execution-switch-resolve", { projectId, branch }); }, "quiet-button");
  return [el("div", { class: "warn" },
    el("p", { text: `A switch from ${found.from} to ${found.to} never finished, and the folder holds files of both. Nothing is run or committed until you choose.` }),
    found.differing.length ? el("p", { text: `Changed by someone else meanwhile: ${found.differing.join(", ")}` }) : null,
    found.kept.length ? el("p", { text: `Copies kept beside their files: ${found.kept.join(", ")}` }) : null,
    el("div", { class: "actions" }, keep(found.from), keep(found.to)),
    el("p", { class: "quiet", text: "Choosing writes no file. What differs from the chosen branch then shows as uncommitted changes, which you can correct first in the folder." }))];
}

/** The workspace part of a project's settings. @param {SheetUi} ui @param {string} projectId @returns {Node[]} */
export function workspaceSettings(ui, projectId) {
  const { draft } = ui;
  const head = el("h3", { text: "Workspace on this computer" });
  const model = ui.execution;
  const project = model?.project;
  if (!model || !project || project.id !== projectId) return [head, quiet("Checking this computer\u2026")];
  /** @param {Record<string, unknown>} body */
  const change = (body) => { void ui.post("/api/execution-workspace", { projectId, ...body }); };
  const roles = isProduct() ? [] : [
    el("h3", { text: "What each agent can do" }),
    el("ul", { class: "plain role-access" }, ...ROLES.map((role) => el("li", null,
      el("span", { class: "role-name", text: humanize(role) }), badge(project.roles[role].status), el("span", { class: "quiet", text: adapterName(model, project.roles[role].adapter) }),
      button("Execution and access", () => ui.show("access", { projectId, role }), "quiet-button", `Execution and access for the ${role}`)))),
  ];
  if (!model.enabled) return [head, ...offNotes(), ...roles];
  const refusal = ui.refusal ? el("p", { class: "warn", text: ui.refusal }) : null;
  const nodes = project.location ? [
    head,
    ...switchChoice(ui, projectId, project.unfinishedSwitch),
    usesFixture(model) && !isProduct() ? el("p", { class: "local-note", text: HONEST }) : null,
    project.selected ? kv([["Project folder", el("span", { class: "mono path", text: project.location })], ["Kept", "Your own folder, used where it is."]])
      : kv([["Folder", project.workspace ?? ""], ["Full path", el("span", { class: "mono path", text: project.location })]]),
    project.selected ? quiet("Not monitored: folders of version-control data, installed dependencies and caches (.git, .hg, .svn, node_modules, .venv, venv, __pycache__). NEXUS does not read or compare them, so a change a provider's own program makes inside them is outside NEXUS's comparison of the candidate. The provider's own permissions still apply there.") : null,
    project.selected ? el("p", { class: "warn", text: "Not available in this folder: NEXUS's own confined terminal and its git tools. A role whose provider has no tools of its own (a local model through Ollama) cannot run commands or tests here, and what it could not run stays unverified. Claude Code and Codex run commands with their own tools." }) : null,
    project.problem ? el("p", { class: "warn", text: `${project.problem} Nothing runs in this project until the folder is there again. No other folder is used in its place.` }) : null,
    checkbox("Show the browser window", project.visibleBrowser, (visible) => { void ui.post("/api/execution-visible", { projectId, visible }); }),
    quiet("Off by default. When on, a Chrome window opens on this computer while an agent uses the browser."),
    el("div", { class: "actions" }, draft.removingWorkspace === true
      ? button("Confirm removing the workspace", () => { draft.removingWorkspace = false; change({ action: "remove" }); }, "danger")
      : button("Remove workspace", () => { draft.removingWorkspace = true; ui.redraw(); }, "quiet-button")),
    quiet(isProduct() ? "Removing keeps the folder and its files. Nothing can run in this project until it has a workspace again." : "Removing keeps the folder and its files; the agents go back to simulation only."),
    refusal,
  ] : [
    head,
    quiet("No workspace: nothing is read, written or run for this project."),
    el("div", { class: "actions" }, button("Create a new workspace", () => change({ action: "create" }))),
    model.folders.length ? field("Or use a listed folder", picker({
      label: "Listed folder", value: "", placeholder: "Choose a folder", options: model.folders.map((f) => ({ value: f, label: f })),
      onPick: (folder) => change({ action: "use", folder }),
    })) : null,
    el("h3", { text: "Or use a folder of your own" }),
    ...folderField(ui, "path", "Existing project folder", "C:\\Projects\\my-app"),
    quiet("A folder on the computer NEXUS runs on, used where it is: nothing is copied, moved or reorganised."),
    el("div", { class: "actions" }, button("Use this folder", () => change({ action: "select", path: String(draft.path ?? "").trim() }), "", "Use this folder for the project")),
    isProduct() ? null : quiet("A workspace alone changes nothing: choose the deterministic adapter for a role to let it act. That adapter can build only the built-in greeting application."),
    refusal,
  ];
  return [...nodes.filter((n) => n !== null), ...roles];
}

// ---- what really happened ---------------------------------------------------------------------------------------------

/**
 * A disclosure that draws its content only once it is asked for, so that nothing is fetched while it is closed.
 * @param {View} view @param {string} id @param {string} summary @param {() => Array<Node | null>} build
 */
function lazy(view, id, summary, build) {
  const body = el("div", { class: "local-body" });
  let filled = false;
  const fill = () => {
    if (filled) return;
    filled = true;
    body.replaceChildren(.../** @type {Node[]} */ (build().filter((n) => n !== null)));
  };
  const open = view.openDetails.has(id);
  if (open) fill();
  return el("details", { open, ontoggle: (e) => {
    if (/** @type {HTMLDetailsElement} */ (e.currentTarget).open) { view.openDetails.add(id); fill(); } else view.openDetails.delete(id);
  } }, el("summary", { text: summary }), body);
}

/** @param {View} view @param {ExecutionProject} p */
const stopButton = (view, p) => button("Pause and stop what is running", () => { void view.post("/api/execution-stop", { projectId: p.id }, "Paused and stopped. Resume when you are ready."); }, "danger");

/** @param {ExecutionProject} p */
function processList(p) {
  if (p.processes.length === 0 && p.running.length === 0) return quiet("Nothing is running.");
  return el("ul", { class: "plain processes" },
    ...p.running.filter((role) => !p.processes.some((x) => x.role === role)).map((role) => el("li", { text: `The ${role} is working.` })),
    ...p.processes.map((x) => el("li", { class: "mono", text: `${x.kind} for the ${x.role}, process ${x.pid}, since ${stamp(x.startedAt).slice(11)}` })));
}

/** Screenshots as small pictures, everything else by name. @param {View} view @param {ExecutionProject} p @returns {Array<Node | null>} */
function evidence(view, p) {
  const shots = p.evidence.filter((e) => e.kind === "screenshot");
  const texts = p.evidence.filter((e) => e.kind !== "screenshot");
  return [
    shots.length ? el("div", { class: "sub-row" }, sub("Screenshots"), shots.length > 1 && view.openCompare ? button("Compare screenshots", view.openCompare, "quiet-button") : null) : null,
    shots.length ? el("div", { class: "shots" }, ...shots.map((e) => {
      const b = button("", () => view.openEvidence(e), "shot-button", `View screenshot: ${e.label}`);
      b.title = e.label;
      b.append(view.picture(p.id, e.id, e.label), el("span", { class: "shot-label", text: e.label }));
      return b;
    })) : null,
    texts.length ? sub("Output and logs") : null,
    texts.length ? el("ul", { class: "plain logs" }, ...texts.map((e) => el("li", null,
      button(e.label, () => view.openEvidence(e), "link", `Read ${e.label}`), el("span", { class: "quiet", text: ` ${e.kind}` })))) : null,
  ];
}

/** @param {ReturnType<typeof recordRows>} rows @param {boolean} full */
const recordList = (rows, full) => el("ol", { class: "records" }, ...rows.map((r) => el("li", { class: `tone-${r.tone || "plain"}` },
  el("span", { class: "when", text: r.when }),
  el("strong", { text: r.what }),
  el("span", { class: "record-text", text: r.summary }),
  r.outcome === "done" && !full ? null : el("span", { class: "outcome", text: r.outcome }),
  full ? el("span", { class: "quiet mono", text: [r.who, r.runId, r.pid === null ? "" : `pid ${r.pid}`].filter(Boolean).join(" ") }) : null)));

/** @param {View} view @param {ExecutionProject} p */
const roleLine = (view, p) => el("ul", { class: "plain role-access" }, ...ROLES.map((role) => el("li", null,
  el("span", { class: "role-name", text: humanize(role) }), badge(p.roles[role].status),
  button("Access", () => view.openAccess(role), "quiet-button", `Execution and access for the ${role}`))));

/** Kept compact in NORMAL: project housekeeping is left to EXPERT. */
const HOUSEKEEPING = ["registration", "permissions", "session"];
const RECENT = 12;

/** The card in NORMAL's Engineering Control: one line until asked for, and a stop button while something runs. @param {View} view */
export function localCard(view) {
  const model = view.model;
  const p = model?.project;
  const { status, line } = cardSummary(model);
  const body = () => {
    if (!model || !p) return [];
    if (!model.enabled) return offNotes();
    const rows = recordRows(p.records.filter((r) => !HOUSEKEEPING.includes(r.kind)), stamp);
    const acted = [...evidence(view, p), rows.length ? sub("What was done") : null, rows.length ? recordList(rows.slice(0, RECENT), false) : null,
      rows.length > RECENT ? quiet("Expert mode lists every record.") : null, rows.length ? zoneLine() : null];
    if (isProduct()) return [
      quiet(p.workspace ? `Workspace: ${p.workspace}. Each role works in it through its provider connection (Providers). What a provider run did is under Provider runs.` : "This project has no workspace, so nothing can run in it. Choose one in the project's settings."),
      el("div", { class: "actions" }, button("Project settings", () => view.openSettings(), "quiet-button")),
      ...acted,
    ];
    if (!usesFixture(model)) return [
      quiet("This project is simulated: nothing is read, written or run on this computer for it now."),
      el("div", { class: "actions" }, button("Project settings", () => view.openSettings(), "quiet-button")),
      ...acted,
    ];
    return [
      el("p", { class: "local-note", text: HONEST }),
      p.workspace ? quiet(`Workspace: ${p.workspace}`) : quiet("No workspace is chosen."),
      roleLine(view, p),
      isBusy(model) ? sub("Running now") : null,
      isBusy(model) ? processList(p) : null,
      ...acted,
    ];
  };
  return el("section", { class: "card local" },
    el("div", { class: "local-head" }, el("h4", { text: "On this computer" }), status ? badge(status) : null, model && p && isBusy(model) ? stopButton(view, p) : null),
    quiet(line),
    lazy(view, "local", "Show details", body));
}

/** EXPERT's Engineering Control: the whole record. @param {View} view */
export function localBlock(view) {
  const model = view.model;
  const p = model?.project;
  const title = "Local execution (this computer)";
  if (!model || !p) return block(title, quiet("Checking this computer\u2026"));
  if (!model.enabled) return block(title, ...offNotes());
  const { status, line } = cardSummary(model);
  const rows = recordRows(p.records, stamp);
  return block(title,
    el("div", { class: "local-head" }, status ? badge(status) : null, el("span", { class: "quiet", text: line }), isBusy(model) ? stopButton(view, p) : null),
    usesFixture(model) ? el("p", { class: "local-note", text: HONEST }) : null,
    kv([
      ["workspace", p.location ? el("span", { class: "mono path", text: p.location }) : "none"],
      ["browser window", p.visibleBrowser ? "shown" : "hidden"],
    ]),
    roleLine(view, p),
    sub("Running now"),
    processList(p),
    ...evidence(view, p),
    sub("Execution records"),
    rows.length ? recordList(rows, true) : quiet("Nothing has been recorded."),
    zoneLine());
}

/** EXPERT's role panels. @param {View} view @param {Role} role @param {import("../../src/ui/model.js").RoleConfigView | null} [config] */
export function roleBlock(view, role, config) {
  const model = view.model;
  const r = model?.project?.roles[role];
  const title = "Execution and access";
  if (!model || !r) return block(title, quiet("Checking this computer\u2026"));
  return block(title,
    el("div", { class: "local-head" }, badge(r.status), el("span", { text: adapterName(model, r.adapter) }), el("span", { class: "quiet", text: r.environment })),
    model.enabled ? null : el("p", { class: "local-note", text: OFF }),
    quiet(r.reason),
    assurance(r, config),
    capabilityList(r),
    el("div", { class: "actions" }, button("Execution and access", () => view.openAccess(role), "quiet-button")));
}

const LONGEST = 200_000;

/** @typedef {import("./execution.js").Shot} Shot */
/** @typedef {import("./execution.js").ShotFacts} ShotFacts */
/** @typedef {import("../../src/ui/model.js").AssignmentModel} AssignmentModel */

/**
 * The facts about one screenshot. They are drawn at once from the execution record and again once the note written
 * beside the image, and the assignments that name its candidate, have been asked for.
 * @param {SheetUi} ui @param {Shot} item @param {Promise<AssignmentModel[]>} models @param {Node} size
 */
function shotFacts(ui, item, models, size) {
  const records = ui.execution?.project?.records ?? [];
  const projectId = ui.execution?.project?.id;
  const titles = new Map((ui.overview?.projects.find((p) => p.id === projectId)?.assignments ?? []).map((a) => [a.id, a.title]));
  const box = el("div", { class: "shot-facts" });
  /** @param {ShotFacts} f @param {boolean} looking */
  const draw = (f, looking) => {
    const c = f.candidate;
    const candidate = c ? `${c.ordinal === null ? c.id : `Candidate ${c.ordinal}`}${c.digest ? `, ${c.digest.slice(0, 19)}` : ""}` : looking ? "looking it up\u2026" : "not recorded";
    box.replaceChildren(el("dl", { class: "facts" }, ...[
      ["Taken", `${stamp(item.createdAt)} ${zoneName(item.createdAt)}`],
      ["Taken by", f.role ? humanize(f.role) : "not recorded"],
      ["Candidate", candidate],
      ["Assignment", f.assignmentId ? titles.get(f.assignmentId) ?? f.assignmentId : "not recorded"],
      ["Viewport", f.viewport ?? "not recorded"],
      ["Run", item.runId || "not recorded"],
    ].flatMap(([name, value]) => [el("dt", { text: name }), el("dd", { text: value })]), el("dt", { text: "Image size" }), el("dd", null, size)));
  };
  draw(screenshotFacts(item, records, []), true);
  const note = metadataOf(item, ui.execution?.project?.evidence ?? []);
  const described = note && projectId ? ui.evidenceText(projectId, note.id).then((text) => describedShot(item, text), () => item) : Promise.resolve(item);
  void Promise.all([models, described]).then(([found, told]) => draw(screenshotFacts(told, records, found), false));
  return box;
}

/** The assignments the screenshots belong to, each asked for once. All of the project's when a record no longer says which. @param {SheetUi} ui @param {string} projectId @param {Shot[]} items */
function modelsFor(ui, projectId, items) {
  const records = ui.execution?.project?.records ?? [];
  const named = items.map((i) => i.assignmentId ?? records.find((r) => r.runId === i.runId)?.assignmentId);
  const all = (ui.overview?.projects.find((p) => p.id === projectId)?.assignments ?? []).map((a) => a.id);
  const wanted = [...new Set(named.some((id) => !id) ? [...named, ...all] : named)].filter((id) => typeof id === "string" && id !== "").slice(0, 20);
  return Promise.all(wanted.map((id) => ui.assignmentOf(projectId, String(id)).catch(() => null)))
    .then((found) => /** @type {AssignmentModel[]} */ (found.filter((m) => m !== null)));
}

/** The picture, and the place its pixel size is written once it has arrived. @param {SheetUi} ui @param {string} projectId @param {Shot} item */
function sized(ui, projectId, item) {
  const image = /** @type {HTMLImageElement} */ (ui.picture(projectId, item.id, item.label));
  const size = el("span", { text: "loading\u2026" });
  image.addEventListener("load", () => { size.textContent = `${image.naturalWidth} \u00d7 ${image.naturalHeight} pixels`; });
  return { image, size };
}

/** @param {SheetUi} ui @returns {Shot[]} newest first, as the server sends them */
const screenshotsOf = (ui) => (ui.execution?.project && ui.execution.project.id === ui.draft.projectId ? ui.execution.project.evidence.filter((e) => e.kind === "screenshot") : []);

/** Two screenshots side by side, the earlier one first. @param {SheetUi} ui @returns {Sheet} */
export function compareSheet(ui) {
  const { draft } = ui;
  const title = "Compare screenshots";
  const projectId = String(draft.projectId ?? "");
  if (ui.execution?.project?.id !== projectId) return { title, body: [quiet("Checking this computer\u2026")] };
  const shots = screenshotsOf(ui);
  if (shots.length < 2) return { title, body: [quiet(`Two screenshots are needed to compare. This project has ${shots.length}.`)] };
  const listed = (/** @type {unknown} */ id) => shots.find((s) => s.id === id);
  if (!listed(draft.first)) draft.first = shots[1]?.id;
  if (!listed(draft.second)) draft.second = shots[0]?.id;
  const options = shots.map((s) => ({ value: s.id, label: s.label, note: stamp(s.createdAt).slice(5) }));
  /** @param {"first" | "second"} which @param {string} label */
  const choose = (which, label) => field(label, picker({ label, value: String(draft[which]), options, onPick: (v) => { draft[which] = v; ui.redraw(); } }));
  const pickers = el("div", { class: "compare-choose" }, choose("first", "First screenshot"), choose("second", "Second screenshot"));
  const pair = [listed(draft.first), listed(draft.second)].filter((s) => s !== undefined).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  if (draft.first === draft.second || pair.length < 2) return { title, body: [pickers, el("p", { class: "warn", text: "Choose two different screenshots." })] };

  const models = modelsFor(ui, projectId, pair);
  const columns = pair.map((item, i) => {
    const { image, size } = sized(ui, projectId, item);
    const full = () => ui.show("evidence", { projectId, id: item.id, kind: "screenshot", label: item.label, actual: true, back: { projectId, first: draft.first, second: draft.second } });
    return el("section", { class: "compare-side" },
      el("h3", { text: i === 0 ? "Earlier" : "Later" }),
      el("p", { class: "compare-label", text: item.label }),
      el("button", { type: "button", class: "compare-picture", label: `Full resolution: ${item.label}`, title: "Show at full resolution", onclick: full }, image),
      el("div", { class: "actions" },
        button("Full resolution", full, "quiet-button", `Full resolution of the ${i === 0 ? "earlier" : "later"} screenshot`),
        button("Download", () => ui.download(projectId, item.id, screenshotName(projectId, item)), "quiet-button", `Download the ${i === 0 ? "earlier" : "later"} screenshot`)),
      shotFacts(ui, item, models, size));
  });
  return { title, body: [pickers, el("div", { class: "compare-grid" }, ...columns), zoneLine()] };
}

/** One screenshot in full, or one log as text. @param {SheetUi} ui @returns {Sheet} */
export function evidenceSheet(ui) {
  const { draft } = ui;
  const projectId = String(draft.projectId ?? "");
  const id = String(draft.id ?? "");
  const label = String(draft.label ?? "Evidence");
  if (draft.kind === "screenshot") {
    const shots = screenshotsOf(ui);
    const item = shots.find((s) => s.id === id);
    const shown = sized(ui, projectId, item ?? /** @type {Shot} */ ({ id, label }));
    shown.image.className = draft.actual === true ? "shot-full actual" : "shot-full";
    const back = /** @type {Record<string, unknown> | undefined} */ (draft.back);
    return {
      title: label,
      body: [
        el("div", { class: "actions" },
          back ? button("Back to comparison", () => ui.show("compare", back), "quiet-button") : null,
          button(draft.actual === true ? "Fit to the window" : "Actual size", () => { draft.actual = draft.actual !== true; ui.redraw(); }, "quiet-button"),
          button("Download", () => ui.download(projectId, id, screenshotName(projectId, { id, label })), "quiet-button"),
          !back && shots.length > 1 ? button("Compare with another", () => ui.show("compare", { projectId, first: id }), "quiet-button") : null),
        el("div", { class: "shot-frame" }, shown.image),
        ...(item ? [shotFacts(ui, item, modelsFor(ui, projectId, [item]), shown.size)] : []),
      ],
    };
  }
  const pre = el("pre", { class: "evidence-text", text: "Loading\u2026" });
  void ui.evidenceText(projectId, id).then((text) => {
    pre.textContent = text === null ? "This evidence could not be read." : text.length > LONGEST ? `${text.slice(0, LONGEST)}\n[cut here]` : text;
  });
  return { title: label, body: [pre] };
}

// ---- resource limits -------------------------------------------------------------------------------------------------

/** @typedef {{ set: Record<string, number>, effective: Record<string, number>, ranges: Record<string, [number, number]> }} LimitReport */
/** Both levels as the server reports them, or why they could not be read. @typedef {{ error: string } | { projectId: string | null, name: string, global: LimitReport, project: LimitReport | null }} ResourceLimits */

/**
 * The resource limits for all projects and for the current one, in the Limits dialog. Closed until asked for.
 * @param {{ resources?: ResourceLimits | null, draft: Record<string, unknown>, refusal?: string, redraw: () => void,
 *   saveResources: (projectId: string | null, limits: Record<string, number>) => void }} ui
 * @returns {Node[]} nothing where local execution is off
 */
export function resourceSection(ui) {
  const r = ui.resources;
  if (r === null) return [];
  const open = /** @type {Set<string>} */ (ui.draft.open ??= new Set());
  const section = (/** @type {Array<Node | null>} */ ...body) => [details(open, "resources", "Execution resource limits", ...body)];
  if (r === undefined) return section(quiet("Checking this computer\u2026"));
  if ("error" in r) return section(quiet(r.error));
  const levels = [{ key: "g", name: "all projects", head: "All projects", projectId: /** @type {string | null} */ (null), report: r.global },
    ...(r.project && r.projectId ? [{ key: "p", name: r.name, head: r.name, projectId: r.projectId, report: r.project }] : [])];
  // Filled from the record when it arrives, then left as typed until the record is read again.
  if (ui.draft.limitsOf !== r) {
    ui.draft.limitsOf = r;
    ui.draft.problem = "";
    for (const l of levels) ui.draft[`limits-${l.key}`] = Object.fromEntries(LIMIT_FIELDS.map((f) => [f.key, showLimit(f.key, l.report.set[f.key])]));
  }
  const inForce = (r.project ?? r.global).effective;
  const cell = (/** @type {string} */ name, /** @type {Node} */ value) => el("span", { class: "limit-cell" }, el("span", { class: "limit-cell-name", text: name }), value);
  const rows = LIMIT_FIELDS.map((f) => el("div", { class: "limit-row" },
    el("span", { class: "limit-name", text: f.unit ? `${f.label}, ${f.unit}` : f.label }),
    ...levels.map((l) => {
      const typed = /** @type {Record<string, string>} */ (ui.draft[`limits-${l.key}`]);
      const box = /** @type {HTMLInputElement} */ (el("input", { type: "text", label: `${f.label} for ${l.name}${f.unit ? `, ${f.unit}` : ""}` }));
      box.setAttribute("inputmode", "decimal");
      box.setAttribute("autocomplete", "off");
      box.setAttribute("placeholder", l.key === "g" ? showLimit(f.key, l.report.effective[f.key]) : "not set");
      box.value = typed[f.key] ?? "";
      box.addEventListener("input", () => { typed[f.key] = box.value; });
      return cell(l.head, box);
    }),
    cell("In force", el("span", { class: "limit-force", text: showLimit(f.key, inForce[f.key]) === "no limit" ? "no limit" : `${showLimit(f.key, inForce[f.key])} ${f.unit}`.trim() }))));
  const save = (/** @type {typeof levels[number]} */ l) => {
    const out = limitsToSend(/** @type {Record<string, string>} */ (ui.draft[`limits-${l.key}`]), l.report.set, l.report.ranges);
    ui.draft.problem = "problem" in out ? out.problem : "";
    if ("problem" in out) ui.redraw(); else ui.saveResources(l.projectId, out.limits);
  };
  const problem = String(ui.draft.problem || ui.refusal || "");
  return section(
    el("p", { class: "quiet", text: "On Windows, for the scripts, tests and servers of a run, memory, processor share and process count are enforced by Windows: without that, they are not started. NEXUS's own tools for a run, such as git, are not under these three limits. The stand-in provider's program is put under them where Windows can set that up, and runs without them where it cannot. NEXUS itself enforces time, output and the counts, and checks what scripts, tests and servers write to disk, while they run and after each. On Windows, the browser NEXUS drives is held by Windows to the same memory and processor limits, and to a process count of at least 64 because a browser is many processes; without that it is not started. Elsewhere it is under no memory, processor or process limit, and neither is any program." }),
    el("p", { class: "quiet", text: "Where both levels set a limit, the stricter one wins, so a project can lower a limit but never raise it. An empty box sets nothing at that level." }),
    el("div", { class: `limit-table levels-${levels.length}` },
      el("div", { class: "limit-row limit-head" }, el("span", { text: "Limit" }), ...levels.map((l) => el("span", { text: l.head })), el("span", { text: "In force" })),
      ...rows),
    problem ? el("p", { class: "warn", text: problem }) : null,
    el("div", { class: "actions" }, ...levels.map((l) => button(`Save for ${l.name}`, () => save(l)))));
}
