// NEXUS-08: connections the owner makes, over a real loopback server. Every one is NEXUS's own stand-in program; no model
// is called and the owner is the demonstration's synthetic one.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { confirmationFor } from "../../src/ui/confirmation.ts";
import type { AgentRequest } from "../../src/agents.ts";
import { ProviderService } from "../../src/runner/service.ts";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { stepUpFor } from "../../src/auth/step-up.ts";
import type { ProvidersModel, RunDetail } from "../../src/runner/model.ts";
import { unzip } from "../export/helpers.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const open = new Set<{ close(): Promise<void> }>();
const dirs = new Set<string>();
after(async () => {
  for (const s of [...open]) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await cleanupScratch();
});

async function start(dir = scratchDir()) {
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const post = async (route: string, body: unknown) => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { result: Record<string, string>; error?: { code: string; message: string } } };
  };
  const done = async (route: string, body: unknown) => {
    const r = await post(route, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`);
    return r.body.result;
  };
  const get = (path: string) => raw(server.port, "GET", path, { headers });
  const model = async (project?: string) => ((await get(`/api/providers${project ? `?project=${project}` : ""}`)).json as { result: ProvidersModel }).result;
  const s = { env, server, post, done, get, model, close: async () => { open.delete(s); await server.close(); await env.closeExecution(); env.close(); } };
  open.add(s);
  return s;
}
type Server = Awaited<ReturnType<typeof start>>;

const MINE = { name: "Mine", providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "low", tools: ["list_files", "read_file", "run_tests"] };
async function approve(s: Server, id: string): Promise<void> {
  await s.done("provider-check", { id });
  const asked = await s.done("provider-approval-request", { id, days: 7 });
  await s.done("provider-approval-confirm", { id, configuration: asked.configuration });
}

test("saving and removing a connection ask for the password again", () => {
  assert.deepEqual(stepUpFor("provider-connection-save", { id: "CONN-x" }), { action: "connection.change", target: "CONN-x" });
  assert.deepEqual(stepUpFor("provider-connection-save", {}), { action: "connection.change", target: null });
  assert.deepEqual(stepUpFor("provider-connection-remove", { id: "CONN-x" }), { action: "connection.change", target: "CONN-x" });
});

test("the owner makes a connection, approves it, runs with it, changes it and removes it, and it is all on record", async () => {
  const s = await start();
  let view = await s.model();
  assert.deepEqual(view.catalogue.providers.map((p) => [p.id, p.unavailable === null]), [["nexus-standin", true], ["claude-code", true], ["codex", false], ["ollama", false]]);
  assert.match(view.catalogue.providers.find((p) => p.id === "codex")!.unavailable!, /not found on this computer/, "what is not installed is said, and nothing can be made of it");
  assert.ok(view.connections.every((c) => !c.editable), "the two that come with NEXUS are not changed");

  const { id } = await s.done("provider-connection-save", MINE);
  view = await s.model();
  const made = view.connections.find((c) => c.id === id)!;
  assert.deepEqual([made.name, made.editable, made.readiness.ready, made.values.model, made.values.effort], ["Mine", true, false, "synthetic-model-2", "low"]);
  assert.deepEqual(made.compatibility.map((r) => [r.role, r.usable]), [["architect", true], ["implementer", false], ["reviewer", true]]);
  await approve(s, id!);

  const project = await s.done("project-create", { name: "Stand-in example (SYNTHETIC)", requirements: view.example.requirements.join("\n"), workspace: "new" });
  const projectId = project.projectId!;
  await s.done("provider-role", { projectId, role: "architect", connectionId: id });
  const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await s.done("start", { projectId, assignmentId });
  await s.done("run", { projectId, assignmentId });
  view = await s.model(projectId);
  const run = view.project!.runs[0]!;
  assert.deepEqual([run.connectionId, run.status], [id, "completed"]);
  assert.equal(view.connections.find((c) => c.id === id)!.usage.runs, 1);

  // A change needs a new approval: the one given was for what it was.
  await s.done("provider-connection-save", { ...MINE, id, tools: ["read_file"] });
  const changed = (await s.model()).connections.find((c) => c.id === id)!;
  assert.deepEqual([changed.values.tools, changed.approval, changed.readiness.ready], [["read_file"], null, false]);
  assert.ok(changed.approvals.every((a) => a.revoked), "what was approved before is taken back");
  // And back to what it was before is a change too: the old approval does not come back to life.
  await s.done("provider-connection-save", { ...MINE, id });
  assert.equal((await s.model()).connections.find((c) => c.id === id)!.approval, null);

  await s.done("provider-connection-remove", { id });
  view = await s.model(projectId);
  assert.equal(view.connections.some((c) => c.id === id), false);
  // U1 (provider UI corrections): a role whose connection was removed is unconfigured, and the model says what it had. Nothing stored is rewritten.
  assert.deepEqual([view.project!.roles.architect, view.project!.lostRoles.architect], [null, id], "the role has no connection now, and waits");
  const detail = ((await s.get(`/api/provider-run?id=${run.runId}`)).json as { result: RunDetail }).result;
  assert.equal(detail.run.connectionId, id);
  const zip = await s.get(`/api/export?project=${projectId}`);
  const evidence = JSON.parse(unzip(zip.bytes).get("evidence.json")!.toString("utf8")) as { providers: { connections: Array<{ id: string; name: string; removed: boolean; decisions: Array<{ action: string }> }> } };
  const kept = evidence.providers.connections.find((c) => c.id === id)!;
  assert.deepEqual([kept.name, kept.removed], ["Mine", true]);
  assert.ok(["save-connection", "remove-connection"].every((action) => kept.decisions.some((d) => d.action === action)));
});

test("what cannot be is refused: a vendor, the two fixed ones, an unknown id and a name already taken", async () => {
  const s = await start();
  const refused = async (route: string, body: unknown): Promise<string> => (await s.post(route, body)).body.error?.code ?? "accepted";
  assert.equal(await refused("provider-connection-save", { ...MINE, providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", acceptCharges: true }), "LIVE_NOT_AUTHORISED");
  assert.equal(await refused("provider-connection-save", { ...MINE, id: "CONN-standin" }), "CONNECTION_NOT_FOUND");
  assert.equal(await refused("provider-connection-remove", { id: "CONN-standin" }), "CONNECTION_NOT_FOUND");
  assert.equal(await refused("provider-connection-save", { ...MINE, id: "CONN-nope" }), "CONNECTION_NOT_FOUND");
  await s.done("provider-connection-save", MINE);
  assert.equal(await refused("provider-connection-save", MINE), "INVALID_INPUT");
  assert.equal((await s.model()).connections.length, 3);
});

test("the confirmation of a connection says every value of what is being saved", async () => {
  const s = await start();
  const said = confirmationFor({ engine: s.env.engine, db: s.env.db, execution: s.env.execution, providers: s.env.providers }, "provider-connection-save", MINE)!;
  const text = said.summary.join("\n");
  for (const expected of [/Add a provider connection/, /Model: synthetic-model-2\./, /Reasoning effort: low\./, /Tools it may ask NEXUS for: /, /Billing allowed: local\./, /SYNTHETIC/]) assert.match(text, expected);
});

test("the stand-in's program is given the step's time limit, not a ceiling of its own", { timeout: 180_000 }, async () => {
  // The engine that puts the limit on the context is another stream's; it is put there here.
  const route = ProviderService.prototype.route;
  ProviderService.prototype.route = function (this: ProviderService, agents) {
    return route.call(this, agents).map((a) => ({ ...a, run: (req: AgentRequest) => a.run({ ...req, context: { ...req.context, timeLimitMs: 900_000 } as AgentRequest["context"] }) }));
  };
  try {
    const s = await start();
    const given: Array<number | null> = [];
    const supervisor = s.env.execution!.supervisor;
    const spawn = supervisor.start.bind(supervisor);
    supervisor.start = (spec) => {
      if (spec.args.some((a) => a.includes("synthetic-provider.ts"))) given.push(spec.timeoutMs);
      return spawn(spec);
    };
    const { id } = await s.done("provider-connection-save", MINE);
    await approve(s, id!);
    given.length = 0; // the check before the approval ran the stand-in too
    const view = await s.model();
    const { projectId } = await s.done("project-create", { name: "Stand-in example (SYNTHETIC)", requirements: view.example.requirements.join("\n"), workspace: "new" });
    await s.done("provider-role", { projectId, role: "architect", connectionId: id });
    const { assignmentId } = await s.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
    await s.done("start", { projectId, assignmentId });
    await s.done("run", { projectId, assignmentId });
    assert.equal((await s.model(projectId)).project!.runs[0]!.status, "completed");
    assert.deepEqual(given, [900_000]);
    await s.close();
  } finally { ProviderService.prototype.route = route; }
});
