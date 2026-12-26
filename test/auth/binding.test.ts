// What is confirmed is what is performed (NEXUS-07 §9, finding R10): a confirmation names the route, the target and the
// values, and the state they act on. The server works all of that out itself, both when it asks and when it acts.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { closeRigs, operationalRig, PASSWORD, type Rig } from "./operational-rig.ts";
import { readLimits, listConnections } from "../../src/workspace/config.ts";

afterEach(closeRigs);

const signedIn = async (): Promise<Rig> => { const r = await operationalRig(); await r.signIn(); return r; };
const refusedStepUp = (r: { status: number; body: { error?: { code: string } } }) => assert.deepEqual([r.status, r.body.error?.code], [403, "STEP_UP_REQUIRED"]);
const local = (name: string) => ({ providerId: "ollama", name, method: "local", fields: { endpoint: "http://localhost:11434" } });

test("a confirmation given for some values does not approve others, and is used up by the attempt", async () => {
  const r = await signedIn();
  const before = readLimits(r.env.db).maxRunsTotal;
  const { header, summary } = await r.confirmed("limits", { maxRunsTotal: 600 });
  assert.match(summary.join("\n"), /maxRunsTotal: not set -> 600/, "the owner is told what would change, from what");
  refusedStepUp(await r.post("limits", { maxRunsTotal: 100_000 }, header));
  refusedStepUp(await r.post("limits", { maxRunsTotal: 600 }, header));
  assert.equal(readLimits(r.env.db).maxRunsTotal, before);
});

test("a confirmation is spent only on the request it was given for, even where action and target are the same", async () => {
  const r = await signedIn();
  const change = { id: "anthropic-personal", providerId: "anthropic", name: "Changed", method: "cli" };
  const remove = { id: "anthropic-personal" };
  // Both are "change a connection" of that one connection, so action and target alone would let one stand for the other.
  const saved = await r.confirmed("connection-save", change);
  refusedStepUp(await r.post("connection-remove", remove, saved.header));
  assert.ok(listConnections(r.env.db).some((c) => c.id === "anthropic-personal"), "nothing was removed");
  const removal = await r.confirmed("connection-remove", remove);
  refusedStepUp(await r.post("connection-save", change, removal.header));
  assert.ok(!listConnections(r.env.db).some((c) => c.name === "Changed"), "nothing was changed");
});

test("the refusal carries what the owner is to see: the action, the target, a digest and the values in words", async () => {
  const r = await signedIn();
  const refused = await r.post("connection-save", local("Workshop"));
  refusedStepUp(refused);
  assert.equal(refused.body.error!.action, "connection.change");
  assert.match(refused.body.error!.digest!, /^[0-9a-f]{64}$/);
  const words = refused.body.error!.summary!.join("\n");
  for (const wanted of [/Workshop/, /Ollama/, /http:\/\/localhost:11434/]) assert.match(words, wanted);
});

test("what changed after it was confirmed is not approved: the values it would replace are no longer those shown", async () => {
  const r = await signedIn();
  const stale = await r.confirmed("limits", { maxRunsTotal: 600 });
  await r.perform("limits", { maxRunsTotal: 1000 });
  refusedStepUp(await r.post("limits", { maxRunsTotal: 600 }, stale.header));
  assert.equal(readLimits(r.env.db).maxRunsTotal, 1000);
});

test("clearing a halt does not clear a later one that had not been given when it was confirmed", async () => {
  const r = await signedIn();
  await r.post("halt", { reason: "first" });
  const early = await r.confirmed("clear-halt", {});
  const other = await r.confirmed("clear-halt", {});
  assert.equal((await r.post("clear-halt", {}, other.header)).status, 200);
  await new Promise((done) => setTimeout(done, 5));
  await r.post("halt", { reason: "a new emergency" });
  refusedStepUp(await r.post("clear-halt", {}, early.header));
  assert.equal(r.env.engine.haltInfo()?.reason, "a new emergency");
});

test("one confirmation performs one request, also when it arrives several times at once", async () => {
  const r = await signedIn();
  const body = local("Once");
  const before = listConnections(r.env.db).length;
  const { header } = await r.confirmed("connection-save", body);
  const replies = await Promise.all(Array.from({ length: 5 }, () => r.post("connection-save", body, header)));
  assert.deepEqual(replies.map((x) => x.status).sort(), [200, 403, 403, 403, 403]);
  assert.equal(listConnections(r.env.db).length, before + 1);
});

test("a confirmation without the digest the server gave, or with another, fits nothing", async () => {
  const r = await signedIn();
  const body = { maxRunsTotal: 7 };
  const refused = await r.post("limits", body);
  refusedStepUp(refused);
  const { action, target } = refused.body.error!;
  for (const digest of [undefined, "0".repeat(64)]) {
    const up = await r.post("auth/step-up", { password: PASSWORD, action, target, digest });
    assert.equal(up.status, 200);
    refusedStepUp(await r.post("limits", body, { "x-nexus-step-up": up.body.result.stepUp }));
  }
  for (const digest of ["xyz", "a".repeat(63), 5, ["a".repeat(64)]]) {
    const bad = await r.post("auth/step-up", { password: PASSWORD, action, target, digest });
    assert.deepEqual([bad.status, bad.body.error?.code], [400, "INVALID_INPUT"], JSON.stringify(digest));
  }
  assert.notEqual(readLimits(r.env.db).maxRunsTotal, 7);
});

test("an export confirmation is for that project written that way", async () => {
  const r = await signedIn();
  const projectId = (await r.post("project-create", { name: "Export" })).body.result.projectId;
  const path = `/api/export?project=${projectId}&timeZone=UTC`;
  const header = await r.confirmRefused(await r.get(path));
  assert.equal((await r.get(`/api/export?project=${projectId}&timeZone=Europe%2FParis`, header)).status, 403);
  assert.equal((await r.get(path, await r.confirmRefused(await r.get(path)))).status, 200);
});

test("a confirmation for an export without screenshots does not release one with them", async () => {
  const r = await signedIn();
  const projectId = (await r.post("project-create", { name: "Pictures" })).body.result.projectId;
  const without = `/api/export?project=${projectId}`;
  const withThem = `${without}&screenshots=include`;
  assert.equal((await r.get(withThem, await r.confirmRefused(await r.get(without)))).status, 403);
  const refused = await r.get(withThem);
  assert.match((refused.body.error?.summary ?? []).join("\n"), /screenshots.*not checked or redacted/i);
  assert.equal((await r.get(withThem, await r.confirmRefused(refused))).status, 200);
});

test("what programs on this computer may do or use is confirmed value by value", async () => {
  const r = await operationalRig({ execution: true });
  await r.signIn();
  const created = { name: "Local", workspace: "new" };
  const make = await r.confirmed("project-create", created);
  assert.match((await r.confirmed("project-create", { ...created, testApp: true })).summary.join("\n"), /test application.*programs run/);
  refusedStepUp(await r.post("project-create", { ...created, name: "Another" }, make.header));
  const projectId = (await r.perform("project-create", created)).body.result.projectId;

  const role = { projectId, role: "implementer", adapter: "fixture" };
  const asked = await r.confirmed("execution-role", role);
  assert.match(asked.summary.join("\n"), /implementer of project "Local"/);
  assert.match(asked.summary.join("\n"), /adapter: simulated -> fixture/);
  refusedStepUp(await r.post("execution-role", { ...role, role: "reviewer" }, asked.header));
  const removal = await r.confirmed("execution-role", role);
  refusedStepUp(await r.post("execution-workspace", { projectId, action: "remove" }, removal.header));

  const limits = { projectId, limits: { memoryMb: 512 } };
  const use = await r.confirmed("execution-limits", limits);
  assert.match(use.summary.join("\n"), /memoryMb: not set -> 512/);
  refusedStepUp(await r.post("execution-limits", { projectId, limits: { memoryMb: 4096 } }, use.header));
  await r.perform("execution-limits", limits);
  // The settings of a level are replaced whole, so leaving one out takes it away; the words say so.
  assert.match((await r.confirmed("execution-limits", { projectId, limits: {} })).summary.join("\n"), /memoryMb: 512 -> not set/);
});

// NEXUS-07 review B, F1: only export names its project "project". Anywhere else that key picks nothing, and execution
// limits, where no project means all projects, take no key they do not read.
test("a project named under a key the route does not read neither picks a project in the words nor is accepted", async () => {
  const r = await operationalRig({ execution: true });
  await r.signIn();
  const projectId = (await r.perform("project-create", { name: "Local", workspace: "new" })).body.result.projectId;
  await r.perform("execution-limits", { limits: { memoryMb: 256 } });
  for (const stray of [{ project: projectId, limits: { memoryMb: 4096 } }, { project: projectId, limits: {} }]) {
    const asked = await r.confirmed("execution-limits", stray);
    assert.match(asked.summary.join("\n"), /for all projects/);
    const done = await r.post("execution-limits", stray, asked.header);
    assert.deepEqual([done.status, done.body.error?.code], [400, "INVALID_INPUT"]);
  }
  assert.match((await r.confirmed("execution-limits", { limits: {} })).summary.join("\n"), /memoryMb: 256 -> not set/, "the installation's limits are as they were");
});
