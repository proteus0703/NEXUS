// The workspace's execution API (NEXUS-05), over a real loopback server.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer, type UiServer } from "../../src/ui/server.ts";
import { findChrome } from "../../src/browser/chrome.ts";
import type { ExecutionModel, ExecutionProjectModel } from "../../src/execution/service.ts";
import { cleanupScratch, demoEnv, raw, scratchDir } from "./harness.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { standInBrowser } from "../../testkit/standin-browser.ts";
import { readTeam, removePreset, savePreset } from "../../src/workspace/config.ts";

const open: Array<{ env: DemoEnv; server: UiServer; dir: string }> = [];
after(async () => {
  for (const o of open) { await o.server.close(); await o.env.closeExecution(); o.env.close(); rmSync(o.dir, { recursive: true, force: true }); }
  await cleanupScratch();
});

/** What the tests read from the answers, whichever route gave them. */
type Result = ExecutionModel & { projectId: string; assignmentId: string; panels: { control: { assignment: { state: string } } } };
type Json = { ok: boolean; result: Result; error?: { code: string; message: string } };

async function start() {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, requireAccessKey: true });
  open.push({ env, server, dir });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const get = async (path: string) => { const r = await raw(server.port, "GET", path, { headers }); return { ...r, body: r.json as Json }; };
  const post = async (route: string, body: unknown) => { const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) }); return { status: r.status, body: r.json as Json }; };
  return { dir, env, server, get, post };
}

test("local execution cannot be attached to a server that hands its token to anyone who asks", async () => {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true });
  await assert.rejects(createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, execution: env.execution }), { code: "INVALID_INPUT" });
  await env.closeExecution(); env.close(); rmSync(dir, { recursive: true, force: true });
});

test("the model shows each role's adapter, environment, permissions and readiness, and which choices are not available", async () => {
  const s = await start();
  const r = await s.get("/api/execution?project=DEMO-LOCAL-1");
  assert.equal(r.status, 200);
  const m = r.body.result as Result & { project: ExecutionProjectModel };
  assert.equal(m.enabled, true);
  assert.equal(m.project.workspace, "workspaces/DEMO-LOCAL-1");
  for (const role of ["architect", "implementer", "reviewer"] as const) assert.equal(m.project.roles[role].adapter, "fixture");
  assert.equal(m.project.roles.reviewer.capabilities.find((c) => c.id === "write")!.available, false);
  assert.deepEqual(m.adapters.filter((a) => a.selectable).map((a) => a.id), ["simulated", "fixture"]);
  assert.equal(m.environments.find((e) => e.id === "wsl2")!.selectable, false);
  // The simulated projects of the demonstration stay simulated, and say so.
  const simulated = (await s.get("/api/execution?project=DEMO-1")).body.result.project!;
  assert.equal(simulated.workspace, null);
  assert.equal(simulated.roles.implementer.status, "Simulated");
});

test("a role's settings can be restricted and restored, and unavailable adapters are refused", async (t) => {
  // "Ready" needs a configured browser to be there. None is started here.
  const browser = standInBrowser();
  t.after(() => browser.restore());
  const s = await start();
  assert.equal((await s.post("execution-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", browser: false })).status, 200);
  let role = (await s.get("/api/execution?project=DEMO-LOCAL-1")).body.result.project!.roles.reviewer;
  assert.equal(role.permissions.browser, false);
  assert.equal(role.status, "Restricted");
  const refused = await s.post("execution-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", adapter: "claude-code" });
  assert.equal(refused.body.error!.code, "COMMAND_REFUSED");
  const widen = await s.post("execution-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", workspace: "write" });
  assert.equal(widen.body.error!.code, "PERMISSION_DENIED");
  assert.equal((await s.post("execution-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", browser: true })).status, 200);
  role = (await s.get("/api/execution?project=DEMO-LOCAL-1")).body.result.project!.roles.reviewer;
  assert.equal(role.status, "Ready");
});

test("a new project can be given its own workspace with the test application", async () => {
  const s = await start();
  const made = await s.post("project-create", { name: "Third app", workspace: "new", testApp: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.result.projectId;
  const m = (await s.get(`/api/execution?project=${id}`)).body.result.project!;
  assert.equal(m.workspace, `workspaces/${id}`);
  assert.equal(m.roles.implementer.adapter, "fixture");
  assert.equal(s.env.engine.registry.requireProject(id).workspaceRoot, m.location);
  assert.equal(s.env.engine.registry.latestSnapshot(id)!.requirements.length, 3);
  // Without the test application the requirements are the owner's own.
  const own = await s.post("project-create", { name: "Plain", requirements: "Do a thing.", workspace: "" });
  assert.equal((await s.get(`/api/execution?project=${own.body.result.projectId}`)).body.result.project!.workspace, null);
});

test("a workspace can be added to and removed from a project that has not started, but not swapped under planned work", async () => {
  const s = await start();
  const id = (await s.post("project-create", { name: "Later", requirements: "A thing." })).body.result.projectId;
  assert.equal((await s.post("execution-workspace", { projectId: id, action: "create" })).status, 200);
  assert.equal((await s.post("execution-workspace", { projectId: id, action: "remove" })).status, 200);
  const folders = (await s.get(`/api/execution?project=${id}`)).body.result.folders;
  assert.deepEqual(folders, [id], "the folder is kept and can be chosen again");
  assert.equal((await s.post("execution-workspace", { projectId: id, action: "use", folder: id })).status, 200);
  assert.equal((await s.post("execution-workspace", { projectId: id, action: "use", folder: "..\\..\\nexus" })).body.error!.code, "WORKSPACE_REFUSED");
  // DEMO-LOCAL-1 already has a plan waiting.
  await s.post("execution-workspace", { projectId: "DEMO-LOCAL-1", action: "remove" });
  const swap = await s.post("execution-workspace", { projectId: "DEMO-LOCAL-1", action: "create" });
  assert.equal(swap.body.error!.code, "WORKSPACE_IN_USE");
});

// A folder is looked over when it is chosen, not only when work first runs in it (rel 9.1). The stream is one a download leaves.
test("a folder holding a named data stream is refused when it is chosen, on either road", { skip: process.platform === "win32" ? false : "named data streams are an NTFS matter", timeout: 120_000 }, async () => {
  const s = await start();
  const downloaded = join(s.dir, "exec", "workspaces", "downloaded");
  mkdirSync(downloaded, { recursive: true });
  writeFileSync(join(downloaded, "app.js"), "export {};\n");
  writeFileSync(join(downloaded, "app.js:Zone.Identifier"), "[ZoneTransfer]\r\nZoneId=3\r\n");
  const projects = s.env.engine.registry.listProjects().length;
  const made = await s.post("project-create", { name: "Downloaded", requirements: "A thing.", workspace: "folder:downloaded" });
  assert.equal(made.body.error?.code, "WORKSPACE_REFUSED");
  assert.match(made.body.error!.message, /app\.js:Zone\.Identifier/);
  assert.equal(s.env.engine.registry.listProjects().length, projects, "no half-made project is left");
  const id = (await s.post("project-create", { name: "Later", requirements: "A thing." })).body.result.projectId;
  const used = await s.post("execution-workspace", { projectId: id, action: "use", folder: "downloaded" });
  assert.equal(used.body.error?.code, "WORKSPACE_REFUSED");
  assert.match(used.body.error!.message, /app\.js:Zone\.Identifier/);
  assert.equal(s.env.execution!.host.workspaceOf(id), null, "nothing was registered");
  rmSync(join(downloaded, "app.js:Zone.Identifier"));
  assert.equal((await s.post("execution-workspace", { projectId: id, action: "use", folder: "downloaded" })).status, 200);
  assert.equal(s.env.execution!.host.workspaceOf(id), downloaded);
});

/** Does `then` once a chosen folder has been looked over, before the request that chose it carries on. */
function afterTheFolderIsChecked(s: Awaited<ReturnType<typeof start>>, then: () => void): void {
  const execution = s.env.execution!;
  const real = execution.useCheckedFolder.bind(execution);
  execution.useCheckedFolder = async (projectId, name) => {
    const root = await real(projectId, name);
    then();
    return root;
  };
}

// The folder is examined off the event loop, so other requests are answered meanwhile. What they changed counts.
test("work begun while a chosen folder was being looked over keeps the project's workspace from changing", { timeout: 120_000 }, async () => {
  const s = await start();
  mkdirSync(join(s.dir, "exec", "workspaces", "chosen"), { recursive: true });
  const id = (await s.post("project-create", { name: "Later", requirements: "A thing." })).body.result.projectId;
  const assignmentId = (await s.post("assignments", { projectId: id, title: "Begin", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  const before = s.env.engine.registry.requireProject(id).workspaceRoot;
  afterTheFolderIsChecked(s, () => { s.env.engine.start(id, assignmentId); });
  const used = await s.post("execution-workspace", { projectId: id, action: "use", folder: "chosen" });
  assert.equal(used.body.error?.code, "WORKSPACE_IN_USE");
  assert.equal(s.env.execution!.host.workspaceOf(id), null, "nothing stays registered");
  assert.equal(s.env.engine.registry.requireProject(id).workspaceRoot, before);
});

test("a preset removed while a new project's folder was being looked over leaves no project and no workspace", { timeout: 120_000 }, async () => {
  const s = await start();
  mkdirSync(join(s.dir, "exec", "workspaces", "chosen"), { recursive: true });
  const preset = savePreset(s.env.db, { name: "Mine", team: readTeam(s.env.db, "DEMO-1").team });
  const projects = s.env.engine.registry.listProjects().length;
  afterTheFolderIsChecked(s, () => removePreset(s.env.db, preset.id));
  const made = await s.post("project-create", { name: "Gone", requirements: "A thing.", workspace: "folder:chosen", presetId: preset.id });
  assert.equal(made.body.error?.code, "PRESET_NOT_FOUND");
  assert.equal(s.env.engine.registry.listProjects().length, projects);
  const again = await s.post("project-create", { name: "Again", requirements: "A thing.", workspace: "folder:chosen" });
  assert.equal(again.status, 200, "the folder was given back");
});

test("approving the plan and continuing runs real tools to the acceptance request, and evidence is served only with the key", { skip: findChrome() === null ? "BLOCKED: no browser is set up for NEXUS" : false, timeout: 120_000 }, async () => {
  const s = await start();
  const assignment = (await s.get("/api/assignment?project=DEMO-LOCAL-1&id=A-1")).body.result;
  assert.equal(assignment.panels.control.assignment.state, "REQUIREMENTS_APPROVAL");
  const req = s.env.engine.approvals.openRequest("DEMO-LOCAL-1", "A-1")!;
  const binding = { requestId: req.id, projectId: "DEMO-LOCAL-1", assignmentId: "A-1", requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision };
  assert.equal((await s.post("decision", { ...binding, verdict: "approve" })).status, 200);
  await s.env.scheduler.idle(); // the approval starts the work by itself
  assert.equal(s.env.engine.get("DEMO-LOCAL-1", "A-1")!.state, "AWAITING_OWNER_APPROVAL");

  const m = (await s.get("/api/execution?project=DEMO-LOCAL-1")).body.result.project!;
  const shot = m.evidence.find((e) => e.kind === "screenshot")!;
  const image = await s.get(`/api/evidence?project=DEMO-LOCAL-1&id=${shot.id}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers["content-type"], "image/png");
  assert.match(String(image.headers["content-security-policy"]), /img-src blob:;/, "the page may show the screenshots it fetched, and no other image");
  assert.equal((await raw(s.server.port, "GET", `/api/evidence?project=DEMO-LOCAL-1&id=${shot.id}`)).status, 403);
  const other = await s.get(`/api/evidence?project=DEMO-LOCAL-2&id=${shot.id}`);
  assert.equal(other.status, 403, "another project's evidence is refused");
});

test("without local execution the model says so and the controls refuse", async () => {
  const env = await demoEnv();
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler });
  const r = await raw(server.port, "GET", "/api/execution?project=DEMO-1");
  const m = (r.json as Json).result as Result & { project: ExecutionProjectModel };
  assert.equal(m.enabled, false);
  assert.equal(m.project.roles.implementer.status, "Simulated");
  assert.ok(m.project.roles.implementer.capabilities.every((c) => !c.available));
  const post = await raw(server.port, "POST", "/api/execution-workspace", { headers: { "content-type": "application/json", "x-nexus-ui-token": server.token }, body: JSON.stringify({ projectId: "DEMO-1", action: "create" }) });
  assert.equal((post.json as Json).error!.code, "EXECUTION_DISABLED");
  await server.close();
});

test("stopping a project's runs pauses it, so that a stop never counts as a failed attempt", async () => {
  const s = await start();
  assert.equal((await s.post("execution-stop", { projectId: "DEMO-LOCAL-1" })).status, 200);
  assert.ok(s.env.engine.projectPauseInfo("DEMO-LOCAL-1"));
  assert.equal(s.env.engine.get("DEMO-LOCAL-1", "A-1")!.state, "PAUSED");
  assert.equal(s.env.engine.projectPauseInfo("DEMO-LOCAL-2"), null);
  assert.equal((await s.post("project-resume", { projectId: "DEMO-LOCAL-1" })).status, 200);
  assert.equal(s.env.engine.get("DEMO-LOCAL-1", "A-1")!.state, "REQUIREMENTS_APPROVAL");
});

// NEXUS-09 (D-3): a workspace left holding files of both branches is shown to the owner, who chooses; nothing else does.
test("an unfinished switch is shown with its two branches, and choosing one of them clears it", async () => {
  const s = await start();
  const host = s.env.execution!.host;
  let waiting: Awaited<ReturnType<typeof host.unfinishedSwitch>> = { record: "EXR-x", from: "main", to: "other", differing: ["a.txt"], kept: [] };
  const chosen: string[] = [];
  host.unfinishedSwitch = async (id) => (id === "DEMO-LOCAL-1" ? waiting : null);
  host.resolveSwitch = async (id, branch) => { chosen.push(`${id} ${branch}`); waiting = null; };
  const shown = (await s.get("/api/execution?project=DEMO-LOCAL-1")).body.result.project as ExecutionProjectModel;
  assert.deepEqual(shown.unfinishedSwitch, { from: "main", to: "other", differing: ["a.txt"], kept: [] });
  assert.equal((await s.post("execution-switch-resolve", { projectId: "DEMO-LOCAL-1", branch: "other" })).status, 200);
  assert.deepEqual(chosen, ["DEMO-LOCAL-1 other"]);
  assert.equal(((await s.get("/api/execution?project=DEMO-LOCAL-1")).body.result.project as ExecutionProjectModel).unfinishedSwitch, null);
});

// NEXUS-09: keeping this computer awake is off until the owner asks, and the page is told what it does not cover.
test("keeping the computer awake is opt-in, shown with its limits, and switched by the owner", async () => {
  const s = await start();
  const shown = async () => ((await s.get("/api/overview")).body.result as unknown as { keepAwake: { enabled: boolean; state: string; limits: string } }).keepAwake;
  assert.equal((await shown()).enabled, false);
  assert.match((await shown()).limits, /cannot postpone a restart/);
  assert.equal((await s.post("keep-awake", { enabled: "yes" })).status, 400);
  assert.equal((await s.post("keep-awake", { enabled: true })).status, 200);
  assert.deepEqual([(await shown()).enabled, (await shown()).state], [true, process.platform === "win32" ? "idle" : "unsupported"]);
});
