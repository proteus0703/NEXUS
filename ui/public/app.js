// @ts-check
// NEXUS workspace (NEXUS-04B). Plain JavaScript, no framework, no network access except this server.
// NORMAL and EXPERT are two presentations of one server record: switching between them, or between projects, changes only
// what is shown. Every string from the server may originate from an agent and is only ever put into the page as text.
// In the demonstration the browser holds no owner credential: it sends intent plus the page token, and the server acts as
// the SYNTHETIC owner. In operational mode the owner signs in (auth.js) and every request also carries that session.
// With local execution switched on the page carries no token; it comes from the address the owner was given (session.js).

import { promptLine, exportPath, fingerprint, humanize, manifestDigest, selectionFromHash, selectionToHash, stageStrip, stateClass, bringToDecision, decisionCard, isProduct, setProduct, readWorkspace } from "./view.js";
import { conversationFor, friendlyError, headline, newlyCompleted, panelStatus, ROLE_NAME } from "./conversation.js";
import { activityRows, activitySummary, selectRows } from "./activity.js";
import { renderRows, renderSummary } from "./activity-view.js";
import { createChat } from "./chat.js";
import { assignmentPrimary, modelFor, projectActions } from "./controls.js";
import { effectiveTimeZone, el, redrawKeepingFocus, redrawKeepingPlace, setTimeZone, showMode } from "./dom.js";
import { needsPolling, refusalText, usesFixture } from "./execution.js";
import { localBlock, localCard, popRow, roleBlock } from "./execution-view.js";
import { expertData, renderExpert } from "./expert.js";
import { controlData, nothingYet, renderControl } from "./normal.js";
import { splitAt, splitByKey } from "./layout.js";
import { closePickers, picker } from "./picker.js";
import { renderProjects } from "./sidebar.js";
import { choiceEditor, connectionNotice } from "./config-editor.js";
import { LIVE_SHEETS, SHEETS } from "./sheets.js";
import { providerRunsSheet } from "./providers-runs.js";
import { opensByItself, wizardSheet } from "./wizard.js";
import { manageWindow } from "./windows.js";
import { choiceProblem, statusLabel } from "./workspace.js";
import { createChannel } from "./channel.js";
import { accessKey, deviceStore, sessionStore, viewStore, identityStore } from "./session.js";
import { createAuthUi, nexusAnswer } from "./auth.js";

/** @typedef {import("../../src/ui/model.js").Overview} Overview */
/** @typedef {import("../../src/ui/model.js").AssignmentModel} AssignmentModel */
/** @typedef {import("../../src/ui/model.js").ProjectSummary} ProjectSummary */
/** @typedef {import("../../src/ui/model.js").ConfigPayload} ConfigPayload */
/** @typedef {import("../../src/ui/model.js").AgentChoice} AgentChoice */
/** @typedef {import("../../src/ui/model.js").Preferences} Preferences */
/** @typedef {import("../../src/ui/model.js").PreferencesModel} PreferencesModel */
/** @typedef {import("../../src/ui/model.js").PanelName} PanelName */
/** @typedef {import("../../src/ui/model.js").Role} Role */
/** @typedef {import("./execution.js").ExecutionModel} ExecutionModel */

const served = document.querySelector('meta[name="nexus-ui-token"]')?.getAttribute("content") || "";
// The address is read before the channel is made: it may carry the identity the channel is held to.
let token = served || accessKey(window, otherIdentity) || "";
const identity = identityStore(window);
/** An address naming another NEXUS than this browser keeps was not used. It stays said: it may not have been the owner's doing. */
function otherIdentity() {
  const node = byId("identity-refused");
  node.textContent = "The address just opened names a different NEXUS from the one this browser keeps, so it was not used. If you did not reinstall or move NEXUS, do not use that address again. If you did: close every tab of this address, then clear this site's data in your browser's settings and open the address NEXUS printed. If you are not sure, see \"If an impostor's page may have been shown\" in NEXUS's security guide.";
  node.hidden = false;
}
const channel = createChannel({
  fetch: (path, init) => fetch(path, init), crypto, origin: window.location.origin, secure: window.location.protocol === "https:", open: served !== "",
  pin: identity,
  report: (warning) => { const node = byId("identity-warning"); node.textContent = warning ?? ""; node.hidden = warning === null; },
});
/** An open tab loads itself again only from what is proven to be NEXUS: anything else would be given what the browser keeps. */
const loadAgain = () => { void channel.proven().then((yes) => { if (yes) location.reload(); else setTimeout(loadAgain, RETRY_MAX_MS); }); };
const POLL_MS = 1200;
/** The longest wait between tries while NEXUS cannot be reached. */
const RETRY_MAX_MS = 15_000;

/** Where windows were left before there was a record to keep it in (the sign-in screens). @type {Record<string, import("./windows.js").Layout>} */
const unkept = {};
/** Where each kind of window was left, and how it is kept: with the presentation preferences, without redrawing the page. */
const windowLayouts = {
  load: (/** @type {string} */ type) => app.prefs?.windows?.[type] ?? unkept[type],
  save: (/** @type {string} */ type, /** @type {import("./windows.js").Layout} */ layout) => {
    unkept[type] = layout;
    if (!app.prefs) return;
    const windows = { ...app.prefs.windows, [type]: layout };
    app.prefs = { ...app.prefs, windows };
    void api("/api/preferences", { windows }).then((r) => { if (resultOf(r.json) === undefined) toast(friendlyError(r.json), "bad"); }).catch(() => toast("The layout could not be saved.", "bad"));
  },
};
/** Set once the server has owner accounts and this tab is signed in to one. The demonstration never sets it. */
let operational = false;
const authUi = createAuthUi({
  document,
  port: window.location.port,
  window: (box, header, maxButton) => manageWindow(box, { header, maxButton, type: () => box.getAttribute("data-window") ?? "auth", ...windowLayouts }),
  store: sessionStore(window),
  device: deviceStore(window),
  request: async (method, path, body, headers) => {
    const res = await request(path, method === "POST" ? body ?? {} : undefined, headers);
    return { status: res.status, body: await jsonOf(res), unproven: /** @type {{ unproven?: boolean }} */ (res).unproven };
  },
  onSignedIn: () => { operational = true; signedIn(); void begin(); },
  // Nothing of the signed-in page is kept: it is loaded again and asks for the password. What it must still say, such
  // as that work was halted, goes with this tab's own entry of the history.
  onSignedOut: (say) => { if (say) history.replaceState({ say }, ""); loadAgain(); },
  said: history.state?.say,
  onOpen: () => { void begin(); },
});
if (history.state?.say) history.replaceState(null, "");

/** Takes away the words that are only true of the demonstration's stand-in owner. */
function signedIn() {
  showMode(true, byId("mode-badge"), document.querySelector("#foot > span:nth-of-type(2)"));
  for (const b of document.querySelectorAll("[title*=' (synthetic owner)']")) b.setAttribute("title", (b.getAttribute("title") ?? "").replace(" (synthetic owner)", ""));
}
/** @type {Role[]} */
const ROLES = ["architect", "implementer", "reviewer"];
/** @type {PanelName[]} */
const PANELS = [...ROLES, "control"];

/**
 * @type {{ overview: Overview | null, config: ConfigPayload | null, model: AssignmentModel | null,
 *   selection: { projectId: string, assignmentId: string } | null, busy: Set<string>, seen: Map<string, string>,
 *   prefs: Preferences | null, shown: string, bound: string, view: "workspace" | "activity", filter: { query: string, status: string, sort: string },
 *   sheet: { name: string, draft: Record<string, unknown> } | null, pop: { role: Role, draft: AgentChoice } | null,
 *   query: string, showArchived: boolean, toReview: string, local: Map<string, ExecutionModel>, refusal: string,
 *   setup: import("./sheets.js").SetupReport | null, resources?: import("./execution-view.js").ResourceLimits | null }}
 */
const app = { overview: null, config: null, model: null, selection: selectionFromHash(location.hash) ?? selectionFromHash(viewStore(window).get() ?? ""), busy: new Set(), seen: new Map(), prefs: null, shown: "", bound: "", view: "workspace", filter: { query: "", status: "all", sort: "attention" }, sheet: null, pop: null, query: "", showArchived: false, toReview: "", local: new Map(), refusal: "", setup: null };
/** details elements the user has opened, kept across re-renders. @type {Set<string>} */
const openDetails = new Set();

/** @param {string} id @returns {HTMLElement} */
function byId(id) {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing element #${id}`);
  return e;
}
/** @param {string} id */
const button = (id) => /** @type {HTMLButtonElement} */ (byId(id));
const dialog = () => /** @type {HTMLDialogElement} */ (byId("sheet"));

/** The project on screen. */
const project = () => app.overview?.projects.find((p) => p.id === app.selection?.projectId);
/** Whether NEXUS's own fixed scripts act on this computer for the project: never in the application, where a role works through a provider or not at all. */
const localProject = (/** @type {string} */ projectId) => !isProduct() && usesFixture(app.local.get(projectId));
const liveProject = () => { const p = project(); return !!p && Object.values(p.team).some((c) => c.live === true); };
const key = () => (app.selection ? `${app.selection.projectId}/${app.selection.assignmentId}` : "");

const chat = createChat({
  toast,
  rerender: () => render(),
  review: () => review(),
  visible: (role) => app.view === "workspace" && !dialog().open && getComputedStyle(byId(`thread-${role}`)).visibility === "visible",
  selection: () => {
    const s = app.selection;
    const p = project();
    if (!s || !p) return null;
    const assignment = p.assignments.find((a) => a.id === s.assignmentId);
    const shown = app.model?.panels.control.assignment;
    return { ...s, projectName: p.name, assignmentTitle: assignment?.title ?? "", ready: shown?.projectId === s.projectId && shown?.id === s.assignmentId, local: localProject(s.projectId), live: liveProject(), execution: p.execution ?? null };
  },
  unread: (role, count) => {
    const badge = byId(`unread-${role}`);
    badge.hidden = count === 0;
    badge.textContent = String(count);
    badge.title = `${count} new message(s)`;
  },
});

// ---- talking to the server ------------------------------------------------------------------------------------------------

/**
 * The one way out: a request to this server, carrying the key and, when signed in, the session.
 * @param {string} path @param {unknown} [body] @param {Record<string, string>} [headers] @returns {Promise<Response>}
 */
function request(path, body, headers = {}) {
  const sent = { "X-NEXUS-UI-Token": token, ...authUi.headers(), ...headers };
  return channel.send(path, body === undefined
    ? { method: "GET", headers: sent }
    : { method: "POST", headers: { "Content-Type": "application/json", ...sent }, body: JSON.stringify(body) });
}

/** @param {Response} res @returns {Promise<unknown>} */
const jsonOf = (res) => res.json().then((v) => /** @type {unknown} */ (v), () => null);

/** The error of a refusal, if there is one. @param {unknown} json @returns {{ code: string }} */
function errorOf(json) {
  const e = /** @type {{ error?: { code?: unknown } } | null} */ (json)?.error;
  return { code: String(e?.code ?? "") };
}

/**
 * A request and what the server may ask for on the way: the password again for one high-impact action, or signing in.
 * `said` is true when the owner has already been told why, so the caller need not.
 * @param {string} path @param {unknown} [body]
 * @returns {Promise<{ res: Response, json: unknown, said: boolean }>} `json` is the refusal; a success is left unread
 */
async function send(path, body) {
  // What is confirmed is what is sent: a copy taken now, so that nothing typed or redrawn meanwhile can change it.
  const sent = body === undefined ? undefined : /** @type {unknown} */ (JSON.parse(JSON.stringify(body)));
  const { notice, ...outcome } = await authUi.send((headers) => request(path, sent, headers));
  if (notice) toast(notice, "bad");
  return outcome;
}

/**
 * @param {string} path @param {unknown} [body]
 * @returns {Promise<{ status: number, json: unknown, said: boolean }>}
 */
async function api(path, body) {
  const { res, json, said } = await send(path, body);
  const answer = res.ok ? await jsonOf(res) : json;
  // A gateway's page, or anything else that is not NEXUS's answer, is the same as no answer. Nothing is sent again.
  if (!nexusAnswer(res.status, answer)) throw new Error("NEXUS did not answer");
  return { status: res.status, json: answer, said };
}

/** @param {unknown} json @returns {unknown} */
function resultOf(json) {
  return typeof json === "object" && json !== null && /** @type {{ ok?: unknown }} */ (json).ok === true ? /** @type {{ result?: unknown }} */ (json).result : undefined;
}

/** A short message that goes away by itself. @param {string} text @param {"ok" | "bad" | "done"} kind */
function toast(text, kind) {
  const node = el("div", { class: `toast ${kind}`, text });
  // A dialog covers the page, so its messages go inside it.
  (dialog().open ? byId("sheet-toasts") : byId("toasts")).append(node);
  setTimeout(() => { node.remove(); }, kind === "bad" ? 9000 : 5000);
}

/**
 * Sends one control request and reports a refusal in words. While it is out, the same assignment cannot be asked again;
 * other assignments and projects are not blocked.
 * @param {string} path @param {Record<string, unknown>} body @param {string} [done] what to say on success
 * @returns {Promise<Record<string, unknown> | undefined>} the result, or undefined when refused
 */
async function act(path, body, done) {
  const mine = typeof body.projectId === "string" && typeof body.assignmentId === "string" ? `${body.projectId}/${body.assignmentId}` : "";
  if (mine !== "") {
    if (app.busy.has(mine)) return undefined;
    app.busy.add(mine);
    render();
  }
  /** @type {Record<string, unknown> | undefined} */
  let result;
  // What the server refuses about this computer is told in its own words, and stays in the dialog that asked.
  const local = path.startsWith("/api/execution-") || path === "/api/project-create" || path === "/api/project-blueprint" || path === "/api/assignments" || path === "/api/assignment-revise";
  if (local) app.refusal = "";
  try {
    const r = await api(path, body);
    result = /** @type {Record<string, unknown> | undefined} */ (resultOf(r.json));
    if (result === undefined) {
      if (local) app.refusal = refusalText(r.json);
      if (!r.said) toast(local ? app.refusal : friendlyError(r.json), "bad");
    } else if (done) toast(done, "ok");
  } catch {
    toast("NEXUS did not confirm that. It is not sent again by itself: look before pressing again.", "bad");
  } finally {
    if (mine !== "") app.busy.delete(mine);
    if (local && typeof body.projectId === "string") await loadExecution(body.projectId);
    await refresh();
    if (local) redrawSheet();
  }
  return result;
}

// ---- local execution ------------------------------------------------------------------------------------------------------

/** The server's model of one project's execution, or of none (for a new project). @param {string} projectId @returns {Promise<ExecutionModel | null>} */
async function fetchExecution(projectId) {
  const r = await api(projectId === "" ? "/api/execution" : `/api/execution?project=${encodeURIComponent(projectId)}`);
  return /** @type {ExecutionModel | null} */ (resultOf(r.json) ?? null);
}

/** @param {string} projectId */
async function loadExecution(projectId) {
  try {
    const model = await fetchExecution(projectId);
    if (model) app.local.set(projectId, model);
  } catch { /* the next refresh reports an unreachable server */ }
}

/** Once per project, and then only while something can change it or it is being looked at. @param {string} projectId */
function wantsExecution(projectId) {
  const model = app.local.get(projectId);
  return !model || needsPolling(model) || openDetails.has("local") || ["access", "project"].includes(app.sheet?.name ?? "");
}

/** Screenshots are fetched with the key and shown from memory. Keyed "project/evidence". @type {Map<string, Promise<string | null>>} */
const pictures = new Map();

/** @param {string} projectId @param {string} id */
const evidencePath = (projectId, id) => `/api/evidence?project=${encodeURIComponent(projectId)}&id=${encodeURIComponent(id)}`;

/** @param {string} projectId @param {string} id @param {string} label */
function picture(projectId, id, label) {
  const image = el("img", { class: "shot" });
  image.setAttribute("alt", label);
  const at = `${projectId}/${id}`;
  let url = pictures.get(at);
  if (!url) {
    url = send(evidencePath(projectId, id)).then(async ({ res }) => (res.ok ? URL.createObjectURL(await res.blob()) : null)).catch(() => null);
    pictures.set(at, url);
  }
  void url.then((u) => {
    if (u) { image.setAttribute("src", u); return; }
    pictures.delete(at); // ask again next time
    image.setAttribute("alt", `${label} (could not be loaded)`);
  });
  return image;
}

function forgetPictures() {
  for (const url of pictures.values()) void url.then((u) => { if (u) URL.revokeObjectURL(u); });
  pictures.clear();
}

/** Saves bytes this server sent as a file on this computer. @param {Blob} blob @param {string} name */
function saveFile(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = el("a");
  link.setAttribute("href", url);
  link.setAttribute("download", name);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** One screenshot, as recorded. @param {string} projectId @param {string} id @param {string} name */
async function downloadEvidence(projectId, id, name) {
  try {
    const { res, said } = await send(evidencePath(projectId, id));
    if (!res.ok) { if (!said) toast("The server refused to send that image.", "bad"); return; }
    saveFile(await res.blob(), name);
    toast(`Downloaded ${name}.`, "ok");
  } catch {
    toast("The server could not be reached.", "bad");
  }
}

/**
 * A project's record and evidence as one .zip, built by the server and saved here. A refusal is shown in its own words.
 * @param {string} projectId @param {boolean} screenshots
 * @returns {Promise<{ name: string, digest: string | null } | undefined>} what was saved, or nothing
 */
async function exportEvidence(projectId, screenshots) {
  toast("Preparing the evidence package\u2026", "ok");
  try {
    const { res, json, said } = await send(exportPath(projectId, effectiveTimeZone(), screenshots));
    if (!res.ok) { if (!said) toast(refusalText(json), "bad"); return undefined; }
    const sent = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `nexus-evidence-${projectId}.zip`;
    const name = sent.replace(/[^A-Za-z0-9._-]+/g, "-");
    saveFile(await res.blob(), name);
    toast(`Exported ${name}.`, "ok");
    return { name, digest: manifestDigest(res.headers.get("x-nexus-manifest-sha256")) };
  } catch {
    toast("The server could not be reached.", "bad");
    return undefined;
  }
}

/** The export dialog for the chosen project; screenshots start left out each time it is opened. */
function openExport() {
  const p = project();
  if (p) showSheet("export", { projectId: p.id, name: p.name });
}

/** What the server detected, or nothing where it has no setup report (the guide is then not offered). */
async function loadSetup() {
  try {
    const r = await api("/api/setup");
    const got = /** @type {{ sections?: unknown, result?: unknown } | null} */ (r.json);
    const report = r.status === 200 ? /** @type {import("./sheets.js").SetupReport | undefined} */ (resultOf(r.json) ?? got) : undefined;
    app.setup = report && Array.isArray(report.sections) ? report : null;
  } catch {
    app.setup = null;
  }
}

/** @param {string} projectId @param {string} assignmentId */
async function assignmentOf(projectId, assignmentId) {
  const r = await api(`/api/assignment?project=${encodeURIComponent(projectId)}&id=${encodeURIComponent(assignmentId)}`);
  return /** @type {AssignmentModel | null} */ (resultOf(r.json) ?? null);
}

/** @param {string} projectId @param {string} id @returns {Promise<string | null>} */
async function evidenceText(projectId, id) {
  try {
    const { res } = await send(evidencePath(projectId, id));
    return res.ok ? await res.text() : null;
  } catch {
    return null;
  }
}

/** What the views of one project's execution need from the page. @param {string} projectId */
function localView(projectId) {
  return {
    model: app.local.get(projectId) ?? null,
    openDetails,
    post: (/** @type {string} */ path, /** @type {Record<string, unknown>} */ body, /** @type {string | undefined} */ done) => act(path, body, done),
    picture,
    openEvidence: (/** @type {import("./execution.js").Evidence} */ e) => showSheet("evidence", { projectId, id: e.id, kind: e.kind, label: e.label }),
    openAccess: (/** @type {Role} */ role) => showSheet("access", { projectId, role }),
    openSettings: () => openProjectSettings(),
    openCompare: () => showSheet("compare", { projectId }),
  };
}

/** The status line and the new-assignment label say which kind of project this is. */
function renderLocalWording() {
  const local = app.view === "workspace" && localProject(app.selection?.projectId ?? "");
  byId("foot-local").hidden = !local;
  const live = app.view === "workspace" && liveProject();
  document.title = isProduct() ? "NEXUS workspace" : live ? "NEXUS workspace (real provider roles)" : local ? "NEXUS workspace (simulated reasoning, real local actions)" : "NEXUS workspace (simulated)";
  if (operational) showMode(true, byId("mode-badge"), null, live);
}

/** Saves a presentation preference. It applies at once; the server keeps it for next time. @param {Partial<Preferences>} patch */
async function save(patch) {
  if (!app.prefs) return;
  app.prefs = { ...app.prefs, ...patch };
  applyPreferences();
  render();
  try {
    const r = await api("/api/preferences", patch);
    if (resultOf(r.json) === undefined) toast(friendlyError(r.json), "bad");
  } catch {
    toast("The layout could not be saved.", "bad");
  }
}

// ---- refresh --------------------------------------------------------------------------------------------------------------

let refreshing = 0;
/** How many tries in a row got no answer. Zero while NEXUS answers. */
let unanswered = 0;
/** Says, once and in one place, that what is on screen may be old. Nothing here changes what the host is doing. */
function connection(/** @type {boolean} */ reached) {
  unanswered = reached ? 0 : unanswered + 1;
  byId("offline").hidden = reached;
}
async function refresh() {
  const mine = ++refreshing;
  try {
    const read = await readWorkspace(api);
    connection(read.reached);
    const { o, c, overview, config } = read;
    if (!o || !c) return;
    byId("needkey").hidden = o.status !== 403 || errorOf(o.json).code === "STEP_UP_REQUIRED" || token.length === 64 && !!overview;
    if (!byId("needkey").hidden) return;
    if (!overview || !config) { if (!o.said && !c.said) toast(friendlyError(overview ? c.json : o.json), "bad"); return; }
    // The saved layout, where the first try for it got no answer.
    if (!app.prefs) await loadPreferences();
    const selection = chooseSelection(overview);
    /** @type {AssignmentModel | null} */
    let model = null;
    if (selection && selection.assignmentId !== "") {
      const m = await api(`/api/assignment?project=${encodeURIComponent(selection.projectId)}&id=${encodeURIComponent(selection.assignmentId)}`);
      model = /** @type {AssignmentModel | null} */ (resultOf(m.json) ?? null);
    }
    const execution = selection && wantsExecution(selection.projectId) ? await fetchExecution(selection.projectId) : null;
    if (mine !== refreshing) return; // a newer refresh has started; do not draw over it with older data
    if (selection && execution) app.local.set(selection.projectId, execution);
    for (const done of newlyCompleted(app.overview, overview)) toast(`${done.title} is complete.`, "done");
    app.overview = overview;
    app.config = config;
    app.model = model;
    render();
  } catch {
    connection(false);
  }
}

/** @param {Overview} overview */
function chooseSelection(overview) {
  const sel = app.selection;
  const found = overview.projects.find((p) => p.id === sel?.projectId) ?? overview.projects.find((p) => !p.archived) ?? overview.projects[0];
  if (!found) { app.selection = null; return null; }
  const assignment = found.assignments.find((a) => found.id === sel?.projectId && a.id === sel?.assignmentId) ?? found.assignments[0];
  app.selection = { projectId: found.id, assignmentId: assignment?.id ?? "" };
  const h = selectionToHash(found.id, app.selection.assignmentId);
  viewStore(window).set(h);
  if (location.hash !== h) history.replaceState(null, "", h);
  return app.selection;
}

/** @param {string} projectId @param {string} assignmentId */
function choose(projectId, assignmentId) {
  if (app.selection?.projectId !== projectId) forgetPictures();
  app.selection = { projectId, assignmentId };
  app.model = modelFor(app.model, app.selection);
  closeConfig(); // a configuration box left open would still act on the previous project
  closePickers();
  peek(false);
  followSelection();
  showView("workspace");
  history.replaceState(null, "", selectionToHash(projectId, assignmentId));
  render(); // nothing of the previous assignment stays usable while this one loads
  void refresh();
}

/** Each message box shows the draft of the conversation now selected. */
function followSelection() {
  if (app.bound === key()) return;
  app.bound = key();
  chat.selectionChanged();
}

/** Opens a project on whatever needs attention, else its first assignment. @param {string} projectId */
function chooseProject(projectId) {
  const found = app.overview?.projects.find((p) => p.id === projectId);
  const first = found?.assignments.find((a) => a.pendingDecision !== null) ?? found?.assignments.find((a) => a.running) ?? found?.assignments[0];
  choose(projectId, first?.id ?? "");
}

// ---- rendering ------------------------------------------------------------------------------------------------------------

/**
 * Re-renders a region only when what it displays changed. A conversation that was scrolled to its end stays there.
 * @param {string} name @param {unknown} data @param {string} id @param {() => Node[]} build @param {boolean} [follow]
 */
function renderRegion(name, data, id, build, follow = false) {
  const fp = fingerprint(data);
  if (app.seen.get(name) === fp) return;
  const first = !app.seen.has(name);
  app.seen.set(name, fp);
  const body = byId(id);
  const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  const top = body.scrollTop;
  redrawKeepingFocus(body, () => document.activeElement, () => {
    body.replaceChildren(...build());
    body.scrollTop = follow && (first || atEnd) ? body.scrollHeight : first ? 0 : top;
  });
}

const ui = {
  openDetails,
  get exclusive() { return app.busy.has(key()); },
  /** Whether work in the project on screen really acts on this computer. */
  get local() { return localProject(app.selection?.projectId ?? ""); },
  /** Whether a role of the project on screen runs through a real provider connection: a model is called for it. */
  get live() { return liveProject(); },
  get operational() { return operational; },
  decide: sendDecision,
  /** Takes the finished work of a run that was cut off, or allows its step to run again. @param {"take" | "run-again"} action @param {string} runId */
  finished: (action, runId) => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    if (!c) return;
    void act(`/api/completed-work-${action}`, { projectId: c.projectId, assignmentId: c.id, runId }, action === "take" ? "The finished work was used." : "The step may run again.");
  },
  /** Leaves the assignment unattended, or comes back to it. @param {boolean} on */
  unattended: (on) => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    if (c) void act("/api/assignment-unattended", { projectId: c.projectId, assignmentId: c.id, on }, on ? "You will not be asked; anything not approved beforehand is refused." : "You will be asked again.").then(() => refresh());
  },
  /** Delegates permissions for the assignment, or takes them back. @param {boolean} on @param {string[]} classes @param {string} disclosure */
  delegate: (on, classes, disclosure) => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    if (c) void act("/api/assignment-delegate", { projectId: c.projectId, assignmentId: c.id, on, classes, disclosure }, on ? "Delegated for this assignment." : "The delegation was taken back.").then(() => refresh());
  },
  /** @param {string[]} commands */
  allowEscalated: (commands) => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    if (c) void act("/api/assignment-allow-escalated", { projectId: c.projectId, assignmentId: c.id, commands }, "Allowed. The Implementer continues.").then(() => refresh());
  },
  /** Sends a blocked assessment's findings to the Implementer. */
  correct: () => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    if (c) void act("/api/assignment-correct", { projectId: c.projectId, assignmentId: c.id }, "The findings were sent to the Implementer.").then(() => refresh());
  },
  /** Deletes the files a run left outside the plan, as listed. */
  removeFiles: () => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    // At most as many as the confirmation can show whole.
    const files = (modelFor(app.model, app.selection)?.panels.control.leftovers ?? []).slice(0, 20);
    if (c && files.length > 0) void act("/api/remove-generated-files", { projectId: c.projectId, assignmentId: c.id, files }, "Files deleted.").then(() => refresh());
  },
  /** Reopens an assignment that an execution limit ended. */
  recover: () => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    if (c) void act("/api/assignment-recover", { projectId: c.projectId, assignmentId: c.id }, "Reopened.").then(() => refresh());
  },
  /** @param {string} projectId @param {string} assignmentId */
  open: (projectId, assignmentId) => choose(projectId, assignmentId),
  /** What a refused step names, from the message that says why. @param {"role" | "consent" | "connection" | "project" | "limits"} open @param {Role} role */
  resolve: (open, role) => resolveHeld(open, role),
  /** Whether this browser is on the computer NEXUS runs on: only then can a folder or a page be opened there. */
  onHost: ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname),
  /** @param {"folder" | "application"} what */
  openDelivery: (what) => {
    const c = modelFor(app.model, app.selection)?.panels.control.assignment;
    if (c) void act("/api/delivery-open", { projectId: c.projectId, assignmentId: c.id, what }, what === "folder" ? "The project folder was opened." : "The application's page was opened.");
  },
};

/** Sends the decision exactly as displayed. @param {"approve" | "reject" | "confirm"} action */
function sendDecision(action) {
  const a = modelFor(app.model, app.selection)?.panels.control.approval;
  if (!a) return;
  if (action === "confirm") { void act("/api/confirm", { ...a.binding }, "Accepted."); return; }
  const done = action === "reject" ? "Rejected." : a.highImpact ? "Step 1 recorded. Confirm to finish." : "Approved.";
  // The server takes what was approved to the next role by itself: nothing more is asked for from here.
  void act("/api/decision", { ...a.binding, verdict: action }, done);
}

function render() {
  const o = app.overview;
  if (!o) return;
  setProduct(o.providerSetup?.operational === true);
  followSelection();
  renderBanners(o);
  renderSidebar(o);
  renderProjectBar(o);
  renderAssignmentBar(o);
  renderConfigChips();
  renderLocalWording();
  renderPanels(o);
  renderPopAccess();
  renderActivity(o);
  if (app.sheet && providerSheet(app.sheet)) pollProviderSheet(app.sheet);
  else if (app.sheet && LIVE_SHEETS.includes(app.sheet.name)) renderSheet();
}

/** @param {Overview} o */
function renderPanels(o) {
  const m = app.model;
  if (!m) {
    for (const name of [...app.seen.keys()]) if (name.startsWith("n-") || name.startsWith("e-")) app.seen.delete(name);
    app.shown = "";
    const hasProject = o.projects.length > 0;
    /** @param {boolean} [offer] */
    const nothing = (offer = false) => nothingYet({ hasProject, loading: !!app.selection?.assignmentId, newProject: offer ? openNewProject : undefined });
    for (const id of ["thread-architect", "thread-implementer", "thread-reviewer", "panel-architect", "panel-implementer", "panel-reviewer"]) byId(id).replaceChildren(nothing());
    // A project with no assignment yet may already have a workspace.
    const projectId = app.selection?.projectId ?? "";
    const view = localView(projectId);
    const expert = app.prefs?.mode === "expert";
    renderRegion("x-centre", [projectId, app.selection?.assignmentId, view.model, hasProject], "centre", () => [nothing(true), ...(view.model ? [localCard(view)] : [])]);
    renderRegion("x-control", [projectId, app.selection?.assignmentId, view.model, expert, hasProject], "panel-control", () => [nothing(true), ...(expert && view.model ? [localBlock(view)] : [])]);
    byId("decision").replaceChildren();
    for (const name of PANELS) setStatus(`status-${name}`, "", "idle");
    for (const role of ROLES) chat.blank(role);
    return;
  }
  // Another assignment: draw everything afresh, with each conversation at its end.
  const shown = `${m.panels.control.assignment.projectId}/${m.panels.control.assignment.id}`;
  if (app.shown !== shown) { app.shown = shown; for (const name of [...app.seen.keys()]) if (name.startsWith("n-") || name.startsWith("e-")) app.seen.delete(name); }
  const notes = chat.notes(shown);
  const started = m.panels.control.assignment.state !== "ASSIGNED";
  for (const role of ROLES) {
    const status = panelStatus(role, m);
    const items = conversationFor(role, m, notes);
    const empty = started ? `Nothing for the ${role} yet.` : "Press Start to give the requirements to the architect.";
    chat.render(role, { key: `${shown}/${role}`, items, status, empty });
    setStatus(`status-${role}`, status.label, status.tone);
  }
  app.seen.delete("x-centre");
  app.seen.delete("x-control");
  const d = controlData(m, o);
  const view = localView(m.panels.control.assignment.projectId);
  renderRegion("n-decision", [d, app.busy.has(shown), ui.local], "decision", () => renderControl(d, ui).decision);
  renderRegion("n-centre", [d, view.model], "centre", () => {
    const body = renderControl(d, ui).body;
    body.splice(1, 0, localCard(view)); // under the summary of the work
    return body;
  });
  setStatus("status-control", d.approval ? "Needs you" : "", d.approval ? "waiting" : "idle");
  // EXPERT's additions are drawn only in EXPERT, so that hidden panels fetch no screenshots.
  const expert = app.prefs?.mode === "expert";
  for (const name of PANELS) {
    const local = !expert ? null : name === "control" ? view.model : view.model?.project?.roles[name] ?? null;
    renderRegion(`e-${name}`, [expertData(name, m), ui.local, local], `panel-${name}`, () => {
      const nodes = renderExpert(name, m, ui);
      if (expert) nodes.splice(name === "control" ? 2 : 1, 0, name === "control" ? localBlock(view) : roleBlock(view, name, m.panels[name].agent?.config));
      return nodes;
    });
  }
  focusReview();
}

/** @param {string} id @param {string} label @param {string} tone */
function setStatus(id, label, tone) {
  const node = byId(id);
  node.textContent = label;
  node.className = `status tone-${tone}`;
}

/** @param {Overview} o */
function renderBanners(o) {
  const gate = byId("gate-banner");
  gate.hidden = o.gate.ok;
  gate.textContent = o.gate.ok ? "" : `Controls are disabled: ${o.gate.reasons.join("; ")}`;
  const halt = byId("halt-banner");
  const p = app.view === "workspace" ? project() : undefined;
  halt.hidden = o.halted === null && !p?.halt;
  halt.textContent = o.halted ? `All projects are halted (${o.halted.reason}). Clear the halt to continue.`
    : p?.halt ? `${p.name} is halted (${p.halt.reason}). Other projects are not affected.` : "";
  renderPrompts(o);
}

/**
 * The provider's own permission prompts that wait for the owner (Standard Mode, a mode that asks). Shown on every page, since
 * a run waits for them. Redrawn only when what waits changes, so that a button is not replaced under the pointer.
 * @param {Overview} o
 */
function renderPrompts(o) {
  const waiting = o.providerPrompts ?? [];
  const banner = byId("prompt-banner");
  banner.hidden = waiting.length === 0;
  for (const p of waiting) { const line = document.getElementById(`ask-line-${p.id}`); if (line) line.textContent = promptLine(p, o.projects.find((x) => x.id === p.projectId)?.name ?? p.projectId, Date.parse(p.expiresAt) - Date.now()); }
  renderRegion("prompts", waiting.map((p) => p.id), "prompt-banner", () => waiting.map((p) => {
    const answer = (/** @type {"allow" | "deny"} */ verdict) => () => {
      void act("/api/provider-prompt-answer", { id: p.id, answer: verdict }, verdict === "allow" ? `Allowed ${p.tool} once.` : `Refused ${p.tool}.`).then(() => refresh());
    };
    return el("div", { class: "ask" },
      el("span", { id: `ask-line-${p.id}`, text: promptLine(p, o.projects.find((x) => x.id === p.projectId)?.name ?? p.projectId, Date.parse(p.expiresAt) - Date.now()) }),
      el("pre", { text: p.detail }),
      el("div", { class: "ask-actions" },
        el("button", { type: "button", text: `Refuse ${p.tool}`, onclick: answer("deny") }),
        el("button", { type: "button", class: "primary", text: `Allow ${p.tool} this once`, onclick: answer("allow") }),
        el("button", { type: "button", class: "quiet-button", text: "Stop asking for this assignment", onclick: () => { void act("/api/assignment-unattended", { projectId: p.projectId, assignmentId: p.assignmentId, on: true }, "You will not be asked; anything not approved beforehand is refused.").then(() => refresh()); } })));
  }));
}

/** @param {Overview} o */
function renderSidebar(o) {
  const opts = { selected: app.selection?.projectId ?? null, query: app.query, showArchived: app.showArchived, onSelect: chooseProject };
  const data = [o.projects.map((p) => [p.id, p.name, p.status, p.running, p.pending, p.archived, p.note]), opts.selected, opts.query, opts.showArchived];
  renderRegion("s-projects", data, "projects", () => renderProjects(o.projects, opts));
  const count = byId("inbox-count");
  count.hidden = o.pending.length === 0;
  count.textContent = String(o.pending.length);
}

/** A workflow button is shown only when it applies. @param {string} id @param {boolean} shown @param {boolean} [disabled] */
function offer(id, shown, disabled = false) {
  const b = button(id);
  b.hidden = !shown;
  b.disabled = !app.overview?.gate.ok || disabled;
}

/** @param {Overview} o */
function renderProjectBar(o) {
  const activity = app.view === "activity";
  const p = activity ? undefined : project();
  byId("project-name").textContent = activity ? "All projects" : p?.name ?? "No project";
  byId("project-name").title = p?.name ?? "";
  const pill = byId("project-status");
  pill.textContent = p ? (p.archived ? "Archived" : statusLabel(p.status)) : "";
  pill.className = p ? `status-pill status-${p.status}` : "status-pill";
  pill.title = p?.note ?? "";
  const actions = projectActions(p, o.halted !== null);
  offer("btn-project-continue", actions.continue.shown, actions.continue.disabled);
  offer("btn-project-pause", actions.pause.shown, actions.pause.disabled);
  offer("btn-project-resume", actions.resume.shown, actions.resume.disabled);
  offer("btn-project-halt", actions.halt.shown, actions.halt.disabled);
  offer("btn-project-clear", actions.clear.shown, actions.clear.disabled);
  button("btn-project-settings").hidden = !actions.settings.shown;
  button("btn-project-export").hidden = !p;
  button("btn-menu-project").hidden = !p;

  const waiting = button("btn-pending");
  waiting.hidden = o.pending.length === 0;
  waiting.textContent = `${o.pending.length} waiting`;
  waiting.title = `${o.pending.length} decision(s) are waiting for you, across all projects`;
  button("btn-halt").disabled = !o.gate.ok || o.halted !== null;
  const needs = byId("tab-waiting");
  const here = app.model?.panels.control.approval;
  needs.hidden = !here;
  needs.textContent = here ? "!" : "";
  needs.title = here ? "A decision is waiting" : "";
}

/** @param {Overview} o */
function renderAssignmentBar(o) {
  const p = project();
  const m = app.model;
  const c = m?.panels.control.controls;
  const assignments = p?.assignments ?? [];
  const sel = app.selection?.assignmentId ?? "";
  const options = assignments.map((a) => ({ value: a.id, label: a.title, note: a.pendingDecision ? "needs you" : a.running ? "working" : humanize(a.state).toLowerCase() }));
  renderRegion("s-assignment", [options, sel, p?.id], "assignment-picker", () => [picker({ label: "Assignment", options, value: sel, disabled: options.length === 0, placeholder: "No assignments", onPick: (v) => { if (p) choose(p.id, v); } })]);
  button("btn-new").disabled = !o.gate.ok || !p || p.archived;
  button("btn-menu-assignment").disabled = !p;

  const busy = app.busy.has(key());
  // One next step is offered; a model still loading for another assignment offers none.
  const here = m?.panels.control.assignment.id === sel && m.panels.control.assignment.projectId === p?.id;
  const primary = assignmentPrimary({
    hasProject: !!p, hasAssignment: assignments.length > 0, archived: !!p?.archived,
    pendingDecision: assignments.find((a) => a.id === sel)?.pendingDecision ?? null, controls: here && c ? c : null,
  });
  offer("btn-start", primary === "start", busy);
  offer("btn-run", primary === "run", busy);
  offer("btn-recover", primary === "recover");
  offer("btn-resume", primary === "resume");
  button("btn-review").hidden = primary !== "review";
  offer("btn-first", primary === "new");
  offer("btn-pause", !!c?.pause);
  offer("btn-abandon", !!c?.abandon);
  // Operational use with providers: team presets belong to the demonstration's catalogue, and are not offered beside the real connections.
  button("nav-presets").hidden = managesProviders();
  button("nav-providers").title = managesProviders() ? "Providers: what is on this computer, your connections, models, consent, and which connection each role uses" : "Providers";
  offer("btn-clear-halt", o.halted !== null || (m?.panels.control.assignment.state === "HALTED" && !p?.halt));
  button("btn-step").disabled = !o.gate.ok || busy || !c?.step;

  const h = m ? headline(m) : null;
  const names = { architect: "Architect", implementer: "Implementer", reviewer: "Reviewer", owner: "You" };
  const doing = h?.tone === "working" ? "working" : h?.tone === "waiting" ? "needed" : "next";
  for (const node of /** @type {const} */ (["architect", "implementer", "reviewer", "owner"])) {
    const item = byId(`relay-${node}`);
    const here = h?.holder === node;
    item.className = here ? `active ${h.tone === "working" ? "busy" : ""}`.trim() : "";
    item.title = here ? `${names[node]}: ${doing}. ${h.detail}` : `${names[node]}: not holding the work`;
    item.setAttribute("aria-current", here ? "step" : "false");
  }
  byId("relay").className = h ? `tone-${h.tone}` : "";
  const held = assignments.find((a) => a.id === sel)?.waiting;
  const word = byId("activity");
  word.textContent = o.halted || p?.halt ? "Halted" : p?.paused ? "Paused" : held ? `${h?.title.startsWith("Blocked") ? "Blocked" : "Held back"}: ${held}` : !h ? "" : h.holder === null ? h.title
    : h.tone === "working" ? "Working" : h.tone === "waiting" ? "Waiting for you" : "Ready to continue";
  word.className = o.halted || p?.halt ? "tone-stopped" : held ? "tone-waiting" : h ? `tone-${h.tone}` : "";
  word.title = word.textContent;

  const a = m?.panels.control.assignment;
  const chip = byId("state-chip");
  chip.textContent = a ? humanize(a.state) : "";
  chip.className = a ? `chip ${stateClass(a.state)}` : "chip";
  byId("stage-strip").replaceChildren(...(a ? stageStrip(a).map((s) => el("span", { class: `stg ${s.status}`, text: humanize(s.name) })) : []));
}

// ---- role configuration ------------------------------------------------------------------------------------------------

function renderConfigChips() {
  const p = project();
  for (const role of ROLES) {
    const chip = button(`config-${role}`);
    const c = p?.team[role];
    chip.hidden = !c;
    if (!c) continue;
    renderRegion(`s-chip-${role}`, c, `config-${role}`, () => [
      el("span", { class: "chip-model", text: c.modelName }),
      el("span", { class: "chip-detail", text: [c.providerName, c.connectionName, c.effortLabel ? `${c.effortLabel.toLowerCase()} effort` : "", c.cost ? "chargeable" : ""].filter(Boolean).join(", ") }),
    ]);
    chip.className = `config${c.problem ? " is-broken" : ""}`;
    const words = c.unconfigured ? `${ROLE_NAME[role]}: not configured. ${managesProviders() ? "Opens its settings." : "Open Providers and choose a connection for it."}`
      : `${ROLE_NAME[role]} configuration: ${c.modelName}, ${c.providerName}, ${c.connectionName}${c.effortLabel ? `, ${c.effortLabel.toLowerCase()} effort` : ""}${c.problem ? `. Unavailable: ${c.problem}` : ""}${managesProviders() ? ". Opens its settings." : ""}`;
    chip.title = words;
    chip.setAttribute("aria-label", words);
  }
}

/**
 * Opens what a refused step names, and nothing else.
 * @param {"role" | "consent" | "connection" | "project" | "limits"} open @param {Role} role
 */
function resolveHeld(open, role) {
  if (open === "role" || (open === "consent" && managesProviders())) toggleConfig(role);
  else if (open === "consent" || open === "connection") showSheet(managesProviders() ? "providers" : "provider-runs");
  else if (open === "project") openProjectSettings();
  else showLimits();
}

const showLimits = () => showSheet("limits", { ...app.overview?.limits, maxRunsTotal: app.overview?.limits.maxRunsTotal ?? "", projectId: app.selection?.projectId ?? "" });

/** @param {Role} role */
function toggleConfig(role) {
  // Operational use: the chip opens the settings of that role alone. Providers is not needed for it.
  if (managesProviders()) { closeConfig(); const at = project(); if (at) showSheet("role-config", { project: at.id, role }); return; }
  const p = project();
  const was = app.pop?.role;
  closeConfig();
  if (!p || was === role) return;
  const c = p.team[role];
  app.pop = { role, draft: { providerId: c.providerId, connectionId: c.connectionId, modelId: c.modelId, effort: c.effort } };
  drawConfig();
  popWindows[role]?.apply();
  byId(`pop-${role}-body`).querySelector("button")?.focus();
}

function closeConfig() {
  // The keyboard goes back to the chip that opened the box, when it was in the box.
  const held = ROLES.find((role) => byId(`pop-${role}`).contains(document.activeElement));
  app.pop = null;
  for (const role of ROLES) {
    byId(`pop-${role}-body`).replaceChildren();
    byId(`pop-${role}`).hidden = true;
    button(`config-${role}`).setAttribute("aria-expanded", "false");
  }
  if (held) button(`config-${held}`).focus();
}

function drawConfig() {
  const pop = app.pop;
  const p = project();
  if (!pop || !p || !app.config) return;
  const box = byId(`pop-${pop.role}-body`);
  byId(`pop-${pop.role}`).hidden = false;
  button(`config-${pop.role}`).setAttribute("aria-expanded", "true");
  const connection = connectionNotice(p.team[pop.role]);
  const config = app.config; // held for the drawing below
  redrawKeepingFocus(box, () => document.activeElement, () => box.replaceChildren(
    ...(connection ? [connection] : []),
    el("div", { class: "choice-grid" }, ...choiceEditor(config, pop.draft, ROLE_NAME[pop.role], (next) => { pop.draft = next; drawConfig(); })),
    el("p", { class: "quiet", text: "Used by later runs. A run that has started keeps what it started with." }),
    ...(p.team[pop.role].cost ? [el("p", { class: "warn", text: p.team[pop.role].cost ?? "" })] : []),
    el("div", { class: "actions dialog-footer" },
      el("button", { type: "button", class: "primary", text: "Use for this project", disabled: choiceProblem(config, pop.draft) !== null, onclick: () => {
        const role = pop.role;
        closeConfig();
        void act("/api/team", { projectId: p.id, role, config: { ...pop.draft } }, `${ROLE_NAME[role]} updated for later runs.`);
      } }),
      el("button", { type: "button", text: "Cancel", onclick: closeConfig })),
    el("div", { id: "pop-access" })));
  app.seen.delete("s-pop-access");
  renderPopAccess();
}

/** The line about execution in an open configuration box, kept current. */
function renderPopAccess() {
  const pop = app.pop;
  if (!pop || !document.getElementById("pop-access")) return;
  const view = localView(app.selection?.projectId ?? "");
  const config = project()?.team[pop.role];
  renderRegion("s-pop-access", [pop.role, view.model?.enabled, view.model?.project?.roles[pop.role], config], "pop-access", () => [popRow(view, pop.role, config)]);
}

// ---- dialogs ---------------------------------------------------------------------------------------------------------------

/** @type {{ apply: () => void } | null} */
let sheetWindow = null;
/** @type {Partial<Record<Role, { apply: () => void }>>} */
const popWindows = {};
/** Every dialog of the page takes the same window behaviour. Once, when the page is wired. */
function wireWindows() {
  sheetWindow = manageWindow(dialog(), { header: byId("sheet-header"), maxButton: byId("sheet-max"), type: () => dialog().getAttribute("data-sheet") ?? "sheet", ...windowLayouts });
  for (const role of ROLES) {
    popWindows[role] = manageWindow(byId(`pop-${role}`), { header: byId(`pop-${role}-header`), maxButton: byId(`pop-${role}-max`), type: () => "role-popover", ...windowLayouts });
    byId(`pop-${role}-close`).addEventListener("click", closeConfig);
  }
}
function resetWindows() {
  for (const type of Object.keys(unkept)) delete unkept[type];
  void save({ windows: {} }).then(() => sheetWindow?.apply());
  sheetWindow?.apply();
}

/** @param {string} name @param {Record<string, unknown>} [draft] */
function showSheet(name, draft = {}) {
  closePickers();
  closeConfig();
  const sheet = { name, draft };
  app.sheet = sheet;
  app.refusal = "";
  app.seen.delete("sheet");
  dialog().setAttribute("data-sheet", name);
  if (!dialog().open) dialog().showModal();
  sheetWindow?.apply();
  renderSheet();
  byId("sheet-body").scrollTop = 0;
  if (name === "limits") { app.resources = undefined; redrawSheet(); void readResources(sheet); }
  if (["access", "project", "new-project", "compare"].includes(name)) {
    void loadExecution(executionKey(sheet)).then(() => { if (app.sheet === sheet) redrawSheet(); });
  }
}

/**
 * Both levels of the resource limits for the Limits dialog. A 404 means local execution is off, and the section is left out.
 * @param {{ name: string, draft: Record<string, unknown> }} sheet
 */
async function readResources(sheet) {
  const projectId = String(sheet.draft.projectId ?? "");
  const unreadable = { error: "The resource limits could not be read." };
  /** @type {import("./execution-view.js").ResourceLimits | null} */
  let found = unreadable;
  try {
    const [g, p] = await Promise.all([api("/api/execution-limits"), projectId ? api(`/api/execution-limits?project=${encodeURIComponent(projectId)}`) : null]);
    const global = /** @type {import("./execution-view.js").LimitReport | undefined} */ (resultOf(g.json));
    const project = /** @type {import("./execution-view.js").LimitReport | null} */ (p ? resultOf(p.json) ?? null : null);
    const name = app.overview?.projects.find((x) => x.id === projectId)?.name ?? projectId;
    if (g.status === 404) found = null;
    else if (global && (!p || project)) found = { projectId: projectId || null, name, global, project };
  } catch { /* said in the dialog */ }
  if (app.sheet !== sheet) return;
  app.resources = found;
  redrawSheet();
}

/** Which project's execution a dialog is about; none for a new project. @param {{ name: string, draft: Record<string, unknown> }} sheet */
const executionKey = (sheet) => (sheet.name === "new-project" ? "" : String(sheet.draft.projectId ?? ""));

/** The provider screen that draws this dialog, if one does. It reads its own data, so the page's regular update does not redraw it. */
const providerSheet = (/** @type {{ name: string }} */ sheet) =>
  (sheet.name === "provider-runs" ? (managesProviders() ? providerHistory : providerRuns) : sheet.name === "providers" && managesProviders() ? providerSetup : sheet.name === "role-config" && managesProviders() ? providerRole : sheet.name === "setup-wizard" && managesProviders() ? setupWizard : null);
/**
 * The regular update of an open provider dialog: it looks again, and redraws only when something it shows has changed. It waits while the
 * owner is typing in the dialog, so that nothing is replaced under the keyboard; the next update after that catches up.
 */
function pollProviderSheet(/** @type {{ name: string, draft: Record<string, unknown> }} */ sheet) {
  const at = document.activeElement;
  if (at && byId("sheet-body").contains(at) && (at.tagName === "INPUT" || at.tagName === "TEXTAREA")) return;
  void providerSheet(sheet)?.poll({ draft: sheet.draft, projectId: app.selection?.projectId ?? null, redraw: () => { if (app.sheet === sheet) redrawSheet(); } });
}

function redrawSheet() {
  app.seen.delete("sheet");
  renderSheet();
}

/** The provider screen asks this server itself for what it shows (NEXUS-07). */
const askProviders = async (/** @type {string} */ path) => resultOf((await api(path)).json) ?? null;
const providerRuns = providerRunsSheet(askProviders);
// Operational use: the same reading drawn as two screens. Providers sets things up; Provider runs shows what happened.
const providerSetup = providerRunsSheet(askProviders, "providers");
const providerHistory = providerRunsSheet(askProviders, "runs");
const providerRole = providerRunsSheet(askProviders, "role");
const setupWizard = Object.assign(wizardSheet(askProviders, providerRunsSheet(askProviders, "consent")), { poll: async () => false });
/** Whether Providers is the real provider management: the owner signed in and provider connections are on. */
const managesProviders = () => app.overview?.providerSetup?.operational === true;

function renderSheet() {
  const sheet = app.sheet;
  const o = app.overview;
  const config = app.config;
  if (!sheet || !o || !config) return;
  const build = providerSheet(sheet) ?? SHEETS[sheet.name];
  if (!build) return;
  const ages = new Map(o.pending.map((x) => [x.requestId, Date.now() - Date.parse(x.createdAt)]));
  const draw = () => build({
    overview: o, config, projectId: app.selection?.projectId ?? null, ages, draft: sheet.draft,
    post: (path, body, done) => act(path, body, done),
    show: showSheet,
    redraw: redrawSheet,
    execution: app.local.get(executionKey(sheet)) ?? null,
    refusal: app.refusal,
    picture,
    evidenceText,
    download: (projectId, id, name) => { void downloadEvidence(projectId, id, name); },
    assignmentOf,
    providerRecord: askProviders,
    resetWindows,
    setup: app.setup,
    preferences: app.prefs,
    operational,
    account: operational && sheet.name === "settings" ? authUi.accountControls() : null,
    resources: app.resources,
    exportEvidence,
    saveResources: (projectId, limits) => {
      void act("/api/execution-limits", projectId ? { projectId, limits } : { limits }, "Resource limits saved.")
        .then((saved) => (saved && app.sheet === sheet ? readResources(sheet) : undefined));
    },
    save: (patch) => { void save(patch); redrawSheet(); },
    checkSetup: () => { void loadSetup().then(() => { if (app.sheet === sheet) redrawSheet(); }); },
    close: () => dialog().close(),
    openDecision: (projectId, assignmentId) => {
      dialog().close();
      choose(projectId, assignmentId);
      review();
    },
    selectProject: (projectId) => { dialog().close(); chooseProject(projectId); },
    selectAssignment: (projectId, assignmentId) => { dialog().close(); choose(projectId, assignmentId); },
  });
  const content = draw();
  byId("sheet-title").textContent = content.title;
  if (LIVE_SHEETS.includes(sheet.name) && !providerSheet(sheet)) {
    const ageMinutes = [...ages.values()].map((ms) => Math.floor(ms / 60_000));
    // The access dialog is redrawn only when what it shows changes, so that a list the owner has open stays open.
    const data = sheet.name === "access"
      ? [sheet.name, sheet.draft, app.local.get(executionKey(sheet))?.project?.roles, app.local.get(executionKey(sheet))?.project?.running, app.refusal, o.projects.find((p) => p.id === sheet.draft.projectId)?.team, config]
      : [sheet.name, sheet.draft, o.projects, o.pending, o.usage, o.limits, o.halted, config, app.selection?.projectId, ageMinutes];
    renderRegion("sheet", data, "sheet-body", () => content.body);
  // Redrawn where it stands: the dialog stays scrolled where the owner left it (showSheet puts a newly opened one at its top).
  } else redrawKeepingPlace(byId("sheet-body"), () => document.activeElement, () => byId("sheet-body").replaceChildren(...content.body));
}

function openNewAssignment() {
  const t = app.selection;
  if (t) showSheet("new-assignment", { projectId: t.projectId, title: "", requirements: "" });
}

/** The assignment on screen as the record holds it, read when the dialog is opened. */
async function openAssignment() {
  const t = app.selection;
  if (!t || t.assignmentId === "") return;
  const r = await api(`/api/assignment-requirements?project=${encodeURIComponent(t.projectId)}&id=${encodeURIComponent(t.assignmentId)}`);
  const record = /** @type {import("../../src/ui/model.js").AssignmentRequirements | undefined} */ (resultOf(r.json));
  if (!record) { toast(friendlyError(r.json), "bad"); return; }
  showSheet("assignment", { projectId: t.projectId, assignmentId: t.assignmentId, title: record.title, requirements: record.requirements, record });
}

function openNewProject() {
  showSheet("new-project", { name: "", requirements: "", presetId: "" });
}

/** A project's settings, starting from its current values. */
function openProjectSettings() {
  const p = project();
  if (p) showSheet("project", { projectId: p.id, name: p.name, agentSlots: p.settings.agentSlots, maxRuns: p.settings.maxRuns ?? "", budgetUnits: p.settings.budgetUnits, budgetUsd: String(p.settings.budgetUsd ?? "") });
}

// ---- layout and mode ----------------------------------------------------------------------------------------------------

const narrow = () => matchMedia("(max-width: 900px)").matches;

function applyPreferences() {
  const p = app.prefs;
  if (!p) return;
  const zone = effectiveTimeZone();
  setTimeZone(p.timeZone);
  // Another zone writes the same record differently: everything showing a time is drawn again.
  if (effectiveTimeZone() !== zone) { app.seen.clear(); chat.redraw(); }
  const grid = byId("grid");
  grid.setAttribute("data-mode", p.mode);
  grid.setAttribute("data-col", String(p.col));
  grid.setAttribute("data-row", String(p.row));
  grid.setAttribute("data-max", p.max ?? "");
  byId("sidebar").setAttribute("data-open", p.sidebar);
  const toggle = button("btn-sidebar");
  const shown = narrow() ? byId("sidebar").getAttribute("data-peek") === "true" : p.sidebar === "open";
  toggle.setAttribute("aria-expanded", String(shown));
  toggle.title = shown ? "Hide the project list" : "Show the project list";
  toggle.setAttribute("aria-label", toggle.title);
  byId("expert-bar").hidden = p.mode !== "expert";
  button("mode-normal").setAttribute("aria-pressed", String(p.mode === "normal"));
  button("mode-expert").setAttribute("aria-pressed", String(p.mode === "expert"));
  byId("split-col").setAttribute("aria-valuenow", String(p.col));
  byId("split-row").setAttribute("aria-valuenow", String(p.row));
  for (const name of PANELS) {
    const b = button(`max-${name}`);
    const big = p.max === name;
    b.setAttribute("aria-pressed", String(big));
    b.title = big ? "Restore all panels" : "Maximize this panel";
    b.setAttribute("aria-label", `${big ? "Restore" : "Maximize"} the ${name === "control" ? "Engineering Control" : name} panel`);
  }
}

/** Makes a panel visible, leaving a maximized other panel. @param {PanelName} name */
function show(name) {
  byId("grid").setAttribute("data-tab", name);
  for (const p of PANELS) button(`tab-${p}`).setAttribute("aria-pressed", String(p === name));
  if (app.prefs?.max && app.prefs.max !== name) void save({ max: null });
  chat.looked();
}

/** Takes the reader to the decision in Engineering Control. It answers nothing. */
function review() {
  showView("workspace");
  show("control");
  app.toReview = key();
  focusReview();
}

/** Puts the keyboard on the decision's heading, once it is drawn. Never on a button: a repeated Enter must not answer. */
function focusReview() {
  if (app.toReview === "") return;
  if (app.toReview !== key()) { app.toReview = ""; return; }
  // Expert mode draws the decision in its own block of the panel; the other one is hidden there and could not be shown.
  const card = !app.model ? null : decisionCard(byId, app.prefs?.mode === "expert");
  const title = card?.querySelector("h3, strong");
  if (!card || !title) return;
  app.toReview = "";
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 3000);
  bringToDecision(card, /** @type {HTMLElement} */ (title));
}

/** On a narrow screen the project list opens over the page. @param {boolean} open */
function peek(open) {
  byId("sidebar").setAttribute("data-peek", String(open));
  button("btn-nav").setAttribute("aria-expanded", String(open));
  applyPreferences();
}

// ---- activity across projects --------------------------------------------------------------------------------------------

/** The overview covers the conversations, which stay as they were underneath. @param {"workspace" | "activity"} view */
function showView(view) {
  if (app.view === view) return;
  app.view = view;
  closeConfig();
  closePickers();
  byId("workspace").setAttribute("data-view", view);
  byId("activity-view").hidden = view !== "activity";
  byId("conversations").inert = view === "activity";
  button("nav-activity").setAttribute("aria-current", view === "activity" ? "page" : "false");
  app.seen.delete("v-rows");
  render();
  if (view === "activity") button("btn-back").focus();
  else chat.looked();
}

/** @param {Partial<typeof app.filter>} patch */
function filterActivity(patch) {
  app.filter = { ...app.filter, ...patch };
  render();
}

const STATUS_FILTERS = ["all", "running", "waiting", "reviewing", "paused", "halted", "completed", "idle", "archived"];
const SORTS = [["attention", "Needs attention first"], ["activity", "Latest activity first"], ["name", "Name"], ["runs", "Most runs first"]];

/** @param {Overview} o */
function renderActivity(o) {
  if (app.view !== "activity") return;
  /** @type {import("./activity-view.js").ActivityUi} */
  const actions = {
    open: chooseProject,
    openDecision: (projectId, assignmentId) => { choose(projectId, assignmentId); review(); },
    control: (path, projectId, done) => { void act(path, { projectId }, done); },
    filter: (status) => filterActivity({ status }),
    gateOk: o.gate.ok,
  };
  const summary = activitySummary(o);
  renderRegion("v-summary", summary, "activity-summary", () => renderSummary(summary, actions));
  renderRegion("v-status", app.filter.status, "activity-status", () => [picker({ label: "Status filter", value: app.filter.status, options: STATUS_FILTERS.map((v) => ({ value: v, label: v === "all" ? "Any status" : v === "archived" ? "Archived" : statusLabel(v) })), onPick: (v) => filterActivity({ status: v }) })]);
  renderRegion("v-sort", app.filter.sort, "activity-sort", () => [picker({ label: "Sort order", value: app.filter.sort, options: SORTS.map(([value, label]) => ({ value: value ?? "", label: label ?? "" })), onPick: (v) => filterActivity({ sort: v }) })]);
  const rows = selectRows(activityRows(o), app.filter);
  renderRegion("v-rows", [rows, o.gate.ok], "activity-rows", () => renderRows(rows, actions));
  button("btn-pause-all").disabled = !o.gate.ok || o.halted !== null;
  button("btn-resume-all").disabled = !o.gate.ok || o.halted !== null;
}

/** @param {"split-col" | "split-row"} id @param {"col" | "row"} axis */
function wireSplitter(id, axis) {
  const bar = byId(id);
  const grid = byId("grid");
  let dragging = false;
  bar.addEventListener("pointerdown", (e) => { dragging = true; bar.setPointerCapture(e.pointerId); e.preventDefault(); });
  bar.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const box = grid.getBoundingClientRect();
    grid.setAttribute(`data-${axis}`, String(axis === "col" ? splitAt(e.clientX, box.left, box.width) : splitAt(e.clientY, box.top, box.height)));
  });
  const drop = () => {
    if (!dragging) return;
    dragging = false;
    void save({ [axis]: Number(grid.getAttribute(`data-${axis}`)) });
  };
  bar.addEventListener("pointerup", drop);
  bar.addEventListener("pointercancel", drop);
  bar.addEventListener("dblclick", () => { void save({ [axis]: 50 }); });
  bar.addEventListener("keydown", (e) => {
    const next = splitByKey(app.prefs?.[axis] ?? 50, e.key, axis);
    if (next === null) return;
    e.preventDefault();
    void save({ [axis]: next });
  });
}

/** Where the two dividers cross, one drag moves both. */
function wireCrossing() {
  const handle = byId("split-cross");
  const grid = byId("grid");
  let dragging = false;
  handle.addEventListener("pointerdown", (e) => { dragging = true; handle.setPointerCapture(e.pointerId); e.preventDefault(); });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const box = grid.getBoundingClientRect();
    grid.setAttribute("data-col", String(splitAt(e.clientX, box.left, box.width)));
    grid.setAttribute("data-row", String(splitAt(e.clientY, box.top, box.height)));
  });
  const drop = () => {
    if (!dragging) return;
    dragging = false;
    void save({ col: Number(grid.getAttribute("data-col")), row: Number(grid.getAttribute("data-row")) });
  };
  handle.addEventListener("pointerup", drop);
  handle.addEventListener("pointercancel", drop);
  handle.addEventListener("dblclick", () => { void save({ col: 50, row: 50 }); });
}

// ---- wiring ---------------------------------------------------------------------------------------------------------------

/** A control on the assignment in view. @param {string} path @param {string} [done] @param {Record<string, unknown>} [extra] */
function onAssignment(path, done, extra = {}) {
  return () => {
    const t = app.selection;
    if (!t || t.assignmentId === "") return;
    void act(path, { ...t, ...extra }, done).then((result) => { if (typeof result?.waiting === "string") toast(`Not started: ${result.waiting}`, "bad"); });
  };
}
/** A control on the project in view. @param {string} path @param {string} [done] */
function onProject(path, done) {
  return () => { const t = app.selection; if (t) void act(path, { projectId: t.projectId }, done); };
}

/** What could not be started is said: the rest of the project goes on without it. */
async function continueProject() {
  const t = app.selection;
  if (!t) return;
  const result = await act("/api/project-continue", { projectId: t.projectId });
  const left = /** @type {Array<{ assignmentId: string, reason: string }>} */ (result?.notStarted ?? []);
  if (left.length > 0) toast(`Not started: ${left.map((n) => `${n.assignmentId}: ${n.reason}`).join(" ")}`, "bad");
}

async function start() {
  const t = app.selection;
  if (!t || t.assignmentId === "") return;
  if (!(await act("/api/start", { ...t }))) return;
  const run = await act("/api/run", { ...t, detach: true });
  if (typeof run?.waiting === "string") toast(`Not started: ${run.waiting}`, "bad");
}

/** The halt of an installation with an owner: it goes through even where the session has ended unnoticed. */
async function stopAll() {
  const r = await authUi.halt();
  toast(r.halted ? "All projects are halted." : r.message, r.halted ? "ok" : "bad");
  await refresh();
}

function wireControls() {
  button("btn-start").addEventListener("click", () => { void start(); });
  button("btn-run").addEventListener("click", onAssignment("/api/run", undefined, { detach: true }));
  button("btn-step").addEventListener("click", onAssignment("/api/step", undefined, { detach: true }));
  button("btn-pause").addEventListener("click", onAssignment("/api/pause", "Assignment paused."));
  button("btn-abandon").addEventListener("click", onAssignment("/api/decision", "Assignment ended unfinished. Its files and records are kept.", { verdict: "reject" }));
  button("btn-resume").addEventListener("click", onAssignment("/api/resume", "Assignment resumed."));
  button("btn-recover").addEventListener("click", () => { void act("/api/recover", {}, "Recovery done."); });
  button("btn-halt").addEventListener("click", () => { void (operational ? stopAll() : act("/api/halt", { reason: "emergency halt from the workspace" }, "All projects are halted.")); });
  button("btn-clear-halt").addEventListener("click", () => { void act("/api/clear-halt", {}, "Halt cleared."); });
  button("btn-project-continue").addEventListener("click", () => { void continueProject(); });
  button("btn-project-pause").addEventListener("click", onProject("/api/project-pause", "Project paused."));
  button("btn-project-resume").addEventListener("click", onProject("/api/project-resume", "Project resumed."));
  button("btn-project-halt").addEventListener("click", onProject("/api/project-halt", "Project halted. Others continue."));
  button("btn-project-clear").addEventListener("click", onProject("/api/project-clear-halt", "Project halt cleared."));
  button("btn-project-settings").addEventListener("click", openProjectSettings);
  button("btn-project-export").addEventListener("click", openExport);
  button("btn-new").addEventListener("click", openNewAssignment);
  button("btn-view-assignment").addEventListener("click", () => { void openAssignment(); });
  button("btn-pending").addEventListener("click", () => showSheet("inbox"));
}

function wireSidebar() {
  button("btn-sidebar").addEventListener("click", () => {
    if (narrow()) peek(byId("sidebar").getAttribute("data-peek") !== "true");
    else void save({ sidebar: app.prefs?.sidebar === "closed" ? "open" : "closed" });
  });
  button("btn-nav").addEventListener("click", () => peek(byId("sidebar").getAttribute("data-peek") !== "true"));
  // Choosing anything in the list closes it again where it covers the page.
  byId("sidebar").addEventListener("click", (e) => { if (e.target instanceof Element && e.target.closest(".side-nav button, #btn-new-project")) peek(false); });
  const search = /** @type {HTMLInputElement} */ (byId("project-search"));
  search.addEventListener("input", () => { app.query = search.value; render(); });
  button("btn-archived").addEventListener("click", () => {
    app.showArchived = !app.showArchived;
    button("btn-archived").setAttribute("aria-pressed", String(app.showArchived));
    button("btn-archived").textContent = app.showArchived ? "Hide archived" : "Show archived";
    render();
  });
  button("btn-new-project").addEventListener("click", openNewProject);
  button("nav-activity").addEventListener("click", () => showView("activity"));
  button("btn-back").addEventListener("click", () => { showView("workspace"); button("nav-activity").focus(); });
  const find = /** @type {HTMLInputElement} */ (byId("activity-search"));
  find.addEventListener("input", () => filterActivity({ query: find.value }));
  button("btn-pause-all").addEventListener("click", () => { void act("/api/pause-all", {}, "All projects paused."); });
  button("btn-resume-all").addEventListener("click", () => { void act("/api/resume-all", {}, "Eligible projects resumed."); });
  button("nav-inbox").addEventListener("click", () => showSheet("inbox"));
  button("nav-presets").addEventListener("click", () => showSheet("presets"));
  button("nav-providers").addEventListener("click", () => showSheet("providers"));
  button("nav-provider-runs").addEventListener("click", () => showSheet("provider-runs"));
  button("nav-limits").addEventListener("click", showLimits);
  button("nav-settings").addEventListener("click", () => {
    showSheet("settings");
    const sheet = app.sheet;
    void loadSetup().then(() => { if (app.sheet === sheet) redrawSheet(); });
  });
  button("sheet-close").addEventListener("click", () => dialog().close());
  wireWindows();
  dialog().addEventListener("close", () => {
    // Closing the guide, however it is done, is remembered: it does not open by itself again.
    if (app.sheet?.name === "setup" && app.prefs && app.prefs.setupDismissed !== true) void save({ setupDismissed: true });
    // The wizard closed by its cross or Escape is left for later: it is opened again from Settings, where it was.
    const onboarding = app.prefs?.onboarding;
    if (app.sheet?.name === "setup-wizard" && onboarding?.status === "open") void save({ onboarding: { ...onboarding, status: "later" } });
  });
  dialog().addEventListener("close", () => { app.sheet = null; closePickers(); byId("sheet-body").replaceChildren(); byId("sheet-toasts").replaceChildren(); });
}

function wireWorkspace() {
  button("mode-normal").addEventListener("click", () => { void save({ mode: "normal" }); });
  button("mode-expert").addEventListener("click", () => { void save({ mode: "expert" }); });
  for (const name of PANELS) {
    button(`max-${name}`).addEventListener("click", () => { void save({ max: app.prefs?.max === name ? null : name }); });
    button(`tab-${name}`).addEventListener("click", () => show(name));
  }
  for (const role of ROLES) {
    button(`config-${role}`).addEventListener("click", () => toggleConfig(role));
  }
  chat.wire();
  // A menu closes once one of its actions is chosen; the browser closes it on Escape or a press outside.
  for (const menu of document.querySelectorAll(".menu")) {
    menu.addEventListener("click", (e) => { if (e.target instanceof Element && e.target.closest("button")) /** @type {HTMLElement} */ (menu).hidePopover(); });
  }
  button("btn-review").addEventListener("click", review);
  button("btn-first").addEventListener("click", () => button("btn-new").click());
  // On a phone, pausing the project is a button of its own rather than an item in the menu.
  const phone = matchMedia("(max-width: 600px)");
  const place = () => {
    const pause = button("btn-project-pause");
    if (phone.matches) byId("projectbar").insertBefore(pause, button("btn-project-resume"));
    else byId("menu-project").insertBefore(pause, button("btn-project-halt"));
  };
  phone.addEventListener("change", place);
  place();
  // A project list opened over a narrow page is not left open when the page widens.
  matchMedia("(max-width: 900px)").addEventListener("change", () => peek(false));
  wireSplitter("split-col", "col");
  wireSplitter("split-row", "row");
  wireCrossing();
  // A press outside an open list or configuration box closes it. Redrawn options are no longer in the page, so ignore those.
  addEventListener("pointerdown", (e) => {
    const at = e.target;
    if (!(at instanceof Element) || !at.isConnected) return;
    if (!at.closest(".picker")) closePickers();
    if (app.pop && !at.closest(".config-pop, .config")) closeConfig();
  });
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || document.querySelector("dialog[open], .menu:popover-open")) return;
    closePickers();
    if (byId("sidebar").getAttribute("data-peek") === "true") { peek(false); button("btn-nav").focus(); }
    else if (app.view === "activity") showView("workspace");
    else if (app.pop) closeConfig();
    else if (app.prefs?.max) void save({ max: null });
  });
  addEventListener("hashchange", () => {
    // The printed address pasted into an open tab changes only the fragment: take the new key without a reload.
    if (location.hash.startsWith("#key=")) {
      token = accessKey(window, otherIdentity) ?? token;
      // A page that never got as far as its first record (no key, so no sign-in either) starts again with this one.
      if (begun) void refresh(); else loadAgain();
      return;
    }
    const s = selectionFromHash(location.hash);
    if (s) choose(s.projectId, s.assignmentId);
  });
}

async function loadPreferences() {
  const r = await api("/api/preferences");
  const got = /** @type {PreferencesModel | undefined} */ (resultOf(r.json));
  if (!got) return;
  app.prefs = got.preferences;
  applyPreferences();
}

/** The guide opens by itself on a first visit: once the page has its record, and only until it has been closed. */
async function offerSetup() {
  if (!app.overview || !app.prefs) return;
  const what = opensByItself(app.prefs);
  if (what === "wizard" && managesProviders() && !dialog().open) showSheet("setup-wizard");
  if (what !== "guide") return;
  await loadSetup();
  if (app.setup && !dialog().open) showSheet("setup");
}

let begun = false;
/** Loads the page's record and keeps it current: at once in the demonstration, after signing in otherwise. */
async function begin() {
  if (begun) return;
  begun = true;
  try { await loadPreferences(); } catch { toast("The saved layout could not be loaded.", "bad"); }
  // Every refresh reads the whole record again, so what happened while the connection was away is simply there.
  let timer = 0;
  const next = () => { window.clearTimeout(timer); timer = window.setTimeout(() => { void tick(); }, Math.min(POLL_MS * 2 ** unanswered, RETRY_MAX_MS)); };
  const tick = async () => { if (!document.hidden) await refresh(); next(); };
  // Coming back to the page, or back onto the network, looks at once.
  const wake = () => { if (!document.hidden) void refresh().then(next); };
  addEventListener("online", wake);
  document.addEventListener("visibilitychange", wake);
  void refresh().then(offerSetup).finally(next);
}

async function init() {
  wireControls();
  wireSidebar();
  wireWorkspace();
  show("control");
  /** True when this server has owner accounts: the page then waits for the sign-in, which calls begin(). */
  let accounts = false;
  try {
    accounts = await authUi.start();
    if (!accounts) showMode(false, byId("mode-badge"), null);
  } catch { toast("The server could not be reached.", "bad"); }
  if (!accounts) await begin();
}

void init();
