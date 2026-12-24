// NEXUS-08: provider, model and execution capabilities kept apart; what a connection can do for each role; connections
// the owner makes being kept; usage kept as it is reported, and a cap on the total. SYNTHETIC throughout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { configurationDigest } from "../../src/capabilities/connection.ts";
import { CATALOGUE, defaultModel, draftConnection, type Catalogue, type ConnectionDraft } from "../../src/providers/catalogue.ts";
import { compatibility } from "../../src/providers/compatibility.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { CONNECTION, nexusWorld, P } from "../../testkit/provider/world.ts";
import { tempDir } from "../../testkit/tmp.ts";

const draft = (patch: Partial<ConnectionDraft> = {}): ConnectionDraft =>
  ({ id: "CONN-mine", name: "Mine", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["write_file", "read_file", "run_tests"], ...patch });
const code = (body: () => unknown): string => { try { body(); return "no error"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

test("a connection takes its program from the provider, its billing from the model and its tools from the owner", () => {
  const made = draftConnection(draft({ modelId: "synthetic-model-2", effort: "high", limits: { maxOutputTokens: 500 } }));
  assert.deepEqual(made.connection, {
    id: "CONN-mine", adapterId: "synthetic-process", transport: "synthetic", model: "synthetic-model-2", runtime: "synthetic-1", effort: "high",
    tools: ["read_file", "write_file", "run_tests"], billingAllowed: ["local"], programs: "synthetic-fixtures", isolationBackend: null,
    providerEgress: "unrestricted-accepted", limits: { maxOutputTokens: 500 },
  });
  assert.equal(draftConnection(draft({ tools: ["read_file"] })).connection.programs, "none");
});

test("what is not in the catalogue, or cannot be, is refused", () => {
  assert.equal(code(() => draftConnection(draft({ providerId: "claude-code", modelId: "claude-sonnet-5-5", acceptCharges: true }))), "LIVE_NOT_AUTHORISED");
  for (const patch of [{ name: "  " }, { providerId: "other" }, { modelId: "claude-sonnet-5-5" }, { effort: "high" }, { tools: [] }, { tools: ["shell"] }, { limits: { maxInputTokens: 1.5 } }, { limits: { other: 1 } as never }, { id: "../x" }]) {
    assert.equal(code(() => draftConnection(draft(patch))), "INVALID_INPUT", JSON.stringify(patch));
  }
});

test("a chargeable model is never the default, and is saved only with the charges accepted", () => {
  const paid: Catalogue = {
    providers: [CATALOGUE.providers[0]!],
    models: [
      { providerId: "nexus-standin", id: "paid", name: "Paid", efforts: [], billing: "usage-credits", chargeable: true, reportsUsage: true },
      { providerId: "nexus-standin", id: "free", name: "Free", efforts: [], billing: "local", chargeable: false, reportsUsage: true },
    ],
  };
  assert.equal(defaultModel("nexus-standin", paid)!.id, "free");
  assert.equal(defaultModel("nexus-standin", { ...paid, models: [paid.models[0]!] }), null);
  assert.throws(() => draftConnection(draft({ modelId: "paid" }), paid), /chargeable/);
  assert.deepEqual(draftConnection(draft({ modelId: "paid", acceptCharges: true }), paid).connection.billingAllowed, ["usage-credits"]);
});

test("compatibility says for each role what it can use and what it cannot do without", () => {
  const all = compatibility(draftConnection(draft()).connection);
  assert.deepEqual(all.map((r) => [r.role, r.usable]), [["architect", true], ["implementer", true], ["reviewer", true]]);
  assert.deepEqual(all[2]!.tools, ["read_file", "run_tests"], "a reviewer cannot write, whatever the connection offers");
  const reads = compatibility(draftConnection(draft({ tools: ["read_file"] })).connection);
  assert.deepEqual([reads[1]!.usable, reads[1]!.problems], [false, ["it needs write_file, which the connection does not offer"]]);
  assert.match(reads[2]!.notes.join(" "), /cannot run the tests/);
  const unknown = compatibility({ ...CONNECTION, model: "something-else" });
  assert.equal(unknown[0]!.usable, false);
});

test("a connection the owner makes is kept in every version, and removal keeps its history", () => {
  const t = tempDir("conn-");
  const path = join(t.dir, "providers.db");
  let store = new ProviderStore(path);
  try {
    const first = draftConnection(draft());
    store.saveConnection({ ...first, by: "owner", removed: false });
    const second = draftConnection(draft({ name: "Mine, again", tools: ["read_file"] }));
    store.saveConnection({ ...second, by: "owner", removed: false });
    store.close();
    store = new ProviderStore(path);
    assert.deepEqual(store.savedConnections().map((c) => [c.name, c.connection.tools]), [["Mine, again", ["read_file"]]]);
    store.saveConnection({ ...second, by: "owner", removed: true });
    assert.deepEqual(store.savedConnections(), []);
    assert.equal(store.savedConnection("CONN-mine")!.removed, true, "what past runs used can still be read");
    const db = new DatabaseSync(path);
    try {
      assert.throws(() => db.exec("UPDATE connection_versions SET name='x'"), /append-only/);
      assert.throws(() => db.exec("DELETE FROM connection_versions"), /append-only/);
    } finally { db.close(); }
  } finally { store.close(); t.cleanup(); }
});

test("usage is kept as it is reported, so a run the process did not see end still has what it was known to use", () => {
  const t = tempDir("usage-");
  const path = join(t.dir, "providers.db");
  let store = new ProviderStore(path);
  try {
    const begin = (runId: string) => store.beginRun({ runId, projectId: "P1", assignmentId: "A-1", sessionId: "S", role: "implementer", step: "IMPLEMENTATION", connectionId: "CONN-mine", configuration: "c" });
    begin("RUN-1");
    store.noteUsage("RUN-1", { inputTokens: 100, outputTokens: 10, costUsdEstimate: 0.5 });
    store.noteUsage("RUN-1", { inputTokens: 1, outputTokens: 2, costUsdEstimate: 0.25 });
    begin("RUN-2");
    store.close();
    store = new ProviderStore(path);
    assert.deepEqual(store.recover(), ["RUN-1", "RUN-2"]);
    assert.deepEqual(store.run("RUN-1")!.usage, { reports: 2, inputTokens: 101, outputTokens: 12, costUsdEstimate: 0.75 });
    assert.equal(store.run("RUN-2")!.usage, null);
    assert.deepEqual(store.connectionUsage("CONN-mine"), { runs: 2, reports: 2, inputTokens: 101, outputTokens: 12, costUsdEstimate: null, reportedCostUsd: 0.75, unreported: 1 });
  } finally { store.close(); t.cleanup(); }
});

test("a connection that has reached its total cost limit starts nothing more, and uses up no attempt", async () => {
  const w = await nexusWorld();
  try {
    const capped = { ...CONNECTION, limits: { maxTotalCostUsdEstimate: 0 } };
    w.byRole.architect = capped;
    await w.approve(capped);
    const a = w.create();
    w.engine.start(P, a.id);
    const before = w.started();
    await w.engine.runToWait(P, a.id);
    assert.equal(w.started(), before, "no program was started");
    const [run] = w.store.runs();
    assert.deepEqual([run!.status, run!.code], ["blocked", "BUDGET_EXCEEDED"]);
    assert.notEqual(configurationDigest(capped), configurationDigest(CONNECTION), "the limit is part of what is approved");
  } finally { await w.cleanup(); }
});

test("what a run reports is on record while it is still running", async () => {
  const w = await nexusWorld();
  try {
    await w.approve();
    w.scenarios.architect = "greedy"; // one report of its own before it does the work
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    const [run] = w.store.runs();
    assert.equal(w.store.usageReports(run!.runId).length, 2);
    assert.equal(run!.usage!.reports, 2);
  } finally { await w.cleanup(); }
});
