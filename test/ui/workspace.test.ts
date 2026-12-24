// The pure derivations behind the project sidebar and the model selectors (NEXUS-04A).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ageText, choiceProblem, filterProjects, initials, statusLabel, withConnection, withModel, withProvider } from "../../ui/public/workspace.js";
import { buildConfig } from "../../src/ui/projects.ts";
import { openDb } from "../../src/db.ts";

const config = buildConfig(openDb(":memory:"));
const start = { providerId: "anthropic", connectionId: "anthropic-personal", modelId: "claude-sonnet", effort: "medium" };

test("changing the provider picks one of its connections, models and supported effort levels", () => {
  const openai = withProvider(config, start, "openai");
  assert.deepEqual(openai, { providerId: "openai", connectionId: "openai-personal", modelId: "codex", effort: "medium" });
  assert.equal(choiceProblem(config, openai), null);
  const local = withProvider(config, start, "ollama");
  assert.deepEqual([local.connectionId, local.effort], ["ollama-local", null], "a connected one, and no effort where there is none");
  const unconfigured = withProvider(config, start, "google");
  assert.deepEqual([unconfigured.connectionId, unconfigured.modelId], ["", ""]);
  assert.match(choiceProblem(config, unconfigured) ?? "", /no connection/i);
});

test("changing the connection or model keeps what is still supported and replaces what is not", () => {
  assert.equal(withConnection(config, start, "anthropic-dev").modelId, "claude-sonnet", "the same model is offered there");
  assert.equal(withModel(config, start, "claude-haiku").effort, null);
  assert.equal(withModel(config, { ...start, effort: "max" }, "claude-opus").effort, "max");
  const codex = withProvider(config, { ...start, effort: "max" }, "openai");
  assert.equal(codex.effort, "automatic", "max is not offered by this model: the default is taken (NEXUS-10)");
  assert.match(choiceProblem(config, withConnection(config, withProvider(config, start, "ollama"), "ollama-home")) ?? "", /not connected/);
});

test("waiting times read as a person would say them", () => {
  assert.deepEqual([0, 59_000, 60_000, 3_600_000, 3_900_000, 90_000_000].map(ageText), ["just now", "just now", "1 min", "1 h", "1 h 5 min", "1 day"]);
});

test("project search matches names, and archived projects are hidden unless asked for", () => {
  const list = [{ name: "Report formatter", archived: false }, { name: "Search service", archived: false }, { name: "Old report", archived: true }];
  assert.deepEqual(filterProjects(list, "report", false).map((p) => p.name), ["Report formatter"]);
  assert.deepEqual(filterProjects(list, "  REPORT ", true).map((p) => p.name), ["Report formatter", "Old report"]);
  assert.equal(filterProjects(list, "", false).length, 2);
  assert.deepEqual([initials("Report formatter"), initials("Search"), initials("")], ["RF", "SE", "?"]);
  assert.deepEqual(["running", "waiting", "reviewing", "paused", "halted", "completed", "idle"].map(statusLabel), ["Running", "Waiting for you", "Reviewing", "Paused", "Halted", "Completed", "Idle"]);
});
