// The connection flow (NEXUS-04B §3), rendered into a fake DOM from the real catalogue and simulated connections.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, byClass, byTag, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { connectionSheet, providersSheet } from "../../ui/public/providers.js";
import { presetsSheet } from "../../ui/public/sheets.js";
import { buildConfig, projectSummaries } from "../../src/ui/projects.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

installFakeDom();
after(cleanupScratch);

async function setup(draft: Record<string, unknown>) {
  const env = await demoEnv();
  const config = buildConfig(env.db);
  const posts: Array<[string, unknown]> = [];
  const shown: string[] = [];
  const ui = {
    config, draft,
    post: async (path: string, body: unknown) => { posts.push([path, body]); return { connection: { status: "connected", models: ["llama-3.1-8b"], method: "local" } }; },
    show: (name: string) => { shown.push(name); }, redraw: () => {},
  };
  env.close();
  return { ui: ui as never, draft, posts, shown, config };
}
const button = (nodes: unknown, name: string): FakeElement => {
  const found = byTag(nodes, "button").find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
  assert.ok(found, `button ${name}; have ${byTag(nodes, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent).join(" | ")}`);
  return found;
};

test("the providers list shows each connection's status in plain words and keeps explanations folded away", async () => {
  const { ui } = await setup({});
  const { body } = providersSheet(ui);
  const text = textOf(body);
  assert.match(text, /Connected \(simulated\)\./);
  assert.match(text, /Failed\./);
  assert.match(text, /Disconnected\./);
  assert.match(text, /No provider is contacted/, "the simulation warning stays");
  assert.match(text, /simulated\/anthropic\/claude-sonnet/, "identifiers are listed, under Models");
  assert.ok(byTag(body, "details").length > 0);
  assert.ok(byTag(body, "details").every((d) => !d.open), "details start folded");
});

test("a new connection goes through numbered steps and cannot be tested until its required fields are filled", async () => {
  const { ui, draft } = await setup({ providerId: "ollama", method: "local", name: "" });
  const { body } = connectionSheet(ui);
  assert.deepEqual(byTag(body, "h3").map((h) => h.textContent), ["1. Provider", "2. Connection method", "3. Configure", "4. Test", "5. Available models"]);
  assert.match(textOf(body), /Configuration required\./);
  assert.match(textOf(body), /Endpoint address/);
  assert.equal(button(body, "Test connection").disabled, true);
  assert.equal(button(body, "Save connection").disabled, true);
  assert.match(textOf(body), /Do not enter a real key or password/);

  draft.name = "Lab server";
  draft.endpoint = "http://localhost:11434";
  const filled = connectionSheet(ui).body;
  assert.match(textOf(filled), /Disconnected\./);
  assert.equal(button(filled, "Test connection").disabled, false);
  assert.equal(button(filled, "Save connection").disabled, true, "not before a test");
});

test("after a successful test the discovered models are listed and the connection can be saved", async () => {
  const { ui, posts, draft } = await setup({ providerId: "ollama", method: "local", name: "Lab", endpoint: "http://localhost:11434" });
  button(connectionSheet(ui).body, "Test connection").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(posts[0]![0], "/api/connection-test");
  const after = connectionSheet(ui).body;
  assert.match(textOf(after), /Connected \(simulated\)\./);
  for (const part of [/Llama 3\.1 8B/, /simulated\/ollama\/llama-3\.1-8b/, /Local, no charge/, /Not adjustable/]) assert.match(textOf(after), part);
  assert.equal(button(after, "Save connection").disabled, false);
  assert.equal(draft.testing, false);
  button(after, "Save connection").click();
  assert.equal(posts[1]![0], "/api/connection-save");
  assert.deepEqual(Object.keys(posts[1]![1] as object).sort(), ["fields", "method", "name", "outcome", "providerId"], "only the fields the server accepts");
});

test("no control in the connection flow takes a key", async () => {
  const { ui } = await setup({ providerId: "anthropic", method: "api-key", name: "x" });
  const { body } = connectionSheet(ui);
  assert.match(textOf(body), /demo-key-not-a-secret/);
  assert.equal(byTag(body, "input").length, 1, "the connection name is the only box");
  assert.equal(byClass(body, "demo-key").length, 1);
});

test("a test answer is ignored once what was tested has been edited", async () => {
  const { ui, draft } = await setup({ providerId: "ollama", method: "local", name: "Lab", endpoint: "http://localhost:11434" });
  button(connectionSheet(ui).body, "Test connection").click();
  draft.endpoint = "http://localhost:9999";
  await new Promise((r) => setImmediate(r));
  assert.equal(draft.tested, undefined);
  assert.equal(draft.testing, false);
  assert.equal(button(connectionSheet(ui).body, "Save connection").disabled, true);
});

test("every preset's buttons can be told apart by name", async () => {
  const env = await demoEnv();
  const config = buildConfig(env.db);
  const overview = projectSummaries({ engine: env.engine, db: env.db, inFlight: new Set<string>(), queued: () => [] });
  env.close();
  const { body } = presetsSheet({ config, overview, projectId: "DEMO-1", draft: {} } as never);
  const names = byTag(body, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent);
  assert.ok(config.presets.length > 1);
  assert.equal(new Set(names).size, names.length, names.join(" | "));
});
