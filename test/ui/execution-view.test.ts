// Local execution in the workspace (NEXUS-05): what the owner is shown about adapters, permissions, workspaces, running
// work and evidence, built from the server's real model and rendered into the fake DOM.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { installFakeDom, byClass, byTag, findAll, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { accessChoices, cardSummary, decisionNote, needsPolling, recordRows, refusalText, statusClass, usesFixture, workspaceOptions } from "../../ui/public/execution.js";
import { accessSheet, evidenceSheet, localBlock, localCard, popRow, resourceSection, roleBlock } from "../../ui/public/execution-view.js";
import { DEFAULT_LIMITS, LIMIT_RANGES } from "../../src/isolation/limits.ts";
import { newProjectSheet, projectSheet, SHEETS } from "../../ui/public/sheets.js";
import type { Overview } from "../../src/ui/model.ts";
import { controlData, renderControl } from "../../ui/public/normal.js";
import { renderExpert } from "../../ui/public/expert.js";
import { exportConversation } from "../../ui/public/export.js";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { disabledModel, type ExecutionModel, type ExecutionProjectModel } from "../../src/execution/service.ts";
import { buildAssignmentModel, buildOverview } from "../../src/ui/readmodel.ts";
import { buildConfig } from "../../src/ui/projects.ts";
import { cleanupScratch, scratchDir } from "./harness.ts";
import { standInBrowser } from "../../testkit/standin-browser.ts";

installFakeDom();
// Readiness is judged as on a computer with a configured browser. Nothing in this file starts one.
const browser = standInBrowser();

let env: DemoEnv;
let dir: string;
/** The server's own model of the first local project: every role on the deterministic adapter. */
let local: ExecutionModel;
/** The server's own model of a simulated project in the same environment. */
let simulated: ExecutionModel;
before(async () => {
  dir = scratchDir();
  env = await createDemoEnv({ dir, delayMs: 0, execution: true });
  local = env.execution!.describe("DEMO-LOCAL-1", false);
  simulated = env.execution!.describe("DEMO-1", false);
});
after(async () => {
  await env.closeExecution();
  env.close();
  rmSync(dir, { recursive: true, force: true });
  await cleanupScratch();
  browser.restore();
});

const context = () => ({ engine: env.engine, db: env.db, inFlight: new Set<string>(), confirmable: () => true });
/** A copy of a model whose project part has been changed. */
const altered = (model: ExecutionModel, change: (p: ExecutionProjectModel) => void): ExecutionModel => {
  const copy = structuredClone(model);
  change(copy.project!);
  return copy;
};
const button = (nodes: unknown, name: string): FakeElement => {
  const found = byTag(nodes, "button").find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name || b.textContent === name);
  assert.ok(found, `button ${name}; have ${byTag(nodes, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent).join(" | ")}`);
  return found;
};
const checkbox = (nodes: unknown, label: RegExp): FakeElement & { checked: boolean } => {
  const row = findAll(nodes, (e) => e.tagName === "label").find((l) => label.test(l.textContent));
  assert.ok(row, `a checkbox labelled ${label}`);
  return byTag(row, "input")[0] as FakeElement & { checked: boolean };
};
/** The picker whose button's name starts with this. */
const pickerNamed = (nodes: unknown, label: string): FakeElement => {
  const found = byClass(nodes, "picker").find((p) => byTag(p, "button")[0]!.getAttribute("aria-label")!.startsWith(`${label}:`));
  assert.ok(found, `picker ${label}`);
  return found;
};
const options = (picker: FakeElement) => byClass(picker, "picker-option").map((o) => ({
  label: byClass(o, "picker-label")[0]!.textContent, note: byClass(o, "picker-note")[0]?.textContent ?? "",
  disabled: o.getAttribute("aria-disabled") === "true", node: o,
}));
const pick = (picker: FakeElement, label: string) => options(picker).find((o) => o.label === label)!.node.click();

function view(model: ExecutionModel) {
  const calls: unknown[][] = [];
  return {
    calls, model, openDetails: new Set<string>(),
    post: async (path: string, body: unknown) => { calls.push([path, body]); return {}; },
    picture: (projectId: string, id: string, label: string) => { calls.push(["picture", projectId, id]); const i = new FakeElement("img"); i.setAttribute("alt", label); return i as unknown as Node; },
    openEvidence: (item: { id: string }) => { calls.push(["evidence", item.id]); },
    openAccess: (role: string) => { calls.push(["access", role]); },
    openSettings: () => { calls.push(["settings"]); },
  };
}
/** Opens every lazily filled disclosure, as the browser would. */
const unfold = (nodes: unknown) => { for (const d of byTag(nodes, "details")) { d.open = true; d.dispatch("toggle"); } return nodes; };

function sheetUi(model: ExecutionModel | null, draft: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const posts: Array<[string, unknown]> = [];
  const shown: Array<[string, unknown]> = [];
  const ui = {
    execution: model, draft, refusal: "", config: buildConfig(env.db), overview: buildOverview(context()), projectId: "DEMO-LOCAL-1",
    post: async (path: string, body: unknown) => { posts.push([path, body]); return { projectId: "P-1" }; },
    show: (name: string, d?: unknown) => { shown.push([name, d]); }, redraw: () => {}, close: () => {}, selectProject: () => {},
    picture: (_p: string, id: string) => { const i = new FakeElement("img"); i.setAttribute("data-evidence", id); return i as unknown as Node; },
    evidenceText: async (_p: string, id: string) => `<b>stdout</b> of ${id}`,
    ...extra,
  };
  return { ui: ui as never, posts, shown };
}

// ---- the pure part ----------------------------------------------------------------------------------------------------

test("the access choices offered for a role never go beyond its ceiling", () => {
  const values = (l: Array<{ value: string }> | null) => l && l.map((x) => x.value);
  const roles = local.project!.roles;
  assert.deepEqual(values(accessChoices(roles.architect).workspace), ["none", "read"]);
  assert.equal(accessChoices(roles.architect).terminal, null, "nothing to choose: no terminal is part of this role");
  assert.equal(accessChoices(roles.architect).browser, false);
  assert.deepEqual(values(accessChoices(roles.reviewer).workspace), ["none", "read"]);
  assert.deepEqual(values(accessChoices(roles.reviewer).terminal), ["none", "verify"]);
  assert.deepEqual(values(accessChoices(roles.implementer).workspace), ["none", "read", "write"]);
  assert.deepEqual(values(accessChoices(roles.implementer).terminal), ["none", "verify", "develop"]);
  assert.equal(accessChoices(roles.implementer).browser, true);
});

test("a project is local only when local execution is on and a role uses the deterministic adapter; only then is it polled", () => {
  assert.equal(usesFixture(local), true);
  assert.equal(usesFixture(simulated), false);
  assert.equal(usesFixture(disabledModel("DEMO-1")), false);
  assert.equal(usesFixture(null), false);
  assert.equal(needsPolling(local), true);
  assert.equal(needsPolling(simulated), false);
  assert.equal(needsPolling(altered(simulated, (p) => { p.processes = [{ kind: "server", role: "implementer", pid: 1, startedAt: "2026-12-19T00:00:00.000Z" }]; })), true, "something still runs");
});

test("each status has its own class, and the stylesheet gives each its own mark, so colour is never the only difference", () => {
  const statuses = ["Simulated", "Connected", "Ready", "Restricted", "Unsupported", "Configuration required", "Running", "Interrupted"];
  const css = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "style.css"), "utf8");
  const marks = statuses.map((s) => {
    const kind = statusClass(s);
    const rule = new RegExp(`\\.${kind}::before\\s*\\{[^}]*content:\\s*"([^"]+)"`).exec(css);
    assert.ok(rule, `.${kind}::before has a mark`);
    return rule[1]!;
  });
  assert.equal(new Set(statuses.map(statusClass)).size, statuses.length);
  assert.equal(new Set(marks).size, statuses.length, marks.join(" "));
});

test("the collapsed line says what is true: off, simulated, ready, running or interrupted", () => {
  assert.deepEqual(cardSummary(disabledModel("DEMO-1")), { status: null, line: "Local execution is off" });
  assert.deepEqual(cardSummary(simulated), { status: null, line: "Simulated project: nothing runs here" });
  assert.equal(cardSummary(local).status, "Ready");
  const running = altered(local, (p) => { p.running = ["implementer"]; p.processes = [{ kind: "server", role: "implementer", pid: 7, startedAt: "2026-12-19T00:00:00.000Z" }]; });
  assert.equal(cardSummary(running).status, "Running");
  assert.match(cardSummary(running).line, /1 process/);
  assert.equal(cardSummary(env.execution!.describe("DEMO-LOCAL-1", true)).status, "Interrupted");
  assert.equal(cardSummary(altered(local, (p) => { p.roles.reviewer.status = "Restricted"; })).status, "Restricted");
});

test("records are named for what happened, and refusals and stops stand out in words", () => {
  const rec = (kind: string, outcome: string, summary = "s") => ({ id: kind + outcome, projectId: "p", assignmentId: "A-1", runId: "R", role: "reviewer" as const, kind: kind as never, summary, outcome, startedAt: "2026-12-19T10:20:30.000Z", endedAt: null, pid: null });
  const rows = recordRows([rec("file-write", "done"), rec("process", "failed"), rec("refusal", "PERMISSION_DENIED"), rec("cleanup", "stopped"), rec("process", "running"), rec("workspace-changed", "changed")]);
  assert.deepEqual(rows.map((r) => r.what), ["File written", "Program", "Refused", "Stopped", "Program", "Files changed during review"]);
  assert.deepEqual(rows.map((r) => r.tone), ["", "bad", "bad", "waiting", "working", "bad"]);
  assert.equal(rows[0]!.when, "10:20:30");
  assert.equal(rows[2]!.outcome, "PERMISSION_DENIED");
});

test("a refusal is reported in the server's own words, and the folder choices are none, new, or a listed folder", () => {
  assert.equal(refusalText({ ok: false, error: { code: "RUN_IN_FLIGHT", message: "a run is using the workspace" } }), "Refused: a run is using the workspace");
  assert.equal(refusalText(null), "The request was refused.");
  assert.deepEqual(workspaceOptions(["P-9"]).map((o) => o.value), ["", "new", "folder:P-9"]);
});

// ---- a role's execution and access ------------------------------------------------------------------------------------

test("every adapter and environment is listed, and the unusable ones are disabled with the reason", () => {
  const { ui } = sheetUi(local, { projectId: "DEMO-LOCAL-1", role: "implementer" });
  const { title, body } = accessSheet(ui);
  assert.match(title, /Implementer/);
  const adapters = options(pickerNamed(body, "Execution adapter"));
  assert.equal(adapters.length, local.adapters.length);
  assert.deepEqual(adapters.filter((a) => !a.disabled).map((a) => a.label), ["Simulation only", "Deterministic local fixture"]);
  for (const a of adapters.filter((x) => x.disabled)) assert.ok(a.note.length > 10, `${a.label} says why`);
  const wsl = options(pickerNamed(body, "Execution environment")).find((o) => o.label === "WSL2")!;
  assert.equal(wsl.disabled, true);
  assert.match(wsl.note, /nothing has been run or verified/i);
});

test("the capability list says why each thing is or is not available, and only what the ceiling allows can be chosen", () => {
  const { ui, posts } = sheetUi(local, { projectId: "DEMO-LOCAL-1", role: "reviewer" });
  const { body } = accessSheet(ui);
  const caps = byClass(body, "cap");
  assert.deepEqual(caps.map((c) => byClass(c, "cap-name")[0]!.textContent), ["Read files", "Change files", "Run programs", "Use a browser", "Use git"]);
  assert.match(caps[1]!.textContent, /Not available.*Not part of this role/);
  assert.ok(caps[1]!.className.includes("no"));
  assert.match(caps[0]!.textContent, /Available/);
  assert.deepEqual(options(pickerNamed(body, "Workspace access")).map((o) => o.label), ["No access", "Read only"]);
  assert.deepEqual(options(pickerNamed(body, "Terminal access")).map((o) => o.label), ["No programs", "Tests, servers and read-only git"]);
  pick(pickerNamed(body, "Workspace access"), "No access");
  const browser = checkbox(body, /May use a browser/);
  assert.equal(browser.checked, true);
  browser.checked = false;
  browser.dispatch("change");
  pick(pickerNamed(body, "Execution adapter"), "Simulation only");
  assert.deepEqual(posts, [
    ["/api/execution-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", workspace: "none" }],
    ["/api/execution-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", browser: false }],
    ["/api/execution-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", adapter: "simulated" }],
  ]);
  const architect = accessSheet(sheetUi(local, { projectId: "DEMO-LOCAL-1", role: "architect" }).ui).body;
  assert.match(textOf(architect), /No programs are part of this role/);
  assert.match(textOf(architect), /No browser is part of this role/);
  assert.equal(byTag(architect, "input").length, 0);
});

test("connection readiness is shown as simulated, and the deterministic adapter says no model is called", () => {
  const { body } = accessSheet(sheetUi(local, { projectId: "DEMO-LOCAL-1", role: "implementer" }).ui);
  assert.match(textOf(body), /Connected \(simulated\)/);
  assert.match(textOf(body), /AI reasoning is simulated\. File, program and browser actions in this project are real, on this computer\./);
  assert.match(textOf(body), /no model is called/i);
  assert.equal(byClass(body, "xs-ready").length, 1);
});

test("a simulated role shows no capability as operational", () => {
  const { body } = accessSheet(sheetUi(simulated, { projectId: "DEMO-1", role: "implementer" }).ui);
  assert.equal(byClass(body, "xs-simulated").length, 1);
  assert.equal(byClass(body, "xs-ready").length + byClass(body, "xs-running").length, 0);
  assert.ok(byClass(body, "cap").every((c) => c.className.split(" ").includes("no")));
  assert.doesNotMatch(textOf(body), /are real, on this computer/);
});

test("with local execution off, the sheet says so and how to start it, and nothing can be changed or looks usable", () => {
  const off = disabledModel("DEMO-1");
  const { ui, posts } = sheetUi(off, { projectId: "DEMO-1", role: "implementer" });
  const { body } = accessSheet(ui);
  assert.match(textOf(body), /Local execution is off/);
  assert.match(textOf(body), /npm run ui:execution/);
  assert.ok(options(pickerNamed(body, "Execution adapter")).every((o) => o.disabled));
  assert.ok(options(pickerNamed(body, "Execution environment")).every((o) => o.disabled));
  for (const o of options(pickerNamed(body, "Execution adapter"))) o.node.click();
  assert.equal(byTag(body, "input").length, 0, "no access switch is drawn");
  assert.equal(byClass(body, "picker").length, 2);
  assert.equal(byClass(body, "xs-ready").length, 0);
  assert.deepEqual(posts, []);
});

test("the configuration box gets one line about execution, with a way into the details", () => {
  const u = view(local);
  const row = popRow(u, "implementer");
  assert.match(textOf(row), /Ready/);
  assert.match(textOf(row), /Deterministic local fixture/);
  assert.match(textOf(row), /provider and model above are not called/);
  button(row, "Execution and access").click();
  assert.deepEqual(u.calls, [["access", "implementer"]]);
  assert.doesNotMatch(textOf(popRow(view(simulated), "reviewer")), /not called/);
  assert.match(textOf(popRow(view(disabledModel("DEMO-1")), "reviewer")), /Local execution is off/);
});

// ---- workspaces -------------------------------------------------------------------------------------------------------

test("a new project can be given no workspace, a new one or a listed folder, with the test application as a checkbox", async () => {
  const model = structuredClone(env.execution!.describe(null, false));
  model.folders = ["P-kept"];
  const draft: Record<string, unknown> = { name: "Third", requirements: "Do it.", presetId: "" };
  const { ui, posts } = sheetUi(model, draft);
  const first = newProjectSheet(ui).body;
  assert.match(textOf(first), /Nothing is created on disk/);
  assert.equal(checkbox(first, /greeting test application/i).disabled, true, "it needs a workspace");
  assert.deepEqual(options(pickerNamed(first, "Where the new project is kept")).map((o) => o.label), ["No workspace (simulated only)", "A new, empty workspace", "Existing folder P-kept", "A new folder at a place you choose"]);
  button(first, "Create project").click();
  assert.deepEqual(posts.pop(), ["/api/project-create", { name: "Third", requirements: "Do it.", presetId: "" }]);

  pick(pickerNamed(first, "Where the new project is kept"), "A new, empty workspace");
  const second = newProjectSheet(ui).body;
  assert.doesNotMatch(textOf(second), /Nothing is created on disk/);
  assert.match(textOf(second), /created on this computer/);
  const box = checkbox(second, /greeting test application/i);
  assert.equal(box.disabled, false);
  assert.match(textOf(second), /only thing the deterministic adapter can build/);
  box.checked = true;
  box.dispatch("change");
  const third = newProjectSheet(ui).body;
  assert.equal(findAll(third, (e) => e.tagName === "textarea").length, 0, "its requirements are its own");
  button(third, "Create project").click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(posts.pop(), ["/api/project-create", { name: "Third", requirements: "Do it.", presetId: "", workspace: "new", testApp: true }]);
});

test("with local execution off, a new project is offered no workspace and nothing on disk", () => {
  const { ui } = sheetUi(disabledModel(null), { name: "x" });
  const { body } = newProjectSheet(ui);
  assert.match(textOf(body), /Local execution is off/);
  assert.match(textOf(body), /npm run ui:execution/);
  assert.equal(byTag(body, "input").filter((i) => i.getAttribute("type") === "checkbox").length, 0);
  assert.match(textOf(body), /Nothing is created on disk/);
});

test("project settings show where the workspace is, keep the browser window off, and offer to take the workspace away", () => {
  const draft = { projectId: "DEMO-LOCAL-1", name: "x" };
  const { ui, posts, shown } = sheetUi(local, draft);
  const { body } = projectSheet(ui);
  assert.ok(textOf(body).includes(local.project!.location!), "the full path, so the owner can open it");
  assert.ok(textOf(body).includes("workspaces/DEMO-LOCAL-1"));
  const visible = checkbox(body, /Show the browser window/);
  assert.equal(visible.checked, false);
  visible.checked = true;
  visible.dispatch("change");
  button(body, "Remove workspace").click();
  assert.equal(posts.length, 1, "removing asks first");
  button(projectSheet(ui).body, "Confirm removing the workspace").click();
  assert.deepEqual(posts, [
    ["/api/execution-visible", { projectId: "DEMO-LOCAL-1", visible: true }],
    ["/api/execution-workspace", { projectId: "DEMO-LOCAL-1", action: "remove" }],
  ]);
  button(body, "Execution and access for the reviewer").click();
  assert.deepEqual(shown, [["access", { projectId: "DEMO-LOCAL-1", role: "reviewer" }]]);
});

test("a project without a workspace can create one or use a listed folder, and the server's refusal stays in view", () => {
  const model = structuredClone(simulated);
  model.folders = ["P-kept"];
  const { ui, posts } = sheetUi(model, { projectId: "DEMO-1", name: "x" }, { refusal: "Refused: this project's work was planned against another folder" });
  const { body } = projectSheet(ui);
  assert.match(textOf(body), /No workspace/);
  assert.match(textOf(body), /planned against another folder/);
  button(body, "Create a new workspace").click();
  pick(pickerNamed(body, "Listed folder"), "P-kept");
  assert.deepEqual(posts, [
    ["/api/execution-workspace", { projectId: "DEMO-1", action: "create" }],
    ["/api/execution-workspace", { projectId: "DEMO-1", action: "use", folder: "P-kept" }],
  ]);
  const off = projectSheet(sheetUi(disabledModel("DEMO-1"), { projectId: "DEMO-1", name: "x" }).ui).body;
  assert.match(textOf(off), /Local execution is off/);
  assert.equal(byTag(off, "button").some((b) => /workspace/i.test(b.textContent)), false);
});

// ---- what happened ----------------------------------------------------------------------------------------------------

const record = (n: number, kind: string, summary: string, outcome = "done") => ({ id: `E-${n}`, projectId: "DEMO-LOCAL-1", assignmentId: "A-1", runId: "RUN-1", role: "implementer" as const, kind: kind as never, summary, outcome, startedAt: "2026-12-19T09:00:00.000Z", endedAt: null, pid: kind === "process" ? 4242 : null });
const shot = { id: "EVD-shot", kind: "screenshot", label: "reviewer: a name was submitted", bytes: 10, createdAt: "2026-12-19T09:00:00.000Z", runId: "RUN-2" };
const output = { id: "EVD-log", kind: "command", label: "node-test test/greet.test.js", bytes: 2048, createdAt: "2026-12-19T09:00:00.000Z", runId: "RUN-2" };
const worked = (): ExecutionModel => altered(local, (p) => {
  p.records = [record(1, "file-write", "write src/<img src=x onerror=alert(1)>.js (5 bytes)"), record(2, "refusal", "the reviewer is not allowed to write to the workspace", "PERMISSION_DENIED"), record(3, "process", "node-test test/greet.test.js", "succeeded")];
  p.evidence = [shot, output];
});

test("the card is one collapsed line until asked for, and only then are screenshots fetched", () => {
  const u = view(worked());
  const card = localCard(u);
  assert.match(textOf(card), /On this computer/);
  assert.equal(byTag(card, "details")[0]!.open, false);
  assert.equal(u.calls.filter((c) => c[0] === "picture").length, 0, "nothing is fetched while it is closed");
  assert.doesNotMatch(textOf(card), /greet\.test\.js/);
  unfold(card);
  assert.equal(u.openDetails.size, 1, "it stays open across redraws");
  assert.deepEqual(u.calls.filter((c) => c[0] === "picture"), [["picture", "DEMO-LOCAL-1", "EVD-shot"]]);
  const text = textOf(card);
  assert.match(text, /File written/);
  assert.match(text, /Refused/);
  assert.match(text, /not allowed to write/);
  assert.match(text, /<img src=x onerror=alert\(1\)>/, "server text stays text");
  assert.equal(byTag(card, "img").length, 1);
  button(card, "View screenshot: reviewer: a name was submitted").click();
  button(card, "Read node-test test/greet.test.js").click();
  assert.deepEqual(u.calls.slice(-2), [["evidence", "EVD-shot"], ["evidence", "EVD-log"]]);
  assert.match(textOf(localCard(u)), /File written/, "a redraw keeps it open and filled");
});

test("what is running can be stopped from the card without opening it", () => {
  const u = view(altered(worked(), (p) => { p.running = ["implementer"]; p.processes = [{ kind: "server", role: "implementer", pid: 99, startedAt: "2026-12-19T09:00:00.000Z" }]; }));
  const card = localCard(u);
  assert.equal(byClass(card, "xs-running").length, 1);
  button(card, "Pause and stop what is running").click();
  assert.deepEqual(u.calls, [["/api/execution-stop", { projectId: "DEMO-LOCAL-1" }]]);
  assert.match(textOf(unfold(card)), /server.*implementer.*99/i);
  assert.equal(byTag(localCard(view(worked())), "button").some((b) => /stop what is running/i.test(b.textContent)), false, "no stop when nothing runs");
});

test("when local execution is off, or the project is simulated, the card says so and nothing looks operational", () => {
  const off = localCard(view(disabledModel("DEMO-1")));
  assert.match(textOf(off), /Local execution is off/);
  assert.match(textOf(unfold(off)), /npm run ui:execution/);
  const sim = localCard(view(simulated));
  assert.match(textOf(unfold(sim)), /nothing is read, written or run/i);
  for (const card of [off, sim]) {
    assert.equal(findAll(card, (e) => /\bxs-(ready|running|connected)\b/.test(e.className)).length, 0);
    assert.equal(byTag(card, "button").some((b) => /Stop/.test(b.textContent)), false);
  }
  assert.doesNotMatch(textOf(off), /are real, on this computer/);
});

test("expert mode shows every record with its process and run, and each role's capabilities", () => {
  const u = view(worked());
  const block = localBlock(u);
  const text = textOf(block);
  assert.match(text, /4242/);
  assert.match(text, /RUN-1/);
  assert.match(text, /PERMISSION_DENIED/);
  assert.equal(u.calls.filter((c) => c[0] === "picture").length, 1, "expert shows the screenshots at once");
  const role = roleBlock(u, "reviewer");
  assert.match(textOf(role), /Execution and access/);
  assert.equal(byClass(role, "cap").length, 5);
  button(role, "Execution and access").click();
  assert.deepEqual(u.calls.at(-1), ["access", "reviewer"]);
  assert.doesNotMatch(textOf(localBlock(view(disabledModel("DEMO-1")))), /Ready|Running/);
});

test("a screenshot opens in full and a log opens as text", async () => {
  const image = evidenceSheet(sheetUi(local, { projectId: "DEMO-LOCAL-1", id: "EVD-shot", kind: "screenshot", label: "reviewer: phone width" }).ui);
  assert.equal(image.title, "reviewer: phone width");
  assert.equal(byTag(image.body, "img")[0]!.getAttribute("data-evidence"), "EVD-shot");
  const log = evidenceSheet(sheetUi(local, { projectId: "DEMO-LOCAL-1", id: "EVD-log", kind: "command", label: "node-test" }).ui);
  await new Promise((r) => setImmediate(r));
  assert.equal(textOf(byTag(log.body, "pre")), "<b>stdout</b> of EVD-log");
  assert.equal(byTag(log.body, "b").length, 0);
  assert.equal(SHEETS.evidence, evidenceSheet);
  assert.equal(SHEETS.access, accessSheet);
});

// ---- honest wording ---------------------------------------------------------------------------------------------------

test("a decision in a local project says that approving lets real actions happen, and a simulated one is unchanged", () => {
  const u = (isLocal: boolean) => ({ openDetails: new Set<string>(), exclusive: false, decide: () => {}, open: () => {}, local: isLocal });
  const data = controlData(buildAssignmentModel(context(), "DEMO-LOCAL-1", "A-1")!, buildOverview(context()));
  const card = textOf(renderControl(data, u(true)).decision);
  assert.match(card, /SYNTHETIC OWNER - demonstration only, not authentication/, "the warning stays");
  assert.match(card, /on this computer/);
  assert.match(card, /simulated/i);
  assert.doesNotMatch(textOf(renderControl(data, u(false)).decision), /on this computer/);
  assert.match(decisionNote("accept_candidate"), /reasoning was simulated.*were real/i);
});

test("expert mode's approval card and transcripts are accurate for both kinds of project", () => {
  const m = buildAssignmentModel(context(), "DEMO-LOCAL-1", "A-1")!;
  const u = (isLocal: boolean) => ({ openDetails: new Set<string>(), exclusive: false, decide: () => {}, local: isLocal });
  assert.match(textOf(renderExpert("control", m, u(true))), /cannot authorise real AI agent work\..*fixed scripts write files/);
  assert.match(textOf(renderExpert("control", m, u(false))), /cannot authorise real agent work\./);
  assert.match(textOf(renderExpert("architect", m, u(true))), /Session transcript \(simulated reasoning, real local actions\)/);
  assert.match(textOf(renderExpert("architect", m, u(false))), /Session transcript \(simulated\)/);
});

test("an export of a local project says which part was real", () => {
  const base = { projectName: "p", assignmentTitle: "a", role: "implementer" as const, items: [], format: "md" as const };
  const out = exportConversation({ ...base, local: true }).text;
  assert.match(out, /SIMULATED/);
  assert.match(out, /files, programs and browser checks .* were real/i);
  assert.doesNotMatch(exportConversation(base).text, /were real/);
});

test("the status line has a second, hidden sentence for projects whose actions are real", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "index.html"), "utf8");
  assert.match(html, /<span id="foot-local" hidden>AI reasoning is simulated\. File, program and browser actions in this project are real, on this computer\.<\/span>/);
});

test("an available capability still shows what the server says about it, such as that programs keep their network", () => {
  const why = "Available. Programs are confined to the workspace, but their network is not blocked.";
  const model = altered(local, (p) => { p.roles.implementer.capabilities.find((c) => c.id === "terminal")!.why = why; });
  const { body } = accessSheet(sheetUi(model, { projectId: "DEMO-LOCAL-1", role: "implementer" }).ui);
  assert.ok(byClass(body, "cap").some((c) => c.textContent.includes("their network is not blocked")));
  assert.match(textOf(roleBlock(view(model), "implementer")), /network is not blocked/);
});

test("while a run is active the access controls are disabled and say to pause first", () => {
  const busy = altered(local, (p) => { p.running = ["implementer"]; });
  const { ui, posts } = sheetUi(busy, { projectId: "DEMO-LOCAL-1", role: "implementer" });
  const { body } = accessSheet(ui);
  assert.match(textOf(body), /pause the project first/i);
  const controls = byClass(body, "picker-button");
  assert.equal(controls.length, 4);
  assert.ok(controls.every((c) => c.disabled), "no list can be opened");
  assert.ok(byTag(body, "input").every((c) => c.disabled));
  assert.deepEqual(posts, []);
  const idle = accessSheet(sheetUi(local, { projectId: "DEMO-LOCAL-1", role: "implementer" }).ui).body;
  assert.ok(byClass(idle, "picker-button").every((c) => !c.disabled));
  assert.doesNotMatch(textOf(idle), /stops work/i, "a change no longer stops a run: it is refused");
});

test("the missing-key message is true with local execution off too, and says to open the printed address", () => {
  const html = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "index.html"), "utf8");
  const message = /<p id="needkey"[^>]*>([^<]*)<\/p>/.exec(html)![1]!;
  assert.doesNotMatch(message, /run programs/);
  assert.match(message, /address NEXUS printed/);
});

test("on narrow screens every configuration box spans the screen, whatever its wide-screen anchor says", () => {
  const css = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "style.css"), "utf8");
  // The anchor rules are by id, so the narrow-screen rules have to name the ids too or they lose.
  for (const at of ["left: 62px; right: 8px", "left: 8px"]) {
    const rule = css.split("\n").find((line) => line.includes(".config-pop,") && line.includes(at))!;
    for (const id of ["#pop-architect", "#pop-implementer", "#pop-reviewer"]) assert.ok(rule.split("{")[0]!.includes(id), `${id} in the rule with ${at}`);
  }
});

test("the narrow-screen rules come after the rules they override, so a phone gets one column", () => {
  const css = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "style.css"), "utf8");
  const narrow = css.indexOf("@media (max-width: 1400px)");
  for (const base of ["\n.cap {", "\n.access {", '\n#sheet[data-sheet="evidence"] {']) {
    const at = css.indexOf(base);
    assert.ok(at >= 0 && at < narrow, `${base.trim()} is before the media queries`);
    assert.equal(css.indexOf(base, at + 1), -1, `${base.trim()} is not repeated later`);
  }
});

test("with local execution off, the sheet does not talk about saving changes it cannot take", () => {
  const { body } = accessSheet(sheetUi(disabledModel("DEMO-1"), { projectId: "DEMO-1", role: "implementer" }).ui);
  assert.doesNotMatch(textOf(body), /A change saves/);
});

// git is started without the job object, the stand-in provider's program in one of its own where that can be set up, and
// off Windows there is none.
test("the limits say which programs Windows holds to the memory, processor and process limits, and which it does not", () => {
  const report = { set: {}, effective: { ...DEFAULT_LIMITS }, ranges: LIMIT_RANGES as unknown as Record<string, [number, number]> };
  const nodes = resourceSection({ resources: { projectId: null, name: "", global: report, project: null }, draft: {}, redraw: () => {}, saveResources: () => {} });
  const said = textOf(nodes as never);
  assert.doesNotMatch(said, /no program runs/);
  assert.match(said, /On Windows, for the scripts, tests and servers of a run, memory, processor share and process count are enforced by Windows: without that, they are not started/);
  assert.match(said, /NEXUS's own tools for a run, such as git, are not under these three limits/);
  assert.match(said, /The stand-in provider's program is put under them where Windows can set that up, and runs without them where it cannot/);
  assert.doesNotMatch(said, /provider's program are not under/);
  assert.match(said, /Elsewhere it is under no memory, processor or process limit, and neither is any program/);
});

test("project settings show how much effort runs may use, why each was chosen, and the approval one is waiting for", () => {
  const { ui, posts } = sheetUi(local, { projectId: "DEMO-LOCAL-1", name: "x" });
  const project = (ui as unknown as { overview: Overview }).overview.projects.find((p) => p.id === "DEMO-LOCAL-1")!;
  project.effort = {
    settings: { economy: false, ceiling: null, roleCeilings: {}, approvalAbove: "high" }, grants: [],
    history: [{
      runId: "RUN-1", assignmentId: "A-1", role: "implementer", step: "CORRECTION", modelId: "synthetic-model-2", at: "2026-12-20T00:00:00.000Z",
      mode: "auto", status: "chosen", wanted: "xhigh", applied: "high", awaitingApproval: "xhigh", rationale: ["security work failed review again"], via: "program", usage: null,
    }],
  };
  const { body } = projectSheet(ui);
  assert.match(textOf(body), /Implementer, correction: high effort, automatic\. security work failed review again\. usage unknown\./);
  button(body, "Turn economy mode on").click();
  button(body, 'Allow extra high effort for "Greeting page"').click();
  assert.deepEqual(posts, [["/api/effort-settings", { projectId: "DEMO-LOCAL-1", economy: true }], ["/api/effort-escalate", { projectId: "DEMO-LOCAL-1", assignmentId: "A-1", level: "xhigh" }]]);
});

// ---- requirement A: the owner's own project folder and blueprint folder ---------------------------------------------------

/** A text box by its label. */
const box = (nodes: unknown, label: string): FakeElement & { value: string } => {
  const found = findAll(nodes as never, (e) => (e.tagName === "input" || e.tagName === "textarea") && e.getAttribute("aria-label") === label);
  assert.equal(found.length, 1, `one box named ${label}`);
  return found[0] as FakeElement & { value: string };
};
const type = (nodes: unknown, label: string, text: string) => { const b = box(nodes, label); b.value = text; b.dispatch("input"); };

test("a new project offers two ways to start, and an existing folder is typed or browsed, shown in full before it is created, and sent as it is", async () => {
  const model = structuredClone(env.execution!.describe(null, false));
  const draft: Record<string, unknown> = { name: "Address book", requirements: "It lists people.", presetId: "" };
  const { ui, posts } = sheetUi(model, draft);
  const first = newProjectSheet(ui).body;
  assert.deepEqual(options(pickerNamed(first, "Start from")).map((o) => o.label), ["Create a new project", "Open an existing project folder"]);
  assert.doesNotMatch(textOf(first), /What will be used/);
  pick(pickerNamed(first, "Start from"), "Open an existing project folder");
  const second = newProjectSheet(ui).body;
  assert.match(textOf(second), /nothing is copied, moved or reorganised, no repository is created, and its version control and history stay yours/);
  assert.equal(button(second, "Create project").disabled, true, "no folder is given yet");
  assert.match(textOf(second), /Not given yet/);
  // Typed by hand.
  type(second, "Existing project folder", "C:\\Projects\\address-book");
  type(second, "Blueprint folder", "D:\\Docs\\address-book");
  const third = newProjectSheet(ui).body;
  assert.match(textOf(third), /What will be used/);
  assert.match(textOf(third), /C:\\Projects\\address-book \(existing, used where it is\)/);
  assert.match(textOf(third), /D:\\Docs\\address-book \(read only\)/);
  assert.match(textOf(third), /hands its text documents to the Architect and the Reviewer.*the Implementer gets the requirements and the approved plan.*nothing starts by choosing it/);
  button(third, "Create project").click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(posts.pop(), ["/api/project-create", { name: "Address book", requirements: "It lists people.", presetId: "", workspace: "path", testApp: false, path: "C:\\Projects\\address-book", blueprint: "D:\\Docs\\address-book" }]);
  // The server's refusal stays in the dialog, in its own words.
  const refused = newProjectSheet(sheetUi(model, draft, { refusal: "Refused: There is no folder at C:\\Projects\\address-book. It may have been moved, renamed or deleted." }).ui).body;
  assert.match(textOf(refused), /There is no folder at C:\\Projects\\address-book/);
});

test("Browse lists the folders of the computer NEXUS runs on, as the server reads them, and choosing one fills the path", async () => {
  const model = structuredClone(env.execution!.describe(null, false));
  const draft: Record<string, unknown> = { name: "Address book", mode: "existing", workspace: "path" };
  const asked: unknown[] = [];
  const listings: Record<string, unknown> = {
    "": { path: null, parent: null, folders: [], drives: ["C:\\", "D:\\"], problem: null, more: false },
    "C:\\": { path: "C:\\", parent: null, folders: ["Projects", "Users"], drives: ["C:\\", "D:\\"], problem: null, more: false },
    "C:\\Projects": { path: "C:\\Projects", parent: "C:\\", folders: ["address-book"], drives: ["C:\\", "D:\\"], problem: null, more: false },
  };
  const { ui } = sheetUi(model, draft, { post: async (path: string, body: { path: string }) => { asked.push([path, body]); return { listing: listings[body.path] }; } });
  const settle = () => new Promise((r) => setImmediate(r));
  button(newProjectSheet(ui).body, "Browse for the existing project folder").click();
  assert.match(textOf(newProjectSheet(ui).body), /Reading the folders of the computer NEXUS runs on/);
  await settle();
  let body = newProjectSheet(ui).body;
  assert.match(textOf(body), /Folders on the computer NEXUS runs on, not on the device this page is open on\./);
  assert.match(textOf(body), /Choose a drive\./);
  button(body, "Drive C:\\").click();
  await settle();
  body = newProjectSheet(ui).body;
  button(body, "Open the folder Projects").click();
  await settle();
  body = newProjectSheet(ui).body;
  assert.match(textOf(body), /Looking in/);
  button(body, "Open the folder address-book");
  button(body, "Choose Projects").click();
  assert.equal(draft.path, "C:\\Projects");
  assert.equal(draft.browsing, "");
  assert.deepEqual(asked, [["/api/host-folders", { path: "" }], ["/api/host-folders", { path: "C:\\" }], ["/api/host-folders", { path: "C:\\Projects" }]], "only the server is asked: no file of this device is read");
  // For a new folder, Browse chooses the folder that is to hold it, and the name comes from the project's.
  const fresh: Record<string, unknown> = { name: "Address Book!", workspace: "path", createFolder: true, browsing: "path", listing: listings["C:\\Projects"] };
  const made = sheetUi(model, fresh);
  button(newProjectSheet(made.ui).body, "Make the new folder inside Projects").click();
  assert.equal(fresh.path, "C:\\Projects\\address-book");
  const last = newProjectSheet(made.ui).body;
  assert.match(textOf(last), /C:\\Projects\\address-book \(new, made by NEXUS\)/);
  button(last, "Create project").click();
  await settle();
  assert.deepEqual(made.posts.pop(), ["/api/project-create", { name: "Address Book!", requirements: "", presetId: "", workspace: "path", testApp: false, path: "C:\\Projects\\address-book", createFolder: true }]);
});

test("project settings show a folder of the owner's by its path, say when it is not there, and set or remove the blueprint folder", async () => {
  const model = structuredClone(local);
  model.project = { ...model.project!, selected: true, location: "C:\\Projects\\address-book", workspace: "C:\\Projects\\address-book", problem: "There is no folder at C:\\Projects\\address-book. It may have been moved, renamed or deleted." };
  const draft: Record<string, unknown> = { projectId: "DEMO-LOCAL-1", name: "x" };
  const overview = buildOverview(context());
  overview.projects.find((p) => p.id === "DEMO-LOCAL-1")!.blueprint = { path: "D:\\Docs\\address-book", problem: "Drive D: is not available on this computer right now. If it is a removable or network drive, connect it and try again." };
  const { ui, posts } = sheetUi(model, draft, { overview });
  const body = projectSheet(ui).body;
  assert.match(textOf(body), /Your own folder, used where it is/);
  assert.match(textOf(body), /There is no folder at C:\\Projects\\address-book\..*Nothing runs in this project until the folder is there again\. No other folder is used in its place\./);
  assert.match(textOf(body), /Drive D: is not available.*does not start until this folder can be read again.*No other folder is used in its place\./);
  type(body, "Another blueprint folder", "E:\\Docs");
  button(projectSheet(ui).body, "Save the blueprint folder").click();
  button(projectSheet(ui).body, "Remove the blueprint folder").click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(posts, [["/api/project-blueprint", { projectId: "DEMO-LOCAL-1", action: "set", path: "E:\\Docs" }], ["/api/project-blueprint", { projectId: "DEMO-LOCAL-1", action: "remove" }]]);
  // A project without a workspace can be given a folder of the owner's own.
  const bare = sheetUi(structuredClone(simulated), { projectId: "DEMO-1", name: "x", path: "C:\\Projects\\other" });
  button(projectSheet(bare.ui).body, "Use this folder for the project").click();
  assert.deepEqual(bare.posts, [["/api/execution-workspace", { projectId: "DEMO-1", action: "select", path: "C:\\Projects\\other" }]]);
});

// A4.1: the box is typed into without the sheet being drawn again. Save follows what is in it, and sends what is in it when pressed.
test("the blueprint Save button follows the box as it is typed, edited and cleared, and sends its current value", async () => {
  const model = structuredClone(local);
  model.project = { ...model.project!, selected: true, location: "C:\\Projects\\a", workspace: "C:\\Projects\\a", problem: null };
  const overview = buildOverview(context());
  overview.projects.find((p) => p.id === "DEMO-LOCAL-1")!.blueprint = { path: "D:\\Docs", problem: null };
  const { ui, posts } = sheetUi(model, { projectId: "DEMO-LOCAL-1", name: "x" }, { overview });
  const body = projectSheet(ui).body; // drawn once: everything below is the same nodes
  const save = button(body, "Save the blueprint folder");
  assert.equal(save.disabled, true);
  type(body, "Another blueprint folder", "E");
  assert.equal(save.disabled, false, "typing enables it");
  type(body, "Another blueprint folder", "  E:\\Docs ");
  save.click();
  type(body, "Another blueprint folder", "F:\\Edited");
  save.click();
  type(body, "Another blueprint folder", "   ");
  assert.equal(save.disabled, true, "clearing disables it");
  save.click();
  button(body, "Remove the blueprint folder").click();
  await new Promise((r) => setImmediate(r));
  const route = "/api/project-blueprint", projectId = "DEMO-LOCAL-1";
  assert.deepEqual(posts, [[route, { projectId, action: "set", path: "E:\\Docs" }], [route, { projectId, action: "set", path: "F:\\Edited" }], [route, { projectId, action: "remove" }]]);
});

// Owner dispositions D1, D3, D4: what is not monitored, what is not handed over and what cannot be verified are said where the owner looks.
test("project settings disclose what is not monitored and not available in a selected folder, and how much of the blueprint is handed over", async () => {
  const model = structuredClone(local);
  model.project = { ...model.project!, selected: true, location: "C:\\Projects\\address-book", workspace: "C:\\Projects\\address-book", problem: null };
  const overview = buildOverview(context());
  const partial = "PARTIAL: 1 document(s) are handed over and 2 entries are not. The Architect and the Reviewer do not get the whole blueprint.";
  overview.projects.find((p) => p.id === "DEMO-LOCAL-1")!.blueprint = { path: "D:\\Docs", problem: null, delivery: { included: 1, omitted: 2, complete: false, enumerationComplete: true, statement: partial } };
  const draft: Record<string, unknown> = { projectId: "DEMO-LOCAL-1", name: "x" };
  const delivery = { included: [{ path: "requirements.md", bytes: 15 }], omitted: [{ path: "drawing.pdf", why: "not a text document NEXUS hands over (by its file type)" }, { path: "specification.md", why: "larger than 65536 bytes" }],
    includedBytes: 15, complete: false, enumerationComplete: false, limits: { maxFileBytes: 65536, maxTotalBytes: 262144, maxEntries: 400, maxDepth: 8 }, statement: partial };
  const posts: Array<[string, unknown]> = [];
  const { ui } = sheetUi(model, draft, { overview, post: async (path: string, body: unknown) => { posts.push([path, body]); return { delivery }; } });
  let body = projectSheet(ui).body;
  // D1: what NEXUS does not compare, and that the provider's own permissions are what holds there.
  assert.match(textOf(body), /Not monitored: folders of version-control data, installed dependencies and caches \(\.git, \.hg, \.svn, node_modules, \.venv, venv, __pycache__\)\..*a change a provider's own program makes inside them is outside NEXUS's comparison of the candidate\. The provider's own permissions still apply there\./);
  // D4: what cannot be run, and that it stays unverified.
  assert.match(textOf(body), /Not available in this folder: NEXUS's own confined terminal and its git tools\..*cannot run commands or tests here, and what it could not run stays unverified\./);
  // D3: partial is said as partial, before the lists are asked for.
  assert.match(textOf(body), /PARTIAL: 1 document\(s\) are handed over and 2 entries are not/);
  assert.doesNotMatch(textOf(body), /Complete: all/);
  assert.match(textOf(body), /They cannot open the folder themselves, so a document that is not handed over is not available to them/);
  assert.equal(button(body, "Save the blueprint folder").disabled, true, "an empty box sends nothing: it cannot take the folder away");
  button(body, "Show which blueprint documents are handed over").click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(posts, [["/api/blueprint-summary", { projectId: "DEMO-LOCAL-1" }]]);
  body = projectSheet(ui).body;
  assert.match(textOf(body), /The list below is itself incomplete: NEXUS stopped listing at a limit, could not read part of the folder, or did not open an excluded directory\./);
  assert.match(textOf(body), /Limits: text documents only, up to 64 KB each and 256 KB together, at most 400 entries, folders up to 8 deep\./);
  assert.match(textOf(body), /Handed over \(1, 15 bytes\)/);
  assert.match(textOf(body), /Not handed over \(2\)/);
  assert.match(textOf(body), /specification\.md: larger than 65536 bytes/);
  // A managed workspace shows neither disclosure: nothing is excluded there and its terminal is as it was.
  const managed = textOf(projectSheet(sheetUi(local, { projectId: "DEMO-LOCAL-1", name: "x" }).ui).body);
  assert.doesNotMatch(managed, /Not monitored|Not available in this folder/);
});

// LQ-1: a destination typed or pasted is followed at once, without the sheet being drawn again (which would lose the place in the box).
test("typing a project destination asks for its free space once, shows it and offers Create, leaving the box as it is", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const model = structuredClone(env.execution!.describe(null, false));
  for (const createFolder of [true, false]) {
    const draft: Record<string, unknown> = { name: "Books", requirements: "Do it.", presetId: "", workspace: "path", createFolder };
    const asked: string[] = [];
    let redrawn = 0;
    const answers: Record<string, unknown> = {
      "C:\\Work\\books": { freeBytes: 5 * 1024 ** 3, listing: { problem: null } },
      "Q:\\gone": { freeBytes: null, listing: { problem: "That folder does not exist." } },
    };
    const { ui } = sheetUi(model, draft, {
      redraw: () => { redrawn++; },
      post: async (path: string, body: { path?: string }) => { if (path !== "/api/host-folders") return { projectId: "P-1" }; asked.push(body.path!); return answers[body.path!]; },
    });
    const { body } = newProjectSheet(ui);
    const box = findAll(body, (e) => e.tagName === "input" && /path|project folder/i.test(e.getAttribute("aria-label") ?? ""))[0]!;
    const create = button(body, "Create project");
    assert.equal(create.disabled, true, "nothing is named yet");
    const type = async (value: string) => { box.value = value; box.dispatch("input"); await new Promise((r) => setImmediate(r)); };
    const rest = async () => { t.mock.timers.tick(400); await new Promise((r) => setImmediate(r)); };

    await type("C:\\Work\\boo");
    assert.equal(create.disabled, false, "a named destination can be created; the server judges it");
    await type("C:\\Work\\books");
    assert.deepEqual(asked, [], "nothing is asked while the owner is still typing");
    await rest();
    assert.deepEqual(asked, ["C:\\Work\\books"], "asked once, for what was left in the box");
    assert.match(textOf(body), /Free space there\s*5(\.0)? GiB/);
    assert.match(textOf(body), /C:\\Work\\books \((new|existing)/);
    assert.equal(box.value, "C:\\Work\\books");
    assert.equal(redrawn, 0, "the box is not replaced, so the cursor stays where it was");

    await type("Q:\\gone");
    assert.doesNotMatch(textOf(body), /5(\.0)? GiB/, "the last drive's space is not said of another");
    await rest();
    assert.match(textOf(body), /Not available/);
    assert.equal(textOf(body).includes("That folder does not exist."), !createFolder, "a folder that is to exist is said not to; one that is to be made is not");

    await type("   ");
    assert.equal(create.disabled, true);
    await rest();
    assert.match(textOf(body), /Not given yet/);
    assert.doesNotMatch(textOf(body), /Free space there/);
    assert.equal(asked.length, 2, "an empty box asks nothing");
  }
});
