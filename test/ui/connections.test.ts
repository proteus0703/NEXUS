// Connection status and the model catalogue (NEXUS-04B §3). Everything listed is simulated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PROVIDERS } from "../../src/workspace/catalogue.ts";
import { catalogueRows, connectionState, missingFields } from "../../ui/public/workspace.js";

const connection = (status: string, models = ["m"]) => ({ status, models, method: "cli" });
const provider = { methods: [{ id: "cli", fields: [] }] };
const label = (over: Record<string, unknown>) => connectionState({ provider, connection: connection("connected"), testing: false, missing: [], ...over } as never).label;

test("a connection has one of six plain statuses", () => {
  assert.equal(label({}), "Connected (simulated).");
  assert.equal(label({ connection: undefined }), "Disconnected.");
  assert.equal(label({ connection: connection("untested") }), "Disconnected.");
  assert.equal(label({ missing: ["Endpoint address"] }), "Configuration required.");
  assert.equal(label({ testing: true }), "Testing.");
  assert.equal(label({ connection: connection("failed") }), "Failed.");
  assert.equal(label({ connection: { status: "connected", models: ["m"], method: "api-key" } }), "Unavailable.", "a method the provider no longer offers");
  assert.equal(label({ connection: connection("connected", []) }), "Unavailable.", "no models to use");
  assert.equal(label({ provider: undefined }), "Unavailable.");
});

test("required fields are named until they are filled in", () => {
  const method = { fields: [{ id: "endpoint", label: "Endpoint address", required: true }, { id: "modelName", label: "Model name", required: false }] };
  assert.deepEqual(missingFields(method as never, { name: "n" }), ["Endpoint address"]);
  assert.deepEqual(missingFields(method as never, { name: " ", endpoint: "http://localhost:1" }), ["Connection name"]);
  assert.deepEqual(missingFields(method as never, { name: "n", endpoint: "x" }), []);
});

test("every catalogue entry has a display name, a separate simulated identifier, and says so about reasoning and billing", () => {
  const all = PROVIDERS.flatMap((p) => p.models.map((m) => ({ p: p.id, ...m })));
  for (const m of all) {
    assert.match(m.identifier, /^simulated\/[a-z]+\/[a-z0-9.-]+$/, m.id);
    assert.notEqual(m.name, m.identifier);
    assert.doesNotMatch(m.name, /^(GPT general|GPT small|Copilot agent|Custom model|Local Llama|Local Qwen Coder|Azure GPT deployment|Routed: .*)$/, "not a bare generic name");
  }
  assert.equal(new Set(all.map((m) => m.identifier)).size, all.length);
});

test("discovered models are listed with provider, connection, identifier, reasoning and billing kept apart", () => {
  const view = {
    id: "p", name: "Provider P",
    models: [
      { id: "a", name: "Model A", identifier: "simulated/p/a", billing: "usage", efforts: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] },
      { id: "b", name: "Model B", identifier: "simulated/p/b", billing: "local", efforts: [] },
      { id: "c", name: "Model C", identifier: "simulated/p/c", billing: "credits", efforts: [] },
    ],
  };
  assert.deepEqual(catalogueRows(view as never, { name: "Work account", models: ["a", "b", "gone"] } as never), [
    { provider: "Provider P", connection: "Work account", model: "Model A", identifier: "simulated/p/a", reasoning: "Low, High", billing: "Usage billed" },
    { provider: "Provider P", connection: "Work account", model: "Model B", identifier: "simulated/p/b", reasoning: "Not adjustable", billing: "Local, no charge" },
    { provider: "Provider P", connection: "Work account", model: "gone", identifier: "not in the catalogue", reasoning: "Unknown", billing: "Billing unknown" },
  ]);
});

test("a stand-in is not shown as a connected account", () => {
  const state = connectionState({ provider, connection: { ...connection("connected"), standIn: true }, testing: false, missing: [] } as never);
  assert.equal(state.label, "Simulated stand-in, no account.");
  assert.notEqual(state.tone, "ok");
});
