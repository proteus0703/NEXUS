// Provider catalogue, simulated connections, per-role configuration and team presets (NEXUS-04A). Everything is synthetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/db.ts";
import { PROVIDERS, providerById } from "../../src/workspace/catalogue.ts";
import {
  applyPreset, listConnections, listPresets, readLimits, readTeam, removeConnection, removePreset, saveConnection, saveLimits,
  savePreset, saveTeam, teamProblems, testConnection,
} from "../../src/workspace/config.ts";
import type { AgentConfig, Team } from "../../src/workspace/types.ts";
import { codeOf } from "../../testkit/helpers.ts";

const code = (fn: () => unknown): string => { try { fn(); } catch (e) { return codeOf(e) ?? ""; } return "no error"; };
const config = (connectionId: string, providerId: string, modelId: string, effort: string | null): AgentConfig => ({ providerId, connectionId, modelId, effort });
const team = (a: AgentConfig, i: AgentConfig = a, r: AgentConfig = a): Team => ({ architect: a, implementer: i, reviewer: r });

test("the catalogue offers the listed providers, claims no verified integration, and not every model has an effort level", () => {
  assert.deepEqual(PROVIDERS.map((p) => p.name), ["OpenAI", "Anthropic", "Google Gemini", "GitHub Copilot", "Microsoft Azure OpenAI", "DeepSeek", "OpenRouter", "Ollama", "LM Studio", "Custom compatible endpoint"]);
  assert.ok(PROVIDERS.every((p) => p.methods.length > 0 && p.models.length > 0 && p.methods.every((m) => m.verified === false)));
  assert.ok(PROVIDERS.some((p) => p.models.some((m) => m.efforts.length === 0)));
  assert.ok(PROVIDERS.some((p) => p.models.some((m) => m.efforts.includes("auto"))));
  assert.notDeepEqual(providerById("openai")!.models.map((m) => m.id), providerById("ollama")!.models.map((m) => m.id));
});

test("demonstration connections exist, several per provider, and none holds a secret", () => {
  const all = listConnections(openDb(":memory:"));
  assert.ok(all.filter((c) => c.providerId === "anthropic").length >= 2);
  assert.ok(all.filter((c) => c.providerId === "openai").length >= 2);
  assert.ok(all.filter((c) => c.providerId === "ollama").length >= 2);
  assert.ok(all.some((c) => c.status === "failed"), "an unavailable connection is demonstrated");
  for (const c of all) assert.deepEqual(Object.keys(c.fields).filter((k) => !["endpoint", "deployment", "modelName"].includes(k)), []);
});

test("a simulated test discovers models only when it succeeds, and nothing is stored by testing", () => {
  const db = openDb(":memory:");
  const before = listConnections(db).length;
  const ok = testConnection({ providerId: "google", name: "Google - demo", method: "api-key", outcome: "success" });
  assert.equal(ok.status, "connected");
  assert.ok(ok.models.length > 0);
  const no = testConnection({ providerId: "google", name: "Google - demo", method: "api-key", outcome: "failure" });
  assert.deepEqual([no.status, no.models], ["failed", []]);
  assert.equal(listConnections(db).length, before);
});

test("connections can be added, edited and removed, and are refused when they carry anything credential-like", () => {
  const db = openDb(":memory:");
  const c = saveConnection(db, { providerId: "google", name: "Google - demo project", method: "api-key", outcome: "success" });
  assert.equal(c.status, "connected");
  assert.equal(saveConnection(db, { id: c.id, providerId: "google", name: "Google - renamed", method: "api-key", outcome: "success" }).id, c.id);
  assert.ok(listConnections(db).some((x) => x.name === "Google - renamed"));
  removeConnection(db, c.id);
  assert.ok(!listConnections(db).some((x) => x.id === c.id));

  const base = { providerId: "custom", name: "Custom - demo", method: "custom", outcome: "success" } as const;
  const bad: unknown[] = [
    { ...base, apiKey: "demo-value" }, // there is no field for a key at all
    { ...base, fields: { apiKey: "demo-value" } },
    { ...base, fields: { endpoint: "http://user:secret@models.test/v1" } },
    { ...base, fields: { endpoint: "https://models.test/v1?key=abc" } },
    { ...base, fields: { endpoint: "not a url" } },
    { ...base, name: "sk-proj-0123456789abcdefghij" },
    { ...base, fields: { endpoint: "http://models.test", modelName: "ghp_0123456789abcdefghijklmnopqrstuvwxyz" } },
    { ...base, method: "cli" },
    { ...base, providerId: "nope" },
    { ...base, name: "" },
  ];
  for (const input of bad) assert.equal(code(() => saveConnection(db, input)), "INVALID_INPUT", JSON.stringify(input));
  assert.equal(code(() => saveConnection(db, { ...base, name: "OpenAI - Company account" })), "INVALID_INPUT", "names are unique");
});

test("every combination of providers and models is allowed across the three roles, including all the same", () => {
  const db = openDb(":memory:");
  const sonnet = config("anthropic-personal", "anthropic", "claude-sonnet", "medium");
  const codex = config("openai-personal", "openai", "codex", "high");
  const local = config("ollama-local", "ollama", "llama-3.1-8b", null);
  const fable = config("anthropic-dev", "anthropic", "claude-fable", "high");
  for (const t of [team(sonnet), team(sonnet, fable, config("anthropic-personal", "anthropic", "claude-opus", "low")), team(codex, sonnet, local), team(local), team(local, codex, sonnet), team(sonnet, local, codex)]) {
    saveTeam(db, "P-1", t);
    assert.deepEqual(readTeam(db, "P-1").team, t);
    assert.deepEqual(teamProblems(db, t), {});
  }
});

test("a choice that the connection or model does not support is refused, and effort is only accepted where supported", () => {
  const db = openDb(":memory:");
  const good = config("anthropic-personal", "anthropic", "claude-sonnet", "medium");
  const bad = [
    config("openai-personal", "anthropic", "claude-sonnet", "medium"), // connection of another provider
    config("anthropic-personal", "anthropic", "codex", "medium"),
    config("ollama-local", "ollama", "llama-3.1-8b", "auto"), // no setting to choose among (NEXUS-10)
    config("anthropic-personal", "anthropic", "claude-sonnet", null),
    config("ollama-local", "ollama", "llama-3.1-8b", "high"),
    config("ollama-home", "ollama", "llama-3.1-8b", null), // unreachable
    config("missing", "openai", "codex", "low"),
  ];
  for (const b of bad) assert.equal(code(() => saveTeam(db, "P-1", team(good, b))), "INVALID_INPUT", JSON.stringify(b));
});

test("presets copy a team into a project; editing or removing a preset changes no project", () => {
  const db = openDb(":memory:");
  const names = listPresets(db).map((p) => p.name);
  for (const n of ["Mixed Provider Team", "Anthropic Team", "OpenAI Team", "Local AI Team", "Hybrid Local and Cloud Team"]) assert.ok(names.includes(n), n);
  for (const p of listPresets(db)) assert.deepEqual(teamProblems(db, p.team), {}, p.name);

  const local = listPresets(db).find((p) => p.name === "Local AI Team")!;
  applyPreset(db, "P-1", local.id);
  assert.deepEqual(readTeam(db, "P-1"), { team: local.team, presetName: "Local AI Team" });
  savePreset(db, { id: local.id, name: "Local AI Team", team: listPresets(db).find((p) => p.name === "OpenAI Team")!.team });
  assert.deepEqual(readTeam(db, "P-1").team, local.team, "editing the preset did not touch the project");
  const copy = savePreset(db, { name: "Copy of Local", team: local.team });
  assert.notEqual(copy.id, local.id);
  removePreset(db, local.id);
  assert.deepEqual(readTeam(db, "P-1").team, local.team);
  assert.equal(code(() => applyPreset(db, "P-1", local.id)), "PRESET_NOT_FOUND");
});

test("removing a connection leaves teams recorded and marks the affected roles unavailable", () => {
  const db = openDb(":memory:");
  saveTeam(db, "P-1", team(config("ollama-local", "ollama", "llama-3.1-8b", null)));
  removeConnection(db, "ollama-local");
  const problems = teamProblems(db, readTeam(db, "P-1").team);
  assert.deepEqual(Object.keys(problems).sort(), ["architect", "implementer", "reviewer"]);
  assert.match(problems.architect!, /no longer exists/);
});

test("limits are validated as whole positive numbers", () => {
  const db = openDb(":memory:");
  assert.ok(readLimits(db).maxAgentSlots >= 1);
  assert.equal(saveLimits(db, { maxAgentSlots: 1 }).maxAgentSlots, 1);
  assert.equal(readLimits(db).maxAgentSlots, 1);
  for (const bad of [{ maxAgentSlots: 0 }, { maxAgentSlots: 1.5 }, { budgetUnits: -1 }, { unknown: 3 }]) assert.equal(code(() => saveLimits(db, bad)), "INVALID_INPUT", JSON.stringify(bad));
});

test("the model listed as drawing paid credits says so, is billed as credits, and claims nothing of a vendor", () => {
  const fable = providerById("anthropic")!.models.find((m) => m.id === "claude-fable")!;
  assert.equal(fable.billing, "credits");
  assert.match(fable.note ?? "", /paid usage credits/);
  // NEXUS has checked no vendor's billing, so it says of none how it behaves (review E, E-13).
  assert.match(fable.note ?? "", /illustrative, not a statement about a vendor's billing/);
  for (const note of PROVIDERS.flatMap((p) => p.models.map((m) => m.note ?? ""))) assert.doesNotMatch(note, /live [A-Za-z ]*session|without asking/i);
});

test("a role's configuration with any extra field is refused, so nothing like a key can ride along", () => {
  const db = openDb(":memory:");
  const good = config("openai-personal", "openai", "codex", "medium");
  assert.equal(code(() => saveTeam(db, "P-1", team(good))), "no error");
  assert.equal(code(() => saveTeam(db, "P-1", team({ ...good, apiKey: "k" } as AgentConfig))), "INVALID_INPUT");
});
