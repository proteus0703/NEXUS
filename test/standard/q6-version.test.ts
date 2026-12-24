// NEXUS-14 Q6: the vendor's program updated itself (2.1.353 to 2.1.354) and the run was ended on the number alone. The rule now, for every provider:
// an update within the major version runs under the connection as saved, approved and checked, and is recorded; everything else the start report is
// judged on still decides. SYNTHETIC: replayed stream lines, no vendor program, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeNativeAdapter, type NativeLauncher } from "../../src/adapters/claude-code/native-adapter.ts";
import { DEFAULT_LIMITS } from "../../src/adapters/claude-code/policy.ts";
import { configurationDigest, type Connection, type ConnectionFacts, type Evidence } from "../../src/capabilities/connection.ts";
import { CATALOGUE, catalogueWith, draftConnection } from "../../src/providers/catalogue.ts";
import { runtimeVerdict, runtimeWords } from "../../src/providers/runtime.ts";
import { standardDisclosureDigest } from "../../src/standard/disclosure.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import { MODEL, NOW, sink, workspace } from "../providers/kit.ts";

test("an update within the major version is taken up; an older program, another major version, an unreadable or a non-numeric other version is not", () => {
  assert.deepEqual(runtimeVerdict("2.1.353", "2.1.353"), { ok: true, updated: false });
  for (const later of ["2.1.354", "2.1.1000", "2.2.0", "2.10.1"]) assert.deepEqual(runtimeVerdict("2.1.353", later), { ok: true, updated: true }, later);
  assert.deepEqual(runtimeVerdict("2.1", "2.1.0"), { ok: true, updated: false });
  for (const [bad, why] of [["2.1.352", /older/], ["2.0.999", /older/], ["3.0.0", /major/], ["1.9.9", /major/], ["", /did not say/], ["2.1.354-beta", /not 2\.1\.353/], ["latest", /not 2\.1\.353/]] as const) {
    const v = runtimeVerdict("2.1.353", bad);
    assert.equal(v.ok, false, bad);
    assert.match((v as { why: string }).why, why);
  }
  assert.equal(runtimeVerdict("synthetic-1", "synthetic-2").ok, false, "a version that is not a number must be the same");
  assert.equal(runtimeVerdict("synthetic-1", "synthetic-1").ok, true);
  assert.match(runtimeWords("2.1.353"), /or a later update/);
  assert.equal(runtimeWords("synthetic-1"), "synthetic-1");
});

test("a new connection is set up with the version the qualifications ran on, so the saved, approved and checked one is still the same configuration", () => {
  const c = draftConnection({ id: "CONN-v", name: "v", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "default", acceptCharges: true }).connection;
  assert.equal(c.runtime, "2.1.353");
  // A provider with no version of its own is usable only once NEXUS has found it on this computer, at the version found (NEXUS-15).
  for (const p of CATALOGUE.providers) assert.equal(p.runtime !== "" || p.unavailable !== null, true, p.id);
  const found = catalogueWith([{ providerId: "codex", at: "2026-12-21T00:00:00.000Z", installed: true, version: "0.99.1", note: "", models: [] }, { providerId: "claude-code", at: "2026-12-21T00:00:00.000Z", installed: true, version: "2.1.354", note: "", models: [] }]);
  assert.deepEqual(found.providers.filter((p) => p.id !== "nexus-standin").map((p) => [p.id, p.runtime, p.unavailable === null]), [["claude-code", "2.1.353", true], ["codex", "0.99.1", true], ["ollama", "", false]]);
});

// ---- a supervised run on an updated program ----
const SID = "33333333-3333-4333-8333-333333333333";
const native = (): Connection => ({
  id: "CONN-u", adapterId: "claude-code", transport: "live", model: MODEL, runtime: "2.1.353", effort: "low", tools: [], billingAllowed: ["subscription"],
  programs: "native", isolationBackend: null, providerEgress: "unrestricted-accepted", execution: "native", nativeTools: ["Read", "Edit"],
  riskDisclosure: standardDisclosureDigest(), permissionMode: "dontAsk",
});
const seen: Evidence = { result: "passed", basis: "observed", detail: "checked" };
const facts = (c: Connection): ConnectionFacts => ({
  authentication: seen, model: { ...seen, model: c.model }, toolMediation: seen, billing: { ...seen, source: "subscription" }, records: seen, backends: [],
  approval: { by: "owner", configuration: configurationDigest(c), expiresAt: "2026-12-26T00:00:00.000Z" }, liveAdmission: true, now: NOW,
});
const line = (o: Record<string, unknown>) => JSON.stringify({ session_id: SID, ...o });
async function run(version: string, tools: string[] = ["Read", "Edit", "StructuredOutput"]) {
  const c = native();
  const launcher: NativeLauncher = { launch: () => ({
    lines: (async function* () {
      yield line({ type: "system", subtype: "init", model: MODEL, claude_code_version: version, apiKeySource: "none", permissionMode: "dontAsk", tools, mcp_servers: [], plugins: [] });
      yield line({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: '{"ok":true}', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } });
    })(), exited: Promise.resolve({ code: 0, signal: null }), kill: async () => {},
  }) };
  const w = await workspace("implementer");
  const s = sink();
  try {
    const adapter = claudeNativeAdapter({ rightsProblem: async () => null, launcher, connection: c, role: "implementer", workspaceRoot: "C:\\work\\p1", envSource: () => ({ PATH: "C:\\bin", USERPROFILE: "C:\\Users\\x" }), limits: DEFAULT_LIMITS, maxTurns: 20, maxBudgetUsd: 1, timeoutMs: 60_000, noKeyMeans: "subscription", newSessionId: () => SID });
    const report = await superviseRun({ runId: "RUN-u", adapter, connection: c, facts: facts(c), session: w.session, record: s.record, prompt: "the task", timeoutMs: 10_000, effort: "low", admission: { connectionId: c.id, configuration: configurationDigest(c), expiresAt: "2026-12-19T18:00:00.000Z", runsLeft: 1, by: "owner" } });
    return { report, codes: s.records.map((r) => r.code) };
  } finally { await w.cleanup(); }
}

test("a run on the version the connection was set up with completes and records no update", async () => {
  const r = await run("2.1.353");
  assert.equal(r.report.status, "completed", r.report.reason);
  assert.equal(r.codes.some((c) => c.startsWith("program-version:")), false);
});

test("Q6 as it happened: the program is 2.1.354 under a connection set up with 2.1.353; the run goes on and the update is on record", async () => {
  const r = await run("2.1.354");
  assert.equal(r.report.status, "completed", r.report.reason);
  assert.deepEqual(r.codes.filter((c) => c.startsWith("program-version:")), ["program-version:2.1.354"]);
});

test("an updated program that is not compatible is still ended: a tool the owner did not approve; and an older or other-major program is ended on its version", async () => {
  const more = await run("2.1.354", ["Read", "Edit", "Bash", "StructuredOutput"]);
  assert.equal(more.report.code, "UNMEDIATED_TOOL", more.report.reason);
  assert.equal((await run("2.1.352")).report.code, "RUNTIME_MISMATCH");
  const major = await run("3.0.0");
  assert.equal(major.report.code, "RUNTIME_MISMATCH");
  assert.match(major.report.reason, /Save the connection again and run its check/);
});
