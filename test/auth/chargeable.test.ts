// NEXUS-08 D9: nothing chargeable is selected by default; a chargeable model is the owner's explicit, recorded decision;
// no decision makes live execution possible. Synthetic password, simulated agents, a fresh folder under var/operational.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { closeRigs, operationalRig, type Rig } from "./operational-rig.ts";
import { openDb } from "../../src/db.ts";
import { chargeable, modelById, PROVIDERS } from "../../src/workspace/catalogue.ts";
import { chargeableChoices, DEFAULT_TEAM, listConnections, giveDefaultTeam, readTeam, ROLES, saveConnection, saveTeam, writeJson } from "../../src/workspace/config.ts";
import { admit, runHooks } from "../../src/workspace/limits.ts";
import { providerHooks, type ProviderService } from "../../src/runner/service.ts";
import { buildConfig, teamViews } from "../../src/ui/projects.ts";

afterEach(closeRigs);

const fable = { providerId: "anthropic", connectionId: "anthropic-personal", modelId: "claude-fable", effort: "high" };
const sonnet = { providerId: "anthropic", connectionId: "anthropic-personal", modelId: "claude-sonnet", effort: "medium" };

test("charged by use, paid credits and unknown billing are chargeable; a subscription and a local model are not", () => {
  assert.deepEqual((["usage", "credits", "unknown", "subscription", "local"] as const).map(chargeable), [true, true, true, false, false]);
  assert.ok(PROVIDERS.some((p) => p.models.some((m) => chargeable(m.billing))));
});

test("the default team selects nothing chargeable", () => {
  for (const role of ROLES) {
    const model = modelById(DEFAULT_TEAM[role].providerId, DEFAULT_TEAM[role].modelId)!;
    assert.equal(chargeable(model.billing), false, `${role}: ${model.name}`);
  }
  // A project that never had a team saved keeps what it has always used; a new one is given the default.
  const db = openDb(":memory:");
  assert.deepEqual(ROLES.map((r) => readTeam(db, "P-1").team[r].effort), ["medium", "medium", "high"]);
  giveDefaultTeam(db, "P-2");
  assert.deepEqual(readTeam(db, "P-2").team, DEFAULT_TEAM);
  for (const role of ROLES) assert.equal(chargeable(modelById(readTeam(db, "P-1").team[role].providerId, readTeam(db, "P-1").team[role].modelId)!.billing), false);
});

async function signedIn(): Promise<{ r: Rig; projectId: string }> {
  const r = await operationalRig();
  await r.signIn();
  return { r, projectId: (await r.post("project-create", { name: "Costs" })).body.result.projectId };
}

test("choosing a chargeable model says what it means, and records the owner's decision", async () => {
  const { r, projectId } = await signedIn();
  assert.deepEqual(chargeableChoices(r.env.db, projectId), [], "nothing chargeable to decide about");
  const change = { projectId, role: "reviewer", config: fable };
  const asked = await r.confirmed("team", change);
  const words = asked.summary.join("\n");
  assert.match(words, /reviewer: Claude Fable.*paid credits/);
  assert.match(words, /is chargeable/);
  assert.match(words, /records your decision/);
  assert.match(words, /live execution stays refused/);
  assert.equal((await r.post("team", change, asked.header)).status, 200);
  const [choice, ...rest] = chargeableChoices(r.env.db, projectId);
  assert.equal(rest.length, 0);
  assert.deepEqual([choice!.role, choice!.modelName, choice!.decided?.by, choice!.decided?.assurance], ["reviewer", "Claude Fable", choice!.decided?.by, "authenticated"]);
  assert.ok(choice!.decided?.at && choice!.decided.by);
  await r.perform("team", { projectId, role: "reviewer", config: sonnet });
  assert.deepEqual(chargeableChoices(r.env.db, projectId), []);
});

test("a chargeable model that no decision was recorded for says so", async () => {
  const { r, projectId } = await signedIn();
  saveTeam(r.env.db, projectId, { architect: sonnet, implementer: sonnet, reviewer: fable }); // as an earlier version would have
  assert.deepEqual(chargeableChoices(r.env.db, projectId).map((c) => [c.role, c.decided]), [["reviewer", null]]);
});

// NEXUS-08: what pays decides. A model that a subscription covers costs money when an API key pays for it.
test("a model on an API-key connection is chargeable, said to be charged by use, and needs the owner's decision", async () => {
  const { r, projectId } = await signedIn();
  const api = saveConnection(r.env.db, { providerId: "anthropic", name: "Development API", method: "api-key" });
  const opus = { providerId: "anthropic", connectionId: api.id, modelId: "claude-opus", effort: "high" };

  saveTeam(r.env.db, projectId, { architect: sonnet, implementer: sonnet, reviewer: opus }); // no decision was made
  assert.deepEqual(chargeableChoices(r.env.db, projectId).map((c) => [c.role, c.billing, c.decided]), [["reviewer", "usage", null]]);
  const view = teamViews(r.env.db, projectId, listConnections(r.env.db));
  assert.equal(view.reviewer.billing, "usage");
  assert.match(view.reviewer.cost ?? "", /Chargeable \(usage billed\)\. No decision of yours is recorded/);
  assert.equal(view.architect.cost, null, "the same provider's model on the subscription's connection is not");
  const offered = buildConfig(r.env.db).connections;
  assert.equal(offered.find((c) => c.id === api.id)!.billing["claude-opus"], "usage", "the choices say it before it is made");
  assert.equal(offered.find((c) => c.id === "anthropic-personal")!.billing["claude-opus"], "subscription");

  await r.perform("team", { projectId, role: "reviewer", config: sonnet });
  const change = { projectId, role: "reviewer", config: opus };
  const asked = await r.confirmed("team", change);
  const words = asked.summary.join("\n");
  assert.match(words, /reviewer: Claude Opus.*on "Development API" \(charged by use\)/);
  assert.match(words, /Claude Opus is chargeable.*records your decision/);
  assert.equal((await r.post("team", change, asked.header)).status, 200);
  const [choice] = chargeableChoices(r.env.db, projectId);
  assert.deepEqual([choice!.role, choice!.billing, choice!.decided?.assurance], ["reviewer", "usage", "authenticated"]);
});

// Review B recheck (R-B3): what pays can change under a team that nobody changes. The password confirmation of such a
// change says what becomes chargeable, and admission requires the owner's recorded choice for anything chargeable.
const codex = { providerId: "openai", connectionId: "openai-personal", modelId: "codex", effort: "medium" };
const toApiKey = { id: "openai-personal", providerId: "openai", name: "OpenAI - Personal account", method: "api-key" };
const architectStep = (projectId: string) => ({ projectId, assignmentId: "A-1", role: "architect" as const, step: "ARCHITECTURE_ASSESSMENT" as const });

test("changing a connection to an API key says what becomes chargeable, and no run of it starts before the owner chooses it", async () => {
  const { r, projectId } = await signedIn();
  assert.deepEqual(admit(r.env.db, architectStep(projectId)), { ok: true });
  const assignmentId = (await r.post("assignments", { projectId, title: "Before and after", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  const at = { projectId, assignmentId };
  assert.equal((await r.post("start", at)).status, 200);

  const asked = await r.confirmed("connection-save", toApiKey);
  const words = asked.summary.join("\n");
  assert.match(words, /is chargeable/);
  assert.match(words, /default team, which a new project gets: architect \(ChatGPT Codex, charged by use\)\./);
  assert.match(words, /Project "Costs": architect \(ChatGPT Codex, charged by use\)\./);
  assert.match(words, /records no such choice/);
  assert.equal((await r.post("connection-save", toApiKey, asked.header)).status, 200);

  const later = (await r.post("project-create", { name: "Later" })).body.result.projectId;
  for (const id of [projectId, later]) {
    assert.deepEqual(chargeableChoices(r.env.db, id).map((c) => [c.role, c.billing, c.decided]), [["architect", "usage", null]]);
    const admission = admit(r.env.db, architectStep(id));
    assert.deepEqual([admission.ok, !admission.ok && admission.retryable], [false, false]);
    assert.match(!admission.ok ? admission.reason : "", /^the architect's model, ChatGPT Codex, is chargeable \(charged by use\) and no decision of yours is recorded for it/);
  }
  const refused = await r.post("step", at);
  assert.equal(refused.body.result.ran, false, JSON.stringify(refused.body));
  assert.equal(r.env.engine.history(projectId, assignmentId)!.runs.length, 0, "nothing was started and no attempt is used");

  await r.perform("team", { projectId, role: "architect", config: codex });
  assert.equal(chargeableChoices(r.env.db, projectId)[0]!.decided?.assurance, "authenticated");
  // The step asked for above goes on once the decision is made: it is not asked for again.
  await r.env.scheduler.idle();
  assert.equal(r.env.engine.history(projectId, assignmentId)!.runs.length, 1);
  assert.equal(admit(r.env.db, architectStep(later)).ok, false, "the decision is one project's");
});

test("a recorded decision does not outlast a change of how its connection pays", async () => {
  const { r, projectId } = await signedIn();
  const api = saveConnection(r.env.db, { providerId: "anthropic", name: "Development API", method: "api-key" });
  const opus = { providerId: "anthropic", connectionId: api.id, modelId: "claude-opus", effort: "high" };
  await r.perform("team", { projectId, role: "reviewer", config: opus });
  const decided = () => chargeableChoices(r.env.db, projectId).map((c) => [c.role, c.decided !== null]);
  assert.deepEqual(decided(), [["reviewer", true]]);
  // A change that leaves what pays as it was keeps the decision.
  await r.perform("connection-save", { id: api.id, providerId: "anthropic", name: "Renamed", method: "api-key" });
  assert.deepEqual(decided(), [["reviewer", true]]);
  await r.perform("connection-save", { id: api.id, providerId: "anthropic", name: "Renamed", method: "cli" });
  assert.deepEqual(decided(), [], "a subscription's connection: nothing chargeable");
  const asked = await r.confirmed("connection-save", { id: api.id, providerId: "anthropic", name: "Renamed", method: "api-key" });
  assert.match(asked.summary.join("\n"), /Project "Costs": reviewer \(Claude Opus, charged by use\)\./);
  assert.equal((await r.post("connection-save", { id: api.id, providerId: "anthropic", name: "Renamed", method: "api-key" }, asked.header)).status, 200);
  assert.deepEqual(decided(), [["reviewer", false]]);
});

test("a role set to a provider connection is not held to the team's choice, which does not run", async () => {
  const { r, projectId } = await signedIn();
  saveTeam(r.env.db, projectId, { architect: sonnet, implementer: sonnet, reviewer: fable }); // no decision was made
  const request = { projectId, assignmentId: "A-1", role: "reviewer" as const, step: "INDEPENDENT_REVIEW" as const };
  const hooks = providerHooks(r.env.db, runHooks(r.env.db), { blocker: () => null, heldBack: () => false } as unknown as ProviderService);
  assert.equal(hooks.admit!(request).ok, false, "the team's choice would run");
  writeJson(r.env.db, `prov_role:${projectId}:reviewer`, "CONN-synthetic");
  assert.deepEqual(hooks.admit!(request), { ok: true });
});
