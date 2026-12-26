// SYNTHETIC: the provider infrastructure as the product uses it, over a real loopback server. The provider is NEXUS's own
// stand-in program; no model is called and the owner is the demonstration's synthetic one.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stopWorkspace } from "../../src/ui/shutdown.ts";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer, type UiServer } from "../../src/ui/server.ts";
import { setupProvider } from "../../src/ui/setup-inputs.ts";
import { STATE_MEANINGS } from "../../src/runner/service.ts";
import type { ProvidersModel, RunDetail } from "../../src/runner/model.ts";
import type { AssignmentModel, Overview } from "../../src/ui/model.ts";
import { unzip } from "../export/helpers.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

interface Started { env: DemoEnv; server: UiServer; close(): Promise<void> }
const open = new Set<Started>();
const dirs = new Set<string>();
after(async () => {
  for (const s of [...open]) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await cleanupScratch();
});

/** The fields these tests read from the answer to a change, whichever route gave it. What is read is typed by `read`. */
interface Result { projectId: string; assignmentId: string; waiting: string; configuration: string; approvalId: string; outcome: string }
interface Json { ok: boolean; result: Result; error?: { code: string; message: string } }

async function start(opts: { dir?: string; providers?: boolean } = {}) {
  const dir = opts.dir ?? scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: opts.providers ?? true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const get = async (path: string) => { const r = await raw(server.port, "GET", path, { headers }); return { ...r, body: r.json as Json }; };
  const post = async (route: string, body: unknown) => { const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) }); return { status: r.status, body: r.json as Json }; };
  /** A request that has to succeed; its result. */
  const done = async (route: string, body: unknown) => {
    const r = await post(route, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`);
    return r.body.result;
  };
  const s = {
    dir, env, server, get, post, done,
    close: async (): Promise<void> => { open.delete(s); await server.close(); await env.closeExecution(); env.close(); },
  };
  open.add(s);
  return s;
}
type Server = Awaited<ReturnType<typeof start>>;

/** The owner approves the assignment's open request. Through the engine, so that nothing is dispatched: these tests run each step themselves (the page's route dispatches it: workflow-corrections.test.ts). */
async function answer(s: Server, projectId: string, assignmentId: string): Promise<void> {
  const r = s.env.engine.approvals.openRequest(projectId, assignmentId)!;
  const binding = { requestId: r.id, projectId, assignmentId, requirementsDigest: r.requirementsSnapshotDigest, candidateId: r.candidateId, requestedDecision: r.requestedDecision };
  const first = s.env.engine.approvals.submitDecision(s.env.credential, { ...binding, verdict: "approve" });
  if (first.outcome === "awaiting_confirmation") s.env.engine.approvals.confirmDecision(s.env.credential, { ...binding, token: first.confirmationToken });
}

const read = async <T>(s: Server, path: string): Promise<T> => (await s.get(path)).body.result as unknown as T;
const providers = (s: Server, projectId?: string): Promise<ProvidersModel> => read<ProvidersModel>(s, `/api/providers${projectId ? `?project=${projectId}` : ""}`);

/** The stand-in's example project, its three roles set to stand-in connections. */
async function standInProject(s: Server): Promise<string> {
  const { example } = await providers(s);
  const made = await s.done("project-create", { name: example.name, requirements: example.requirements.join("\n"), workspace: "new" });
  for (const [role, connectionId] of [["architect", "CONN-standin-check"], ["implementer", "CONN-standin"], ["reviewer", "CONN-standin-check"]]) {
    await s.done("provider-role", { projectId: made.projectId, role, connectionId });
  }
  return made.projectId;
}
async function approve(s: Server, id: string): Promise<string> {
  await s.done("provider-check", { id });
  const asked = await s.done("provider-approval-request", { id, days: 7 });
  return (await s.done("provider-approval-confirm", { id, configuration: asked.configuration })).approvalId;
}
const runsOf = (s: Server, projectId: string, assignmentId: string): number => (s.env.engine.history(projectId, assignmentId)!.runs.length);
const state = (s: Server, projectId: string, assignmentId: string): string => s.env.engine.get(projectId, assignmentId)!.state;

test("providers are off unless asked for: nothing is made, the routes answer as absent and the button stays hidden", async () => {
  const s = await start({ providers: false });
  assert.equal(s.env.providers, undefined);
  assert.equal(existsSync(join(s.dir, "providers.db")), false);
  assert.equal((await s.get("/api/providers")).status, 404);
  assert.equal((await s.get("/api/provider-run?id=RUN-1")).status, 404);
  for (const route of ["provider-check", "provider-approval-request", "provider-approval-confirm", "provider-approval-revoke", "provider-role"]) {
    const r = await s.post(route, { id: "CONN-standin", projectId: "DEMO-LOCAL-1", role: "reviewer", connectionId: "CONN-standin", days: 7 });
    assert.equal(r.body.error?.code, "PROVIDERS_DISABLED", route);
  }
  assert.match((await s.get("/")).text, /<button type="button" id="nav-provider-runs" class="side-item" hidden/);
});

test("with providers the button is there, and both need local execution", async () => {
  const s = await start();
  assert.match((await s.get("/")).text, /<button type="button" id="nav-provider-runs" class="side-item" title/);
  assert.equal((await s.get("/providers-runs.js")).status, 200);
  await assert.rejects(createDemoEnv({ dir: scratchDir(), delayMs: 0, providers: true }), { code: "INVALID_INPUT" });
  await assert.rejects(createUiServer({ engine: s.env.engine, db: s.env.db, credential: s.env.credential, port: 0, providers: s.env.providers, requireAccessKey: true }), { code: "INVALID_INPUT" });
});

test("the launcher takes --providers only together with --execution", () => {
  const main = fileURLToPath(new URL("../../src/ui/main.ts", import.meta.url));
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", main, "--providers"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /--providers needs --execution/);
});

// The observation was made where NEXUS was developed, which is not where someone else reads this.
test("what 'experimentally verified' means does not say it was observed on the reader's computer", () => {
  assert.doesNotMatch(STATE_MEANINGS["experimentally-verified"], /this computer/);
  assert.match(STATE_MEANINGS["experimentally-verified"], /on the computer NEXUS was developed on/);
});

test("before the owner has done anything each connection says what is missing, what to do, who can, and what still works", async () => {
  const s = await start();
  const model = await providers(s);
  assert.equal(model.enabled, true);
  assert.match(model.note, /SYNTHETIC/);
  assert.deepEqual(model.states.map((x) => x.state), ["supported", "documented", "experimentally-verified", "simulated", "unavailable", "unauthorized"]);
  assert.deepEqual(model.matrix.map((r) => r.provider), ["anthropic", "openai", "google", "github-copilot", "ollama"]);
  assert.ok(model.matrix.every((r) => Object.values(r.capabilities).every((c) => c.state !== "supported")));
  assert.deepEqual(model.connections.map((c) => c.id), ["CONN-standin", "CONN-standin-check"]);
  for (const c of model.connections) {
    assert.equal(c.synthetic, true);
    assert.equal(c.readiness.ready, false);
    assert.equal(c.approval, null);
    const unmet = c.readiness.steps.filter((x) => !x.passed);
    assert.deepEqual(unmet.map((x) => x.gate), ["authentication", "model", "tool-mediation", "billing", "owner-approval"]);
    for (const step of unmet) assert.ok(step.detail && step.next && step.who, step.gate);
    assert.ok(c.usable.length > 0);
  }
  assert.equal(model.project, null);
});

test("the owner takes a project through the whole workflow with stand-in connections, and it is all on record", async () => {
  const s = await start();
  const projectId = await standInProject(s);
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await s.done("start", { projectId, assignmentId });

  // Not ready: nothing is started and no attempt is used up.
  const held = await s.done("run", { projectId, assignmentId });
  assert.match(held.waiting, /provider connection "[^"]+" is not ready/);
  assert.equal(state(s, projectId, assignmentId), "ARCHITECTURE_ASSESSMENT");
  assert.equal(runsOf(s, projectId, assignmentId), 0);
  let view = await providers(s, projectId);
  assert.deepEqual(view.project!.roles, { architect: "CONN-standin-check", implementer: "CONN-standin", reviewer: "CONN-standin-check" });
  assert.match(view.connections[0]!.usable.join(" "), /Implementer of "Stand-in example \(SYNTHETIC\)" does not run/);

  await approve(s, "CONN-standin-check");
  await approve(s, "CONN-standin");
  view = await providers(s, projectId);
  for (const c of view.connections) assert.deepEqual([c.readiness.ready, c.approval !== null, c.pending], [true, true, null], c.id);
  assert.deepEqual(view.connections[0]!.usedBy, [{ projectId, project: "Stand-in example (SYNTHETIC)", role: "implementer" }]);

  // The step held above goes on by itself once the connections are ready.
  await s.env.scheduler.idle();
  assert.equal(state(s, projectId, assignmentId), "REQUIREMENTS_APPROVAL");
  await answer(s, projectId, assignmentId);
  await s.done("run", { projectId, assignmentId });
  assert.equal(state(s, projectId, assignmentId), "AWAITING_OWNER_APPROVAL", s.env.engine.get(projectId, assignmentId)!.blockReason ?? "");
  await answer(s, projectId, assignmentId);
  assert.equal(state(s, projectId, assignmentId), "ACCEPTED");

  view = await providers(s, projectId);
  const runs = view.project!.runs;
  assert.deepEqual(runs.map((r) => r.step).reverse(), ["ARCHITECTURE_ASSESSMENT", "IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"], "newest first");
  assert.ok(runs.every((r) => r.status === "completed" && r.connectionId.startsWith("CONN-standin")));
  assert.equal(view.project!.usage.runs, 9);
  assert.ok(view.project!.usage.inputTokens > 0 && view.project!.usage.outputTokens > 0);

  const built = runs.find((r) => r.step === "IMPLEMENTATION")!;
  const detail = await read<RunDetail>(s, `/api/provider-run?id=${built.runId}`);
  assert.ok(detail.calls.some((c) => c.tool === "write_file" && c.outcome === "done"));
  assert.deepEqual(detail.tokenEvents.map((e) => e.type), ["issued", "revoked"]);
  // What the program ran inside is on the run's record (NEXUS-08).
  const heldBy = process.platform === "win32" ? "windows-job" : "none";
  assert.equal(detail.boundary?.os, heldBy, detail.boundary?.detail);
  assert.equal((await s.get("/api/provider-run?id=RUN-nope")).status, 404);

  // The engine's own record of a run names what really did it, not the team's demonstration model.
  const assignment = await read<{ panels: { implementer: { runs: Array<{ config: unknown }> } } }>(s, `/api/assignment?project=${projectId}&id=${assignmentId}`);
  assert.deepEqual(assignment.panels.implementer.runs[0]!.config, { providerName: "NEXUS stand-in (SYNTHETIC)", connectionName: "Stand-in, build and check", modelName: "synthetic-model-1", effortLabel: null });

  // The execution panel does not claim that its adapter is what runs.
  const execution = await read<{ project: { roles: { implementer: { reason: string } } } }>(s, `/api/execution?project=${projectId}`);
  assert.match(execution.project.roles.implementer.reason, /SYNTHETIC provider connection "Stand-in, build and check"/);

  // Evidence.
  const zip = await s.get(`/api/export?project=${projectId}`);
  assert.equal(zip.status, 200);
  const files = unzip(zip.bytes);
  const evidence = JSON.parse(files.get("evidence.json")!.toString("utf8"));
  assert.equal(evidence.providers.runs.length, 9);
  assert.ok(evidence.providers.runs[1].calls.some((c: { tool: string }) => c.tool === "write_file"));
  assert.ok(evidence.providers.runs[1].tokenEvents.length === 2);
  assert.ok(evidence.providers.runs.every((r: { boundary?: { os: string } }) => r.boundary?.os === heldBy));
  // What the package says of the stand-in agrees with what its runs record.
  const limitations = evidence.knownLimitations.join(" ");
  assert.match(limitations, /on Windows, where that could be set up, by a job that stops its writes and limits its memory, processor time and processes/);
  assert.match(limitations, /The operating system did not restrict its reading of files or its network/);
  assert.doesNotMatch(limitations, /permission model, not by the operating system/);
  assert.deepEqual(evidence.providers.connections.map((c: { id: string }) => c.id).sort(), ["CONN-standin", "CONN-standin-check"]);
  assert.equal(evidence.providers.connections[0].approvals[0].assurance, "synthetic");
  assert.equal(evidence.providers.usage.runs, 9);
  const text = `${files.get("evidence.json")!.toString("utf8")}${files.get("report.html")!.toString("utf8")}`;
  assert.match(files.get("report.html")!.toString("utf8"), /Provider runs/);
  assert.ok(!text.includes(s.server.token) && !text.includes(s.env.credential) && !text.includes("ui-synthetic-owner"));
  assert.ok(!text.includes(s.dir) && !text.includes(s.dir.replaceAll("\\", "/")), "no folder of this computer");
});

test("a role set to a connection is not shown as the team's demonstration model", async () => {
  const s = await start();
  const projectId = await standInProject(s);
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  const team = async () => (await read<Overview>(s, "/api/overview")).projects.find((p) => p.id === projectId)!.team.implementer;
  const agent = async () => (await read<AssignmentModel>(s, `/api/assignment?project=${projectId}&id=${assignmentId}`)).panels.implementer.agent!;

  const set = await team();
  assert.deepEqual([set.providerName, set.connectionName, set.modelName, set.effortLabel], ["NEXUS stand-in (SYNTHETIC)", "Stand-in, build and check", "synthetic-model-1", null]);
  // The team's own choice is untouched: it is what applies again when the connection is taken off.
  assert.deepEqual([set.providerId, set.modelId], ["anthropic", "claude-sonnet"]);
  const panel = await agent();
  assert.deepEqual([panel.displayName, panel.label, panel.config!.providerName], ["synthetic-model-1", "synthetic-model-1 / simulated", "NEXUS stand-in (SYNTHETIC)"]);

  await s.done("provider-role", { projectId, role: "implementer", connectionId: null });
  assert.notEqual((await team()).providerName, "NEXUS stand-in (SYNTHETIC)");
  assert.notEqual((await agent()).displayName, "synthetic-model-1");
});

test("an approval taken back holds the next run, and a halt refuses a check", async () => {
  const s = await start();
  const projectId = await standInProject(s);
  await approve(s, "CONN-standin-check");
  const approvalId = await approve(s, "CONN-standin");
  await s.done("provider-approval-revoke", { id: "CONN-standin-check", approvalId: (await providers(s)).connections[1]!.approval!.id });
  assert.ok(approvalId);
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await s.done("start", { projectId, assignmentId });
  assert.match((await s.done("run", { projectId, assignmentId })).waiting, /not ready/);
  assert.equal(runsOf(s, projectId, assignmentId), 0);
  const view = await providers(s);
  assert.equal(view.connections[1]!.approval, null);
  assert.equal(view.connections[1]!.approvals[0]!.revoked, true);
  assert.ok(view.connections[1]!.decisions.some((d) => d.action === "revoke-approval" && d.outcome === "accepted"));

  await s.done("halt", { reason: "test" });
  assert.equal((await s.post("provider-check", { id: "CONN-standin" })).body.error?.code, "HALTED");
});

test("a Reviewer on the stand-in reviews another Implementer's candidate: no security event, and a change made since is still caught", async () => {
  const s = await start();
  const { example } = await providers(s);
  const { projectId } = await s.done("project-create", { name: example.name, requirements: example.requirements.join("\n"), workspace: "new" });
  await s.done("provider-role", { projectId, role: "reviewer", connectionId: "CONN-standin-check" }); // the others keep their adapters
  await approve(s, "CONN-standin-check");
  const planned = async (): Promise<string> => {
    const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
    await s.done("start", { projectId, assignmentId });
    await s.done("run", { projectId, assignmentId });
    await answer(s, projectId, assignmentId);
    return assignmentId;
  };
  const events = (id: string): string[] => s.env.engine.history(projectId, id)!.securityEvents.map((e) => e.type);
  const reviews = (id: string) => s.env.providers!.store.runs({ projectId, assignmentId: id });

  const untouched = await planned();
  await s.done("run", { projectId, assignmentId: untouched });
  assert.deepEqual(events(untouched), [], s.env.engine.get(projectId, untouched)!.blockReason ?? "");
  assert.ok(reviews(untouched).length > 0);
  assert.deepEqual(reviews(untouched).filter((r) => r.status !== "completed").map((r) => r.code), []);

  const touched = await planned();
  await s.env.engine.step(projectId, touched); // the other Implementer's run
  await s.env.engine.step(projectId, touched); // the Architect's instructions to the Reviewer
  writeFileSync(join(s.env.execution!.host.workspaceOf(projectId)!, "added-behind-nexus.txt"), "x");
  await s.env.engine.step(projectId, touched);
  assert.deepEqual(reviews(touched).map((r) => r.code), ["CANDIDATE_CHANGED"]);
  assert.deepEqual(events(touched), ["PROVIDER_CANDIDATE_CHANGED"]);
});

// Review C recheck: each mixed pair chose paths the other one's plan did not allow.
for (const role of ["architect", "implementer"] as const) test(`with only the ${role} on the stand-in, the implementation is within the plan and is accepted`, async () => {
  const s = await start();
  const { example } = await providers(s);
  const { projectId } = await s.done("project-create", { name: example.name, requirements: example.requirements.join("\n"), workspace: "new" });
  await s.done("provider-role", { projectId, role, connectionId: "CONN-standin" });
  await approve(s, "CONN-standin");
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await s.done("start", { projectId, assignmentId });
  await s.done("run", { projectId, assignmentId });
  await answer(s, projectId, assignmentId);
  await s.done("step", { projectId, assignmentId });
  const h = s.env.engine.history(projectId, assignmentId)!;
  assert.deepEqual(h.securityEvents.map((e) => e.type), [], h.assignment.blockReason ?? "");
  assert.equal(h.assignment.state, "VERIFICATION_BRIEFING", h.assignment.blockReason ?? "");
});

test("what cannot be is refused: unknown connections and roles, no workspace, a wrong configuration", async () => {
  const s = await start();
  assert.equal((await s.post("provider-check", { id: "CONN-nope" })).status, 404);
  assert.equal((await s.post("provider-approval-request", { id: "CONN-standin", days: 0 })).status, 400);
  assert.equal((await s.post("provider-approval-request", { id: "CONN-standin", days: 32 })).status, 400);
  await s.done("provider-approval-request", { id: "CONN-standin", days: 1 });
  const wrong = await s.post("provider-approval-confirm", { id: "CONN-standin", configuration: "0".repeat(64) });
  assert.equal(wrong.body.error?.code, "CONFIRMATION_INVALID");
  assert.equal((await s.post("provider-role", { projectId: "DEMO-LOCAL-1", role: "owner", connectionId: "CONN-standin" })).status, 400);
  assert.equal((await s.post("provider-role", { projectId: "DEMO-LOCAL-1", role: "reviewer", connectionId: "CONN-nope" })).status, 404);
  assert.equal((await s.post("provider-role", { projectId: "DEMO-1", role: "reviewer", connectionId: "CONN-standin" })).body.error?.code, "WORKSPACE_REQUIRED");
  // Taking the workspace away takes the connections from its roles, as it takes the other execution settings.
  const made = await s.done("project-create", { name: "Unplanned", requirements: "A thing.", workspace: "new" });
  await s.done("provider-role", { projectId: made.projectId, role: "reviewer", connectionId: "CONN-standin" });
  await s.done("execution-workspace", { projectId: made.projectId, action: "remove" });
  assert.equal((await providers(s, made.projectId)).project!.roles.reviewer, null);
});

test("started again without providers, a role set to a connection waits: it does not fall back to another agent", async () => {
  const first = await start();
  const projectId = await standInProject(first);
  const { assignmentId } = await first.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await first.done("start", { projectId, assignmentId });
  await first.close();
  const s = await start({ dir: first.dir, providers: false });
  const r = await s.done("run", { projectId, assignmentId });
  assert.match(r.waiting, /providers are switched off/);
  assert.equal(runsOf(s, projectId, assignmentId), 0);
});

test("a run left unfinished is marked interrupted at the next start, and a package without providers says what it lacks", async () => {
  const first = await start();
  const projectId = await standInProject(first);
  await approve(first, "CONN-standin-check");
  const { assignmentId } = await first.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await first.done("start", { projectId, assignmentId });
  await first.done("run", { projectId, assignmentId });
  first.env.providers!.store.beginRun({ runId: "RUN-left", projectId, assignmentId, sessionId: "SESS-left", role: "architect", step: "ARCHITECTURE_ASSESSMENT", connectionId: "CONN-standin", configuration: "c" });
  await first.close();

  const without = await start({ dir: first.dir, providers: false });
  const pack = unzip((await without.get(`/api/export?project=${projectId}`)).bytes);
  const model = JSON.parse(pack.get("evidence.json")!.toString("utf8"));
  assert.equal(model.providers, null);
  assert.ok(model.missing.some((m: { item: string; reason: string }) => m.item === "provider records" && /switched off/.test(m.reason)));
  await without.close();

  const s = await start({ dir: first.dir });
  assert.equal(s.env.providers!.store.run("RUN-left")!.status, "interrupted");
});

// Review C recheck, N1, with the product itself and a process that really ends during the run.
test("after NEXUS ended during an Implementer run, the owner's own file is asked about and charged to nobody", async () => {
  const dir = scratchDir();
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../fixtures/provider-crash-child.ts", import.meta.url)), dir], { encoding: "utf8", timeout: 90_000 });
  assert.ok(child.stdout, child.stderr);
  const { projectId, assignmentId } = JSON.parse(child.stdout) as { projectId: string; assignmentId: string };
  const s = await start({ dir });
  const history = () => s.env.engine.history(projectId, assignmentId)!;
  assert.equal(state(s, projectId, assignmentId), "INTERRUPTED");
  writeFileSync(join(s.env.execution!.host.workspaceOf(projectId)!, "NOTES.md"), "added while NEXUS was not running\n");
  assert.ok(history().runs.some((r) => r.step === "IMPLEMENTATION" && r.status === "interrupted"), "the Implementer's run was the one in flight");
  await answer(s, projectId, assignmentId);
  await s.done("run", { projectId, assignmentId });
  assert.equal(state(s, projectId, assignmentId), "BLOCKED", history().assignment.blockReason ?? "");
  assert.match(history().assignment.blockReason!, /UNSETTLED_CHANGES: .*NOTES\.md/);
  assert.deepEqual(history().securityEvents, []);

  await answer(s, projectId, assignmentId); // retry: the file is kept
  await s.done("run", { projectId, assignmentId });
  assert.deepEqual(history().securityEvents, []);
  assert.ok(history().runs.some((r) => r.step === "IMPLEMENTATION" && r.status === "completed"), history().assignment.blockReason ?? state(s, projectId, assignmentId));
});

test("the emergency halt stops a stand-in run that is in flight, and the record says it was cancelled", async () => {
  const s = await start();
  const projectId = await standInProject(s);
  await approve(s, "CONN-standin-check");
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await s.done("start", { projectId, assignmentId });
  await s.done("run", { projectId, assignmentId, detach: true });
  const store = s.env.providers!.store;
  const deadline = Date.now() + 20_000;
  while (!store.runs({ projectId }).some((r) => r.status === "running")) {
    assert.ok(Date.now() < deadline, "the run never started");
    await new Promise((r) => setTimeout(r, 2));
  }
  await s.done("halt", { reason: "test" });
  while (store.runs({ projectId }).some((r) => r.status === "running") || s.env.execution!.host.activeSessions({ projectId }).length > 0) {
    assert.ok(Date.now() < deadline, "the run did not end");
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(store.runs({ projectId }).map((r) => r.status), ["cancelled"]);
  assert.equal(state(s, projectId, assignmentId), "HALTED");
  assert.deepEqual(s.env.execution!.host.activeSessions({ projectId }), []);
});


// Review D, D-3, on the provider path: the record a clean stop leaves of a stand-in run, and what the next start makes of it.
test("a clean stop during a stand-in Implementer run leaves it interrupted, and the step can be made again", async () => {
  const s = await start();
  const projectId = await standInProject(s);
  await approve(s, "CONN-standin-check");
  await approve(s, "CONN-standin");
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await s.done("start", { projectId, assignmentId });
  await s.done("run", { projectId, assignmentId });
  await answer(s, projectId, assignmentId);
  await s.done("run", { projectId, assignmentId, detach: true });
  const deadline = Date.now() + 20_000;
  while (!s.env.providers!.store.runs({ projectId }).some((r) => r.role === "implementer" && r.status === "running")) {
    assert.ok(Date.now() < deadline, "the run never started");
    await new Promise((r) => setTimeout(r, 2));
  }
  open.delete(s); // closed here as the launcher closes it
  // A stop with more to close takes longer, and the answer of the stopped run then arrives while the record is still open.
  const closeExecution = async (): Promise<void> => {
    await s.env.closeExecution();
    while (s.env.providers!.store.runs({ projectId }).some((r) => r.status === "running")) {
      assert.ok(Date.now() < deadline, "the run did not end");
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 200)); // for the engine to take the answer, if it would
  };
  const env = { engine: s.env.engine, scheduler: s.env.scheduler, closeExecution, close: () => s.env.close() };
  await stopWorkspace({ env, server: s.server, instance: { release() {} } });

  const next = await start({ dir: s.dir });
  const history = () => next.env.engine.history(projectId, assignmentId)!;
  const implementations = () => history().runs.filter((r) => r.step === "IMPLEMENTATION");
  assert.equal(history().assignment.state, "INTERRUPTED", history().assignment.blockReason ?? "");
  assert.deepEqual(implementations().map((r) => [r.status, r.output]), [["interrupted", null]]);
  assert.ok(next.env.providers!.store.runs({ projectId }).every((r) => r.status !== "running"));
  assert.deepEqual(history().securityEvents, []);

  await answer(next, projectId, assignmentId);
  await next.done("run", { projectId, assignmentId });
  assert.deepEqual(history().securityEvents, []);
  assert.ok(implementations().some((r) => r.status === "completed"), `${history().assignment.state}: ${history().assignment.blockReason ?? ""}`);
});

test("the emergency halt stops a connection check in flight: no program of it is left, and nothing of it is recorded", async () => {
  const s = await start();
  const supervisor = s.env.execution!.supervisor;
  const checkPrograms = () => supervisor.list().filter((p) => p.owner.projectId === "connection-check");
  const checking = s.post("provider-check", { id: "CONN-standin" });
  const deadline = Date.now() + 20_000;
  while (checkPrograms().length === 0) {
    assert.ok(Date.now() < deadline, "the check never started");
    await new Promise((r) => setTimeout(r, 1));
  }
  await s.done("halt", { reason: "test" });
  assert.deepEqual(checkPrograms(), [], "a provider program is still running after the halt returned");
  assert.equal((await checking).body.error?.code, "HALTED");
  assert.deepEqual((await providers(s)).connections[0]!.readiness.steps.filter((x) => x.gate === "model").map((x) => x.passed), [false]);
  await s.done("clear-halt", {});
  await s.done("provider-check", { id: "CONN-standin" });
  assert.deepEqual((await providers(s)).connections[0]!.readiness.steps.filter((x) => x.gate === "model").map((x) => x.passed), [true], "a later check is not held back");
});

test("--fresh discards the provider record with the rest of the demonstration", async () => {
  const first = await start();
  await approve(first, "CONN-standin");
  await first.close();
  // What a run that was cut off would leave behind.
  mkdirSync(join(first.dir, "provider", "RUN-left"), { recursive: true });
  const env = await createDemoEnv({ dir: first.dir, fresh: true, delayMs: 0, execution: true, providers: true });
  try {
    assert.deepEqual(env.providers!.store.approvals("CONN-standin"), []);
    assert.equal(existsSync(join(first.dir, "provider", "RUN-left")), false);
  } finally { await env.closeExecution(); env.close(); }
});

test("the setup guide is told what the provider service says of each connection, and asks again each time", async () => {
  const s = await start();
  const probes = {
    rights: async () => ({ state: "not-elevated" as const, integrity: "medium" as const }),
    folders: async () => ({ state: "unknown" as const, others: [], reason: "not looked at here" }),
    browser: async () => ({ available: false, backend: "managed", source: null, path: null, version: null, versionFrom: null, integrity: "not checked" as const, publisher: "not checked" as const, detail: "not looked at here" }),
  };
  const setup = await setupProvider({ mode: "demonstration", execution: s.env.execution, providers: s.env.providers, probes });
  const shown = () => setup().sections.find((x) => x.id === "providers")!.items;
  assert.deepEqual(shown().map((i) => [i.label, i.state]), [["Stand-in, build and check", "unavailable"], ["Stand-in, read and check only", "unavailable"]]);
  assert.match(shown()[0]!.detail, /^SYNTHETIC.*checks are not met.*your approval/);
  assert.match(shown()[0]!.action ?? "", /Open Providers to see what is missing/);
  await approve(s, "CONN-standin");
  assert.deepEqual(shown().map((i) => i.state), ["ready", "unavailable"]);
  assert.match(shown()[0]!.detail, /^SYNTHETIC.*No model is called\.$/);
});

// NEXUS-10: what AUTO decides is what the stand-in program is started with, and it is on record.
test("a connection with reasoning settings is given the effort chosen for the task, within the owner's ceiling", async () => {
  const s = await start();
  const projectId = await standInProject(s);
  const { id } = (await s.done("provider-connection-save", { name: "With reasoning", providerId: "nexus-standin", modelId: "synthetic-model-2", tools: ["list_files", "read_file"] })) as unknown as { id: string };
  await s.done("provider-role", { projectId, role: "architect", connectionId: id });
  const given: string[] = [];
  const supervisor = s.env.execution!.supervisor;
  const real = supervisor.start.bind(supervisor);
  supervisor.start = (...args: Parameters<typeof real>) => {
    const at = args[0].args.indexOf("--effort");
    if (args[0].args.includes("--model")) given.push(at < 0 ? "none" : args[0].args[at + 1]!);
    return real(...args);
  };
  await approve(s, id);
  assert.deepEqual(given.splice(0), ["low"]); // the check is administrative work

  await s.done("effort-settings", { projectId, ceiling: "low" });
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await s.done("start", { projectId, assignmentId });
  await s.done("run", { projectId, assignmentId });
  assert.equal(state(s, projectId, assignmentId), "REQUIREMENTS_APPROVAL", s.env.engine.get(projectId, assignmentId)!.blockReason ?? "");
  assert.deepEqual(given, ["low"]);

  const runs = (await providers(s, projectId)).project!.runs;
  const detail = await read<RunDetail>(s, `/api/provider-run?id=${runs[0]!.runId}`);
  assert.deepEqual([detail.effort?.mode, detail.effort?.applied, detail.effort?.wanted, detail.effort?.via, detail.effort?.observed], ["auto", "low", "medium", "program", null]);
  assert.match(detail.effort!.rationale.join(" "), /project ceiling: low/);

  const overview = await read<Overview>(s, "/api/overview");
  const shown = overview.projects.find((p) => p.id === projectId)!.effort;
  assert.equal(shown.settings.ceiling, "low");
  assert.deepEqual([shown.history[0]!.runId, shown.history[0]!.applied], [runs[0]!.runId, "low"]);
  assert.ok((shown.history[0]!.usage?.inputTokens ?? 0) > 0, "the usage the program reported stands beside the choice");

  // The evidence package holds the decision with the run.
  const zip = await s.get(`/api/export?project=${projectId}`);
  const evidence = JSON.parse(unzip(zip.bytes).get("evidence.json")!.toString("utf8"));
  assert.equal(evidence.providers.runs[0].effort.applied, "low");
});

test("effort settings and approvals are checked, and belong to a project's own assignment", async () => {
  const s = await start();
  const projectId = await standInProject(s);
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  assert.equal((await s.post("effort-settings", { projectId, ceiling: "ultra" })).body.error?.code, "INVALID_INPUT");
  assert.equal((await s.post("effort-settings", { projectId: "P-none", economy: true })).status === 200, false);
  assert.equal((await s.post("effort-escalate", { projectId, assignmentId: "A-none", level: "xhigh" })).status === 200, false);
  await s.done("effort-escalate", { projectId, assignmentId, level: "xhigh" });
  const shown = async () => (await read<Overview>(s, "/api/overview")).projects.find((p) => p.id === projectId)!.effort;
  assert.deepEqual((await shown()).grants.map((g) => [g.assignmentId, g.level]), [[assignmentId, "xhigh"]]);
  await s.done("effort-escalate", { projectId, assignmentId, level: null });
  assert.deepEqual((await shown()).grants, []);
});
