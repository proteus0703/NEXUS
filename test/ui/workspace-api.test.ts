// The workspace API (NEXUS-04A) over real HTTP on loopback: projects, controls, approvals, configuration and limits.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { moneyPatch } from "../../ui/public/sheets.js";
import { cleanupScratch, startHarness, type Harness, type Reply } from "./harness.ts";
import type { ApiOk, AssignmentModel, ConfigPayload, Overview, ProjectSummary } from "../../src/ui/model.ts";

after(cleanupScratch);

const result = <T>(r: Reply): T => { assert.equal(r.status, 200, r.text); return (r.json as ApiOk<T>).result; };
const code = (r: Reply): string => (r.json as { error?: { code?: string } }).error?.code ?? "";
const overview = async (h: Harness) => result<Overview>(await h.get("/api/overview"));
const project = async (h: Harness, id: string): Promise<ProjectSummary> => (await overview(h)).projects.find((p) => p.id === id)!;
const config = async (h: Harness) => result<ConfigPayload>(await h.get("/api/config"));
const model = async (h: Harness, p: string, a: string) => result<AssignmentModel>(await h.get(`/api/assignment?project=${p}&id=${a}`));
const post = async <T = Record<string, unknown>>(h: Harness, route: string, body: unknown) => result<T>(await h.post(`/api/${route}`, body));
const idle = (h: Harness) => h.env.scheduler.idle();

test("projects carry a status, their team and their own pending decisions", async () => {
  const h = await startHarness();
  const o = await overview(h);
  const one = o.projects.find((p) => p.id === "DEMO-1")!, two = o.projects.find((p) => p.id === "DEMO-2")!;
  assert.deepEqual([one.status, one.pending, two.status, two.pending], ["waiting", 3, "idle", 0]);
  // The default reviewer was "Claude Fable" until NEXUS-08 (D9: nothing chargeable is selected by default).
  assert.deepEqual([one.team.architect.modelName, one.team.implementer.modelName, one.team.reviewer.modelName], ["ChatGPT Codex", "Claude Sonnet", "Claude Opus"]);
  assert.deepEqual(o.pending.map((p) => [p.projectId, p.assignmentId, p.role]), [["DEMO-1", "A-1", "architect"], ["DEMO-1", "A-2", "architect"], ["DEMO-1", "A-4", "implementer"]]);
  assert.ok(o.pending.every((p) => p.projectName.length > 0 && p.impact.length > 0 && p.createdAt.length > 0));
});

test("the configuration payload lists providers, connections and presets and no credential", async () => {
  const h = await startHarness();
  const r = await h.get("/api/config");
  const c = result<ConfigPayload>(r);
  assert.equal(c.providers.length, 10);
  assert.ok(c.connections.length >= 6 && c.presets.length >= 5);
  assert.ok(!r.text.includes(h.env.credential), "the owner credential never reaches the browser");
  assert.doesNotMatch(r.text, /apiKey|password|secretValue/);
});

test("projects can be created, renamed and archived, and nothing is deleted", async () => {
  const h = await startHarness();
  const made = await post<{ projectId: string }>(h, "project-create", { name: "Search service", requirements: "Finds items by name.\nHandles an empty query." });
  let p = await project(h, made.projectId);
  assert.deepEqual([p.name, p.status, p.assignments.length], ["Search service", "idle", 0]);
  await post(h, "project-rename", { projectId: made.projectId, name: "Search" });
  assert.equal((await project(h, made.projectId)).name, "Search");
  await post(h, "assignments", { projectId: made.projectId, title: "First" });
  await post(h, "project-archive", { projectId: made.projectId, archived: true });
  p = await project(h, made.projectId);
  assert.deepEqual([p.archived, p.assignments.length], [true, 1]);
  assert.equal(code(await h.post("/api/assignments", { projectId: made.projectId, title: "Second" })), "PROJECT_ARCHIVED");
  assert.equal(code(await h.post("/api/project-archive", { projectId: "DEMO-1", archived: true })), "DECISIONS_PENDING");
  assert.equal(code(await h.post("/api/project-create", { name: "" })), "INVALID_INPUT");
});

test("a new project can take a preset, and applying another later affects only later runs", async () => {
  const h = await startHarness();
  const presets = (await config(h)).presets;
  const local = presets.find((p) => p.name === "Local AI Team")!, anthropic = presets.find((p) => p.name === "Anthropic Team")!;
  const { projectId } = await post<{ projectId: string }>(h, "project-create", { name: "Local only", presetId: local.id });
  assert.equal((await project(h, projectId)).presetName, "Local AI Team");
  await post(h, "assignments", { projectId, title: "Work" });
  await post(h, "start", { projectId, assignmentId: "A-1" });
  await post(h, "run", { projectId, assignmentId: "A-1" });
  await post(h, "preset-apply", { projectId, presetId: anthropic.id });
  const m = await model(h, projectId, "A-1");
  assert.equal(m.panels.architect.runs[0]!.config!.providerName, "Ollama", "the finished run keeps what it ran with");
  assert.equal(m.panels.architect.agent!.config!.providerName, "Anthropic", "later runs use the new team");
});

test("the three roles can be configured freely, from any provider, and refusals change nothing", async () => {
  const h = await startHarness();
  const local = { providerId: "ollama", connectionId: "ollama-local", modelId: "qwen-coder", effort: null };
  await post(h, "team", { projectId: "DEMO-2", team: { architect: local, implementer: local, reviewer: local } });
  assert.equal((await project(h, "DEMO-2")).team.reviewer.providerName, "Ollama");
  const bad = { ...local, effort: "high" };
  assert.equal(code(await h.post("/api/team", { projectId: "DEMO-2", team: { architect: bad, implementer: local, reviewer: local } })), "INVALID_INPUT");
  assert.equal((await project(h, "DEMO-2")).team.architect.effort, null);
});

test("connections are tested, saved and removed only as simulations, and a key is never accepted", async () => {
  const h = await startHarness();
  const base = { providerId: "google", name: "Google - demo", method: "api-key", outcome: "success" };
  assert.equal((await post<{ connection: { status: string } }>(h, "connection-test", base)).connection.status, "connected");
  assert.equal(code(await h.post("/api/connection-save", { ...base, apiKey: "demo" })), "INVALID_INPUT");
  const saved = await post<{ connection: { id: string } }>(h, "connection-save", base);
  assert.ok((await config(h)).connections.some((c) => c.id === saved.connection.id));
  await post(h, "connection-remove", { id: "anthropic-personal" });
  assert.match((await project(h, "DEMO-1")).team.implementer.problem ?? "", /no longer exists/);
});

test("continue starts a project's ready work and returns at once; other projects keep their own state", async () => {
  const h = await startHarness();
  const started = await post<{ started: string[] }>(h, "project-continue", { projectId: "DEMO-2" });
  assert.deepEqual(started.started, ["A-1"]);
  await idle(h);
  const o = await overview(h);
  assert.equal(o.projects.find((p) => p.id === "DEMO-2")!.status, "waiting");
  assert.equal(o.projects.find((p) => p.id === "DEMO-1")!.pending, 3);
  assert.equal(o.pending.length, 4);
});

test("project pause and halt are separate from other projects and from the global controls", async () => {
  const h = await startHarness();
  await post(h, "project-pause", { projectId: "DEMO-2" });
  assert.equal((await project(h, "DEMO-2")).status, "paused");
  assert.equal(code(await h.post("/api/step", { projectId: "DEMO-2", assignmentId: "A-1" })), "PROJECT_PAUSED");
  assert.equal((await model(h, "DEMO-2", "A-1")).panels.control.controls.start, false);
  await post(h, "project-halt", { projectId: "DEMO-1" });
  assert.equal((await project(h, "DEMO-1")).status, "halted");
  const after = await model(h, "DEMO-1", "A-1");
  assert.equal(after.panels.control.approval!.stage, "decision", "the decision is still there, and unanswered");
  await post(h, "halt", { reason: "stop all" });
  assert.equal(code(await h.post("/api/resume-all", {})), "HALTED");
  await post(h, "clear-halt", {});
  assert.equal((await project(h, "DEMO-1")).status, "halted", "a project halt survives clearing the global halt");
  await post(h, "project-clear-halt", { projectId: "DEMO-1" });
  assert.equal((await project(h, "DEMO-1")).status, "waiting");
});

test("a decision is bound to its own project: the same assignment id elsewhere is refused", async () => {
  const h = await startHarness();
  await post(h, "project-continue", { projectId: "DEMO-2" });
  await idle(h);
  const other = (await model(h, "DEMO-2", "A-1")).panels.control.approval!;
  const crossed = { ...other.binding, projectId: "DEMO-1" };
  const reply = await h.post("/api/decision", { ...crossed, verdict: "approve" });
  assert.notEqual(reply.status, 200);
  assert.equal((await overview(h)).pending.length, 4, "nothing was decided");
});

test("limits are stored and hold back runs with a reason", async () => {
  const h = await startHarness();
  await post(h, "limits", { maxRunsTotal: 0 });
  await post(h, "project-continue", { projectId: "DEMO-2" });
  await idle(h);
  assert.match((await project(h, "DEMO-2")).note ?? "", /workspace run limit/);
  await post(h, "project-settings", { projectId: "DEMO-2", maxRuns: 3 });
  assert.equal((await project(h, "DEMO-2")).settings.maxRuns, 3);
  assert.equal((await config(h)).limits.maxRunsTotal, 0);
});

// NEXUS-09C (R-B2): a project has a money limit of its own, separate from the simulated units.
test("a project's money limit is set, kept while other limits change, refused when it is no amount, and removed", async () => {
  const h = await startHarness();
  const settings = async () => (await project(h, "DEMO-2")).settings;
  assert.equal((await settings()).budgetUsd, undefined);
  await post(h, "project-settings", { projectId: "DEMO-2", budgetUsd: 2.5 });
  await post(h, "project-settings", { projectId: "DEMO-2", maxRuns: 7 });
  assert.deepEqual([(await settings()).budgetUsd, (await settings()).maxRuns], [2.5, 7]);
  for (const bad of [-1, "2", "abc", 1e12]) assert.equal(code(await h.post("/api/project-settings", { projectId: "DEMO-2", budgetUsd: bad })), "INVALID_INPUT", String(bad));
  assert.equal((await settings()).budgetUsd, 2.5);
  await post(h, "project-settings", { projectId: "DEMO-2", budgetUsd: null });
  assert.equal((await settings()).budgetUsd, undefined);
});

test("the project sheet sends the money limit only when it was changed, and never turns a typing mistake into none", () => {
  assert.deepEqual(moneyPatch("", undefined), {});
  assert.deepEqual(moneyPatch("2.5", 2.5), {});
  assert.deepEqual(moneyPatch(undefined, 2.5), {});
  assert.deepEqual(moneyPatch(" 3 ", 2.5), { budgetUsd: 3 });
  assert.deepEqual(moneyPatch("", 2.5), { budgetUsd: null });
  assert.deepEqual(moneyPatch("3,5", undefined), { budgetUsd: "3,5" });
});

test("the new routes carry the same protection as the old ones", async () => {
  const h = await startHarness();
  for (const route of ["project-create", "project-halt", "connection-save", "team", "limits", "pause-all"]) {
    assert.equal((await h.post(`/api/${route}`, {}, { "x-nexus-ui-token": null })).status, 403, route);
    assert.equal((await h.get(`/api/${route}`)).status, 405, route);
  }
});

test("one role can be repaired while another is still unavailable", async () => {
  const h = await startHarness();
  await post(h, "connection-remove", { id: "openai-personal" });
  await post(h, "connection-remove", { id: "anthropic-personal" });
  const fixed = { providerId: "ollama", connectionId: "ollama-local", modelId: "qwen-coder", effort: null };
  await post(h, "team", { projectId: "DEMO-1", role: "architect", config: fixed });
  const p = await project(h, "DEMO-1");
  assert.deepEqual([p.team.architect.providerName, p.team.architect.problem], ["Ollama", null]);
  assert.ok(p.team.implementer.problem, "the other role is untouched");
  assert.equal(code(await h.post("/api/team", { projectId: "DEMO-1", role: "owner", config: fixed })), "INVALID_INPUT");
});

const SECRETISH = "sk-proj-abcdefghijklmnop1234";

test("text shaped like a credential is stored through no route, and never stops a halt", async () => {
  const h = await startHarness();
  for (const [route, body] of [
    ["project-create", { name: SECRETISH }],
    ["project-create", { name: "Notes", requirements: `Use ${SECRETISH} to call it.` }],
    ["project-rename", { projectId: "DEMO-2", name: SECRETISH }],
    ["assignments", { projectId: "DEMO-2", title: `try ${SECRETISH}` }],
  ] as const) assert.equal(code(await h.post(`/api/${route}`, body)), "INVALID_INPUT", `${route} ${JSON.stringify(body)}`);
  assert.equal((await overview(h)).projects.length, 2);
  await post(h, "project-halt", { projectId: "DEMO-2", reason: SECRETISH });
  await post(h, "halt", { reason: SECRETISH });
  const after = await h.get("/api/overview");
  assert.ok(!after.text.includes(SECRETISH));
  assert.equal(result<Overview>(after).halted !== null, true);
});

test("a project whose preset cannot be used is not created at all", async () => {
  const h = await startHarness();
  const local = (await config(h)).presets.find((p) => p.name === "Local AI Team")!;
  await post(h, "connection-remove", { id: "ollama-local" });
  assert.equal(code(await h.post("/api/project-create", { name: "Half made", presetId: local.id })), "INVALID_INPUT");
  assert.deepEqual((await overview(h)).projects.map((p) => p.id), ["DEMO-1", "DEMO-2"]);
});
