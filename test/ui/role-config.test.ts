// Direct role configuration: the role's own dialog, rendered into a fake DOM and posting to the real routes of a real server, and where NEXUS
// looks for a vendor's program. SYNTHETIC: a demonstration's owner and stand-ins; no vendor program is started and no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { stepUpFor } from "../../src/auth/step-up.ts";
import { findProgram, installFolders } from "../../src/runner/native-launcher.ts";
import { providerRole } from "../../src/runner/service.ts";
import type { ProvidersModel } from "../../src/runner/model.ts";
import { installFakeDom, byClass, byTag, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { providerRunsSheet } from "../../ui/public/providers-runs.js";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

installFakeDom();
const open: Array<() => Promise<void>> = [];
after(async () => { for (const close of open) await close(); await cleanupScratch(); });

async function start() {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  open.push(async () => { await server.close(); await env.closeExecution(); env.close(); rmSync(dir, { recursive: true, force: true }); });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const post = async (route: string, body: unknown) => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { result: Record<string, unknown>; error?: { code: string; message: string } } };
  };
  const done = async (route: string, body: unknown) => {
    const r = await post(route, body);
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`);
    return r.body.result;
  };
  const model = async (project?: string) => ((await raw(server.port, "GET", `/api/providers${project ? `?project=${project}` : ""}`, { headers })).json as { result: ProvidersModel }).result;
  const service = env.providers!;
  const project = async (name: string): Promise<string> => (await done("project-create", { name, requirements: "greet(name) returns a greeting.", workspace: "new" })).projectId as string;
  const roleOf = (projectId: string, role: "architect" | "implementer" | "reviewer") => providerRole(env.db, projectId, role);
  const saved = (id: string) => service.store.savedConnection(id)!;
  return { env, service, post, done, model, project, roleOf, saved };
}
type World = Awaited<ReturnType<typeof start>>;

const button = (nodes: unknown, name: string): FakeElement => {
  const found = byTag(nodes, "button").find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
  assert.ok(found, `button ${name}; have ${byTag(nodes, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent).join(" | ")}`);
  return found;
};

/** The dialog of one role, as the panel's button opens it. */
function dialog(w: World, projectId: string, role: string) {
  const posts: Array<[string, Record<string, unknown>]> = [];
  let closed = 0;
  let pending: Array<Promise<unknown>> = [];
  const build = providerRunsSheet((path: string) => { const p = w.model(new URL(path, "http://nexus.invalid").searchParams.get("project") ?? undefined); pending.push(p); return p; }, "role");
  const ui = {
    draft: { project: projectId, role }, projectId, preferences: { mode: "normal" }, redraw: () => {}, show: () => {}, close: () => { closed += 1; },
    post: (path: string, body: Record<string, unknown>) => { posts.push([path, body]); const p = w.done(path.replace("/api/", ""), body); pending.push(p); return p; },
  } as never;
  const settle = async () => {
    build(ui);
    while (pending.length) { const all = pending; pending = []; await Promise.all(all); await new Promise((r) => setImmediate(r)); }
    return build(ui);
  };
  /** Opens one of the three lists and picks the entry whose words match. */
  const pick = async (list: "Provider" | "Model" | "Reasoning effort", words: RegExp) => {
    const { body } = await settle();
    const box = byClass(body, "picker").find((p) => byClass(p, "picker-list")[0]!.getAttribute("aria-label") === list)!;
    const item = byClass(box, "picker-option").find((o) => words.test(textOf(o)));
    assert.ok(item, `${list} ${words}: ${textOf(byClass(box, "picker-option"))}`);
    item.click();
  };
  const press = async (name: string) => { button((await settle()).body, name).click(); await settle(); };
  return { posts, settle, pick, press, closed: () => closed };
}

async function choose(d: ReturnType<typeof dialog>, provider: RegExp, model: RegExp, effort?: RegExp): Promise<void> {
  await d.pick("Provider", provider);
  await d.pick("Model", model);
  if (effort) await d.pick("Reasoning effort", effort);
}
const ACCEPT = "I accept that it uses my subscription's allowance";

test("the dialog is one role's: what it has now, then provider, model and effort, with no connection to name or choose", async () => {
  const w = await start();
  const projectId = await w.project("Dialogs");
  for (const [role, title] of [["architect", "Architect"], ["implementer", "Implementer"], ["reviewer", "Reviewer"]] as const) {
    const { title: shown, body } = await dialog(w, projectId, role).settle();
    assert.equal(shown, `${title} configuration`);
    assert.match(textOf(body), /Not configured: nothing runs for this role/);
    assert.deepEqual(byClass(body, "picker-list").map((l) => l.getAttribute("aria-label")), ["Provider", "Model", "Reasoning effort"]);
    assert.equal(byTag(body, "input").length, 0, "no name to type");
    assert.doesNotMatch(textOf(body), /Your connections|Make a connection/);
    assert.ok(button(body, "Save") && button(body, "Cancel"));
  }
});

test("the chosen model is the one saved, stored and shown: no other stands in for it (no program is invoked here)", async () => {
  const w = await start();
  const projectId = await w.project("Models");
  for (const [words, id] of [[/Claude Sonnet \(the current one\)/, "sonnet"], [/claude-sonnet-5-6/, "claude-sonnet-5-6"], [/Claude Opus \(the current one\)/, "opus"]] as const) {
    const d = dialog(w, projectId, "implementer");
    await choose(d, /Claude Code/, words, /medium/);
    await d.press(ACCEPT);
    await d.press("Save");
    const connectionId = w.roleOf(projectId, "implementer")!;
    const { connection } = w.saved(connectionId);
    assert.deepEqual([connection.model, connection.effort, connection.adapterId], [id, "medium", "claude-code"]);
    assert.equal((await w.model(projectId)).connections.find((c) => c.id === connectionId)!.values.model, id);
    assert.match(textOf((await dialog(w, projectId, "implementer").settle()).body), new RegExp(`Now .*${id}`), "the dialog opens on what is in effect");
  }
});

test("a model the list does not hold stays when only the effort is changed, and its charges still have to be accepted", async () => {
  const w = await start();
  const projectId = await w.project("Unlisted");
  const body = { projectId, role: "implementer", providerId: "claude-code", acceptCharges: true };
  // One typed by hand, and one that was in the list when it was saved and no longer is (written as an earlier version would have).
  const first = (await w.done("provider-role-configure", { ...body, modelId: "claude-typed-by-hand", customModel: true, effort: "low" })).connectionId as string;
  for (const model of ["claude-typed-by-hand", "claude-withdrawn-4"]) {
    const held = w.saved(w.roleOf(projectId, "implementer")!);
    w.service.store.saveConnection({ ...held, connection: { ...held.connection, model } });
    const d = dialog(w, projectId, "implementer");
    await d.pick("Reasoning effort", /high/);
    await d.press(ACCEPT);
    await d.press("Save");
    const { connection } = w.saved(w.roleOf(projectId, "implementer")!);
    assert.deepEqual([connection.model, connection.effort], [model, "high"]);
    await w.done("provider-role-configure", { ...body, modelId: model, effort: "low" });
  }
  assert.notEqual(w.roleOf(projectId, "implementer"), first);

  const refused = async (more: Record<string, unknown>, why: RegExp) => {
    const r = await w.post("provider-role-configure", { ...body, ...more });
    assert.match(r.body.error?.message ?? "", why, JSON.stringify(r.body));
  };
  await refused({ modelId: "claude-withdrawn-4", effort: "medium", acceptCharges: false }, /accept the charges/);
  await refused({ modelId: "claude-never-saved" }, /no such model/);
  // Another provider does not inherit it.
  await refused({ providerId: "nexus-standin", modelId: "claude-withdrawn-4" }, /no such model/);
});

test("Cancel changes nothing", async () => {
  const w = await start();
  const projectId = await w.project("Cancel");
  const before = w.service.store.savedConnections().length;
  const d = dialog(w, projectId, "reviewer");
  await choose(d, /NEXUS stand-in/, /synthetic-model-2/, /low/);
  await d.press("Cancel");
  assert.equal(d.closed(), 1);
  assert.deepEqual(d.posts, []);
  assert.equal(w.roleOf(projectId, "reviewer"), null);
  assert.equal(w.service.store.savedConnections().length, before);
});

test("each role gets its own connection; a change to one touches no other role or project, and no connection made by hand", async () => {
  const w = await start();
  const one = await w.project("One");
  const two = await w.project("Two");
  const mine = (await w.done("provider-connection-save", { name: "Shared by hand", providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "low", tools: ["list_files", "read_file"], limits: { maxCostUsdEstimate: 9 } })).id as string;
  for (const [projectId, role] of [[one, "architect"], [one, "reviewer"], [two, "architect"]] as const) await w.done("provider-role", { projectId, role, connectionId: mine });
  const before = JSON.stringify(w.saved(mine));

  const d = dialog(w, one, "architect");
  await d.pick("Reasoning effort", /high/);
  await d.press("Save");
  const made = w.roleOf(one, "architect")!;
  assert.notEqual(made, mine);
  assert.equal(JSON.stringify(w.saved(mine)), before, "the hand-made connection is as it was");
  assert.deepEqual([w.roleOf(one, "reviewer"), w.roleOf(two, "architect")], [mine, mine]);
  const { connection, name } = w.saved(made);
  assert.deepEqual([connection.effort, connection.tools, connection.limits], ["high", ["list_files", "read_file"], { maxCostUsdEstimate: 9 }], "rights and limits are carried over");
  assert.equal(name, "One - Architect");

  // The same choice again is no change: nothing is saved, and what was consented to stays.
  await w.done("provider-check", { id: made });
  const same = await w.done("provider-role-configure", { projectId: one, role: "architect", providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "high" });
  assert.deepEqual(same, { connectionId: made, changed: false });

  // A further change makes another; the one NEXUS made and nothing uses is retired, with its record kept.
  await w.done("provider-role-configure", { projectId: one, role: "architect", providerId: "nexus-standin", modelId: "synthetic-model-1" });
  assert.equal((await w.model(one)).connections.some((c) => c.id === made), false);
  assert.equal(w.saved(made).connection.effort, "high", "what it was is still on record");
});

test("a role change needs new consent and ends what was asked to run in that project only; renewed consent revives nothing", async () => {
  const w = await start();
  const one = await w.project("One");
  const two = await w.project("Two");
  const asked = (id: string) => w.env.engine.stopGeneration(id);
  const configure = async (projectId: string, modelId: string) => (await w.done("provider-role-configure", { projectId, role: "architect", providerId: "nexus-standin", modelId })).connectionId as string;
  await configure(two, "synthetic-model-1");
  const first = await configure(one, "synthetic-model-1");
  const approve = async (id: string) => {
    await w.done("provider-check", { id });
    const a = await w.done("provider-approval-request", { id, days: 7 });
    await w.done("provider-approval-confirm", { id, configuration: a.configuration });
  };
  await approve(first);
  const [was, other] = [asked(one), asked(two)];
  const second = await configure(one, "synthetic-model-2");
  assert.notEqual(asked(one), was);
  assert.equal(asked(two), other);
  const view = (await w.model(one)).connections.find((c) => c.id === second)!;
  assert.deepEqual([view.approval, view.readiness.ready], [null, false]);
  const after = asked(one);
  await approve(second);
  assert.equal(asked(one), after, "consenting raises nothing back");
  // Choosing a saved connection by hand for a role that had one is the same kind of change.
  await w.done("provider-role", { projectId: one, role: "architect", connectionId: "CONN-standin" });
  assert.notEqual(asked(one), after);
});

test("two roles that share a total cost limit cannot be given an allowance each: the change is refused and says why", async () => {
  const w = await start();
  const projectId = await w.project("Shared");
  const limited = { name: "One allowance", providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "low", tools: ["list_files", "read_file"], limits: { maxTotalCostUsdEstimate: 9 } };
  const shared = (await w.done("provider-connection-save", limited)).id as string;
  for (const role of ["architect", "reviewer"]) await w.done("provider-role", { projectId, role, connectionId: shared });
  const count = w.service.store.savedConnections().length;
  const refused = async (role: string, why: RegExp) => {
    const r = await w.post("provider-role-configure", { projectId, role, providerId: "nexus-standin", modelId: "synthetic-model-1" });
    assert.equal(r.body.error?.code, "LIMIT_REACHED", JSON.stringify(r.body));
    assert.match(r.body.error!.message, why);
    assert.equal(w.service.store.savedConnections().length, count, "nothing is made");
  };
  await refused("architect", /shared with the Reviewer of "Shared"/);
  await refused("reviewer", /shared with the Architect of "Shared"/);
  assert.deepEqual([w.roleOf(projectId, "architect"), w.roleOf(projectId, "reviewer")], [shared, shared]);

  // Even with one role left on it, a connection made by hand stays usable with its limit: the limit is not copied.
  const free = (await w.done("provider-connection-save", { ...limited, name: "No total", limits: {} })).id as string;
  await w.done("provider-role", { projectId, role: "reviewer", connectionId: free });
  await assert.rejects(w.done("provider-role-configure", { projectId, role: "architect", providerId: "nexus-standin", modelId: "synthetic-model-1" }), /connection you made/);
});

test("a limit on a connection NEXUS made moves with its one role, less what was spent, and not while a run is in progress or once it is shared", async () => {
  const w = await start();
  const projectId = await w.project("Moved");
  const configure = (modelId: string) => w.post("provider-role-configure", { projectId, role: "architect", providerId: "nexus-standin", modelId });
  const made = (await configure("synthetic-model-2")).body.result.connectionId as string;
  // The owner puts a total limit on it under Providers.
  const { connection, name } = w.saved(made);
  await w.done("provider-connection-save", { id: made, name, providerId: "nexus-standin", modelId: connection.model, tools: connection.tools, limits: { maxTotalCostUsdEstimate: 9 } });

  const store = w.service.store;
  const ids = { runId: "RUN-limit", projectId, assignmentId: "A-1", sessionId: "S-1", role: "architect" as const, step: "plan", connectionId: made, configuration: "c" };
  store.beginRun(ids);
  assert.match((await configure("synthetic-model-1")).body.error!.message, /in progress/);
  store.noteUsage(ids.runId, { inputTokens: 1, outputTokens: 1, costUsdEstimate: 2.5 });
  store.finishRun(ids.runId, { status: "completed", code: "OK", reason: "", turns: 1, usage: { reports: 1, inputTokens: 1, outputTokens: 1, costUsdEstimate: 2.5 } });

  await w.done("provider-role", { projectId, role: "reviewer", connectionId: made });
  assert.match((await configure("synthetic-model-1")).body.error!.message, /shared with the Reviewer/);
  const free = (await w.done("provider-connection-save", { name: "Free", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["read_file"] })).id as string;
  await w.done("provider-role", { projectId, role: "reviewer", connectionId: free });

  const next = (await configure("synthetic-model-1")).body.result.connectionId as string;
  assert.equal(w.saved(next).connection.limits?.maxTotalCostUsdEstimate, 6.5);
  assert.equal((await w.model(projectId)).connections.some((c) => c.id === made), false, "the old record is retired, so the allowance exists once");
});

test("a change to the connection a role uses ends what was asked to run in that project; a new name alone does not", async () => {
  const w = await start();
  const one = await w.project("One");
  const two = await w.project("Two");
  const save = async (name: string, more: Record<string, unknown> = {}) => (await w.done("provider-connection-save", { name, providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["read_file"], ...more })).id as string;
  const [first, second] = [await save("First"), await save("Second")];
  for (const projectId of [one, two]) await w.done("provider-role", { projectId, role: "architect", connectionId: first });
  const asked = (id: string) => w.env.engine.stopGeneration(id);
  let [was, other] = [asked(one), asked(two)];
  await w.done("provider-role", { projectId: one, role: "architect", connectionId: first });
  assert.equal(asked(one), was, "the same connection again is no change");
  await save("First, renamed", { id: first });
  assert.deepEqual([asked(one), asked(two)], [was, other], "a new name is no change");
  await w.done("provider-role", { projectId: one, role: "architect", connectionId: second });
  assert.notEqual(asked(one), was);
  assert.equal(asked(two), other, "another project is untouched");
});

test("what cannot be used is refused and nothing is made", async () => {
  const w = await start();
  const projectId = await w.project("Refused");
  const before = w.service.store.savedConnections().length;
  for (const [body, why] of [
    [{ providerId: "codex", modelId: "default" }, /not found on this computer/],
    [{ providerId: "nexus-standin", modelId: "no-such-model" }, /no such model/],
    [{ providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "enormous" }, /no reasoning setting/],
    [{ providerId: "claude-code", modelId: "sonnet" }, /accept the charges/],
    [{ providerId: "nothing", modelId: "x" }, /no such provider/],
    [{ providerId: "claude-code" }, /choose a model/],
  ] as const) {
    const r = await w.post("provider-role-configure", { projectId, role: "implementer", ...body });
    assert.notEqual(r.status, 200, JSON.stringify(body));
    assert.match(r.body.error!.message, why);
  }
  assert.equal(w.service.store.savedConnections().length, before);
  assert.equal(w.roleOf(projectId, "implementer"), null);
  assert.deepEqual(stepUpFor("provider-role-configure", { projectId }), { action: "connection.change", target: projectId });
  assert.deepEqual(stepUpFor("provider-program-location", { providerId: "codex" }), { action: "connection.change", target: "codex" });
});

test("a run made before a role changed still says exactly what ran it", async () => {
  const w = await start();
  const projectId = await w.project("History");
  const made = (await w.done("provider-role-configure", { projectId, role: "architect", providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "low" })).connectionId as string;
  await w.done("provider-check", { id: made });
  const a = await w.done("provider-approval-request", { id: made, days: 7 });
  await w.done("provider-approval-confirm", { id: made, configuration: a.configuration });
  const { assignmentId } = await w.done("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
  await w.done("start", { projectId, assignmentId });
  await w.done("run", { projectId, assignmentId });
  const run = (await w.model(projectId)).project!.runs[0]!;
  assert.equal(run.connectionId, made);
  await w.done("provider-role-configure", { projectId, role: "architect", providerId: "nexus-standin", modelId: "synthetic-model-1" });
  const kept = (await w.model(projectId)).project!.runs[0]!;
  assert.deepEqual([kept.connectionId, kept.configuration], [made, run.configuration]);
  assert.equal(w.saved(made).connection.model, "synthetic-model-2");
  assert.equal(w.service.originOf(kept), "synthetic");
});

test("a program is found on the PATH, then where its installer puts it, or exactly where the owner said", () => {
  const dir = scratchDir();
  const exe = process.platform === "win32" ? "codex.exe" : "codex";
  const put = (...parts: string[]): string => { mkdirSync(join(dir, ...parts), { recursive: true }); const f = join(dir, ...parts, exe); writeFileSync(f, "MZ synthetic"); return f; };
  const env = { PATH: join(dir, "empty"), LOCALAPPDATA: join(dir, "local"), USERPROFILE: join(dir, "home") };
  const workspace = join(dir, "project");
  assert.throws(() => findProgram(env, workspace, "codex"), /was not found/);
  const current = put("home", ".codex", "packages", "standalone", "current", "bin");
  assert.equal(findProgram(env, workspace, "codex"), current);
  const visible = put("local", "Programs", "OpenAI", "Codex", "bin");
  assert.equal(findProgram(env, workspace, "codex"), visible);
  const onPath = put("tools");
  assert.equal(findProgram({ ...env, PATH: join(dir, "tools") }, workspace, "codex"), onPath);
  const named = put("elsewhere");
  assert.equal(findProgram(env, workspace, "codex", named), named);
  assert.throws(() => findProgram(env, workspace, "codex", join(dir, "gone", exe)), /cannot be used/, "no other program stands in for the one named");
  assert.throws(() => findProgram(env, workspace, "codex", put("project")), /inside the project folder/);
  assert.equal(installFolders({}, "claude").length, 0);
});

test("only a fully qualified location is accepted: not one that depends on the current drive or folder", { skip: process.platform !== "win32" }, async () => {
  const w = await start();
  const dir = scratchDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "claude.exe");
  writeFileSync(file, "MZ");
  const rooted = file.slice(2);
  const [drive, rest] = [file.slice(0, 2), relative(process.cwd(), file)];
  for (const path of [rooted, rooted.replaceAll("\\", "/"), `${drive}${rest}`, rest, `\\\\?\\${file}`, "\\\\server"]) {
    const r = await w.post("provider-program-location", { providerId: "claude-code", path });
    assert.match(r.body.error?.message ?? "", /full path/, path);
    assert.equal(w.service.programLocation("claude-code"), null, path);
    // One already on record is not run, and nothing else is run in its place.
    assert.throws(() => findProgram({ PATH: dir }, "E:\\elsewhere", "claude", path), /cannot be used/, path);
  }
  await w.done("provider-program-location", { providerId: "claude-code", path: file });
  assert.equal(w.service.programLocation("claude-code"), file);
});

test("the owner's location is checked before it is kept, and changing it takes back consent to that provider's connections", async () => {
  const w = await start();
  const projectId = await w.project("Located");
  const made = (await w.done("provider-role-configure", { projectId, role: "implementer", providerId: "claude-code", modelId: "sonnet", acceptCharges: true })).connectionId as string;
  const dir = scratchDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  writeFileSync(file, "MZ synthetic");
  for (const path of ["claude.exe", join(dir, "other.exe"), join(dir, "missing", "claude.exe")]) {
    assert.notEqual((await w.post("provider-program-location", { providerId: "claude-code", path })).status, 200, path);
  }
  assert.notEqual((await w.post("provider-program-location", { providerId: "ollama", path: file })).status, 200);
  const before = w.env.engine.stopGeneration(projectId);
  await w.done("provider-program-location", { providerId: "claude-code", path: `"${file}"` });
  assert.equal(w.service.programLocation("claude-code"), file);
  assert.notEqual(w.env.engine.stopGeneration(projectId), before);
  assert.ok((await w.model(projectId)).connections.find((c) => c.id === made)!.decisions.some((d) => d.action === "withdraw-consent"));
  await w.done("provider-program-location", { providerId: "claude-code", path: "" });
  assert.equal(w.service.programLocation("claude-code"), null);
});
