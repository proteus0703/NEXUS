// NEXUS-13: what the provider screen's model says about the owner's acceptance of the Standard Mode risks, and that a native
// connection can be made and changed through the same routes the form uses. SYNTHETIC: the stand-in program only; no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { standardDisclosureDigest, STANDARD_DISCLOSURE } from "../../src/standard/disclosure.ts";
import type { ProvidersModel } from "../../src/runner/model.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";
import { join } from "node:path";
import { ProviderService } from "../../src/runner/service.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { runEffort } from "../../src/effort/store.ts";

const open = new Set<{ close(): Promise<void> }>();
const dirs = new Set<string>();
after(async () => {
  for (const s of [...open]) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await cleanupScratch();
});

// `standIns`: nothing here starts a program, so the stand-in owner is allowed to consent to a live connection. Without it this is a demonstration as main.ts builds it.
async function start(standIns = true) {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true, ...(standIns ? { standInProviders: true } : {}) });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const post = async (route: string, body: unknown) => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
    return { status: r.status, body: r.json as { result: Record<string, string>; error?: { code: string; message: string } } };
  };
  const done = async (route: string, body: unknown) => { const r = await post(route, body); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`); return r.body.result; };
  const model = async () => ((await raw(server.port, "GET", "/api/providers", { headers })).json as { result: ProvidersModel }).result;
  const s = { post, done, model, close: async () => { open.delete(s); await server.close(); await env.closeExecution(); env.close(); } };
  open.add(s);
  return s;
}

const NATIVE = { name: "Native", providerId: "nexus-standin", modelId: "synthetic-model-2", effort: "low", tools: [], nativeTools: ["Read", "Edit", "Bash(npm test:*)"] };

test("the acceptance is shown as it is: not accepted, then awaiting confirmation, then accepted for exactly this configuration, then not accepted after a change", async () => {
  const s = await start();
  const { id } = await s.done("provider-connection-save", NATIVE);
  const status = async () => (await s.model()).connections.find((c) => c.id === id)!;
  assert.equal((await status()).acknowledgement.status, "not-accepted");
  assert.match((await status()).acknowledgement.text, /not accepted/);
  assert.deepEqual((await status()).values.nativeTools, ["Read", "Edit", "Bash(npm test:*)"]);
  await s.done("provider-check", { id });
  assert.equal((await s.post("provider-approval-request", { id, days: 7 })).body.error?.code, "RISK_NOT_ACKNOWLEDGED");
  assert.equal((await status()).acknowledgement.status, "not-accepted", "a refused request accepts nothing");
  const asked = await s.done("provider-approval-request", { id, days: 7, acknowledgement: { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase } });
  assert.equal((await status()).acknowledgement.status, "awaiting-confirmation");
  await s.done("provider-approval-confirm", { id, configuration: asked.configuration });
  assert.equal((await status()).acknowledgement.status, "accepted");
  // Changing it through the form's own route keeps its tools, and the earlier acceptance no longer stands.
  await s.done("provider-connection-save", { ...NATIVE, id, nativeTools: ["Read", "Edit"] });
  const changed = await status();
  assert.deepEqual(changed.values.nativeTools, ["Read", "Edit"]);
  assert.equal(changed.acknowledgement.status, "not-accepted");
  const plain = await s.done("provider-connection-save", { name: "Plain", providerId: "nexus-standin", modelId: "synthetic-model-2", tools: ["read_file"] });
  assert.equal((await s.model()).connections.find((c) => c.id === plain.id)!.acknowledgement.status, "not-applicable");
  await s.close();
});

// NEXUS-15: what the owner does on the page before a live run: save, consent once. Nothing is checked or run here, so no program is started.
test("a live Standard Mode connection is saved and consented to in one act through the page's own routes; it is then ready, the consent counts runs, and it is taken back without a password", async () => {
  const s = await start();
  const LIVE = { name: "Q3 Claude Code", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "medium", tools: [], nativeTools: ["Read", "Glob", "Grep"], permissionMode: "dontAsk", acceptCharges: true };
  const { id } = await s.done("provider-connection-save", LIVE);
  const status = async () => (await s.model()).connections.find((c) => c.id === id)!;
  const step = async (gate: string) => (await status()).readiness.steps.find((x) => x.gate === gate)!;
  assert.equal((await status()).values.transport, "live");
  assert.equal((await status()).consent, null);
  assert.equal((await step("live-authorisation")).who, "owner");
  assert.match((await step("live-authorisation")).next ?? "", /give your consent/i);
  assert.equal((await step("authentication")).passed, true, "a live connection is checked by its first run, not by a call of its own");
  assert.equal((await s.post("provider-consent", { id, runs: 20, days: 7 })).body.error?.code, "RISK_NOT_ACKNOWLEDGED", "the risks are accepted in the same act");
  assert.equal((await s.post("provider-consent", { id, runs: 501, days: 7, acknowledgement: { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase } })).body.error?.code, "INVALID_INPUT");
  const given = await s.done("provider-consent", { id, runs: 20, days: 7, acknowledgement: { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase } });
  assert.equal(Number(given.runsLeft), 20);
  const after = await status();
  assert.deepEqual([after.consent?.runsLeft, after.consent?.holds, after.acknowledgement.status, after.readiness.ready], [20, true, "accepted", true]);
  // A change to the connection is not what was consented to.
  await s.done("provider-connection-save", { ...LIVE, id, nativeTools: ["Read"] });
  assert.deepEqual([(await status()).consent?.holds, (await status()).readiness.ready], [false, false]);
  await s.done("provider-connection-save", { ...LIVE, id });
  assert.equal((await status()).consent?.holds, true, "changed back, it is again what was consented to");
  await s.done("provider-consent-withdraw", { id });
  assert.deepEqual([(await status()).consent, (await status()).readiness.ready], [null, false]);
  await s.close();
});

// NEXUS-15: looking for providers through the page's own route, with stand-ins for the programs and for Ollama. Nothing real is asked.
test("looking for providers fills the list the page offers: versions, models found on this computer, and what is missing in plain words; a found model makes a connection that is ready on consent alone", async () => {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true, standInProviders: true });
  const asked: string[] = [];
  mkdirSync(join(dir, "look"), { recursive: true });
  let service: ProviderService | undefined;
  try {
  service = new ProviderService({
    db: env.db, dir: join(dir, "look"), execution: env.execution!, authenticator: new SyntheticAuthenticator(), standInProviders: true,
    askProgram: async (program, args) => { asked.push(`${program} ${args.join(" ")}`); if (program === "codex") throw new Error("the vendor's program (codex.exe) was not found"); return { code: 0, out: "2.1.354 (Claude Code)" }; },
    ollama: async (path) => (path === "/api/version" ? { status: 200, json: { version: "0.12.6" } } : path === "/api/tags" ? { status: 200, json: { models: [{ name: "qwen3:8b", details: { family: "qwen3", parameter_size: "8.2B" } }] } } : { status: 200, json: {} }),
  });
    const before = service.describe([], null).catalogue;
    assert.deepEqual(before.providers.map((p) => [p.id, p.kind, p.unavailable === null, p.found]), [["nexus-standin", "standin", true, null], ["claude-code", "native", true, null], ["codex", "native", false, null], ["ollama", "mediated", false, null]]);
    await service.discover();
    assert.deepEqual(asked, ["claude --version", "codex --version"]);
    const after = service.describe([], null).catalogue;
    assert.deepEqual(after.providers.map((p) => [p.id, p.unavailable === null, p.found?.version ?? null]), [["nexus-standin", true, null], ["claude-code", true, "2.1.354"], ["codex", false, null], ["ollama", true, "0.12.6"]]);
    assert.match(after.providers.find((p) => p.id === "codex")!.unavailable!, /Codex was not found/);
    assert.deepEqual(after.models.filter((m) => m.providerId === "ollama").map((m) => [m.id, m.name, m.chargeable]), [["qwen3:8b", "qwen3:8b (8.2B, qwen3)", false]]);
    assert.deepEqual(after.uses.ollama!.reads.tools, ["list_files", "read_file"]);
    const { id } = service.saveConnection(SYNTHETIC_OWNER, { name: "Local reader", providerId: "ollama", modelId: "qwen3:8b", tools: [...after.uses.ollama!.reads.tools] });
    const made = () => service!.describe([], null).connections.find((c) => c.id === id)!;
    assert.deepEqual([made().values.adapterId, made().values.runtime, made().values.transport, made().readiness.ready], ["ollama", "0.12.6", "live", false]);
    assert.deepEqual(made().readiness.steps.filter((x) => !x.passed).map((x) => [x.gate, x.who]), [["owner-approval", "owner"], ["live-authorisation", "owner"]], "all that is missing is the owner's consent");
    assert.deepEqual(made().compatibility.map((r) => [r.role, r.usable]), [["architect", true], ["implementer", false], ["reviewer", true]]);
    service.consent(SYNTHETIC_OWNER, id, { runs: 20, days: 7 });
    assert.equal(made().readiness.ready, true, "no separate check is asked for: the first run is the check");
  } finally { service?.close(); await env.closeExecution(); env.close(); }
});

// NEXUS-15C, F2: the demonstration as main.ts builds it. Its owner is a stand-in, and nothing it approves authorises a real provider.
test("F2: in a demonstration a real provider connection can be looked at, and cannot be consented to, authorised or made ready", async () => {
  const s = await start(false);
  const LIVE = { name: "Demo Claude", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true };
  const { id } = await s.done("provider-connection-save", LIVE);
  const ack = { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase };
  const refused = await s.post("provider-consent", { id, runs: 1, days: 1, acknowledgement: ack });
  assert.equal(refused.body.error?.code, "LIVE_NOT_AUTHORISED");
  assert.match(refused.body.error!.message, /demonstration owner cannot give consent for a real provider/);
  assert.equal((await s.post("provider-live-authorise", { id, runs: 1, hours: 1 })).body.error?.code, "LIVE_NOT_AUTHORISED");
  const after = (await s.model()).connections.find((c) => c.id === id)!;
  assert.deepEqual([after.consent, after.readiness.ready], [null, false]);
  assert.notEqual((await s.post("provider-check", { id, acceptCharges: true })).status, 200, "and nothing of it is started for a check");
  // The stand-in is what a demonstration is for.
  const plain = await s.done("provider-connection-save", { name: "Plain", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["read_file"] });
  await s.done("provider-consent", { id: plain.id, days: 1 });
  await s.close();
});

// NEXUS-15C, F4 and F8: what a run is set up with, as the service records it. Nothing is run: only the record of the configuration is made.
test("F4, F8: a run on a real connection is recorded under its real provider, model and billing, with the effort of the model that was found", async () => {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true, standInProviders: true });
  mkdirSync(join(dir, "look"), { recursive: true });
  let service: ProviderService | undefined;
  try {
    service = new ProviderService({
      db: env.db, dir: join(dir, "look"), execution: env.execution!, authenticator: new SyntheticAuthenticator(), standInProviders: true,
      askProgram: async (program) => ({ code: 0, out: program === "codex" ? "codex-cli 0.99.1" : "2.1.354 (Claude Code)" }),
      ollama: async (path) => (path === "/api/version" ? { status: 200, json: { version: "0.12.6" } } : path === "/api/tags" ? { status: 200, json: { models: [{ name: "qwen3:8b", details: { family: "qwen3", parameter_size: "8.2B" } }] } }
        : { status: 200, json: { thinking: { values: ["low", "high"] } } }),
    });
    await service.discover();
    const listed = service.describe([], null).catalogue;
    assert.deepEqual(listed.models.filter((m) => m.providerId === "ollama").map((m) => [m.id, m.source, m.efforts]), [["qwen3:8b", "discovered", ["low", "high"]]]);
    assert.deepEqual([...new Set(listed.models.filter((m) => m.providerId === "claude-code" || m.providerId === "codex").map((m) => m.source))], ["documented"], "built-in names are suggestions from the documentation, not findings");
    assert.deepEqual(listed.providers.map((p) => [p.id, p.modelListing]), [["nexus-standin", null], ["claude-code", "none-documented"], ["codex", "none-documented"], ["ollama", "listed"]]);

    const ollama = service.saveConnection(SYNTHETIC_OWNER, { name: "Local", providerId: "ollama", modelId: "qwen3:8b", effort: "high", tools: ["list_files", "read_file"] }).id;
    const claude = service.saveConnection(SYNTHETIC_OWNER, { name: "Typed", providerId: "claude-code", modelId: "claude-opus-9", customModel: true, effort: "xhigh", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true }).id;
    const codex = service.saveConnection(SYNTHETIC_OWNER, { name: "Codex", providerId: "codex", modelId: "default", effort: "medium", tools: [], nativeTools: ["ReadOnlyCommand"], permissionMode: "dontAsk", acceptCharges: true }).id;
    const standIn = service.saveConnection(SYNTHETIC_OWNER, { name: "Plain", providerId: "nexus-standin", modelId: "synthetic-model-1", tools: ["read_file"] }).id;
    const recorded = (runId: string, connectionId: string) => {
      service!.recordConfiguration({ runId, projectId: "P-x", assignmentId: "A-1", role: "reviewer", step: "INDEPENDENT_REVIEW", task: { texts: ["Review the change."], cycle: 0 } } as never, connectionId);
      const config = JSON.parse((env.db.prepare("SELECT value FROM meta WHERE key=?").get(`run_config:${runId}`) as { value: string }).value) as Record<string, unknown>;
      return { config, effort: runEffort(env.db, runId)! };
    };
    const o = recorded("RUN-o", ollama);
    assert.deepEqual([o.config.providerId, o.config.providerName, o.config.modelId, o.config.billing, o.config.units, o.config.providerRun, o.config.modelSource], ["ollama", "Ollama (models on this computer)", "qwen3:8b", "local", 0, "live", "discovered"]);
    assert.deepEqual([o.effort.providerId, o.effort.mode, o.effort.applied], ["ollama", "local-exempt", "high"], "a model found on this computer keeps its local classification and the setting chosen for it");
    const c = recorded("RUN-c", claude);
    assert.deepEqual([c.config.providerId, c.config.providerName, c.config.modelId, c.config.billing, c.config.providerRun, c.config.modelSource], ["claude-code", "Claude Code", "claude-opus-9", "subscription", "live", "manual"]);
    assert.deepEqual([c.effort.providerId, c.effort.status, c.effort.applied], ["claude-code", "chosen", "xhigh"], "a model typed by hand is asked with the setting the owner chose");
    const x = recorded("RUN-x", codex);
    assert.deepEqual([x.config.providerId, x.config.providerName, x.config.billing, x.config.modelSource, x.effort.applied], ["codex", "OpenAI Codex", "subscription", "documented", "medium"]);
    const s = recorded("RUN-s", standIn);
    assert.deepEqual([s.config.providerId, s.config.providerName, s.config.billing, s.config.providerRun], ["nexus-standin", "NEXUS stand-in (SYNTHETIC)", "local", "synthetic"], "the stand-in is still recorded as the stand-in");
  } finally { service?.close(); await env.closeExecution(); env.close(); }
});

// NEXUS-15C, second delta, F2: a demonstration folder that an earlier version left with a live consent in it, opened by this version.
test("F2 (upgrade): a demonstration whose record holds a live consent from before the correction opens with none: not ready, nothing to use, and the page model says so", async () => {
  const dir = scratchDir();
  dirs.add(dir);
  const LIVE = { name: "Kept Claude", providerId: "claude-code", modelId: "claude-sonnet-5-5", effort: "low", tools: [], nativeTools: ["Read"], permissionMode: "dontAsk", acceptCharges: true };
  // The earlier behaviour, reproduced: the stand-in owner's consent is accepted and kept.
  const old = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true, standInProviders: true });
  const id = old.providers!.saveConnection(old.credential, LIVE).id;
  old.providers!.consent(old.credential, id, { acknowledgement: { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase }, runs: 5, days: 7 });
  assert.equal(old.providers!.describe([], null).connections.find((c) => c.id === id)!.readiness.ready, true);
  // As that version wrote it: without a word on how the owner was known.
  old.providers!.store.saveLiveConsents(old.providers!.store.liveConsents().map(({ assurance: _a, ...rest }) => rest));
  await old.closeExecution();
  old.close();

  const now = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  try {
    const c = now.providers!.describe([], null).connections.find((x) => x.id === id)!;
    assert.ok(c, "the connection itself is still there to look at");
    assert.deepEqual([c.consent, c.readiness.ready, c.inFlight], [null, false, 0]);
    assert.deepEqual(now.providers!.store.liveConsents(), []);
    await assert.rejects(now.providers!.check(id, true), (e: { code?: string }) => e.code === "LIVE_NOT_AUTHORISED");
    assert.ok(now.providers!.store.decisions(id).some((d) => d.code === "DEMONSTRATION_CONSENT_NOT_RESTORED"), "and it is on record that it was not restored");
  } finally { await now.closeExecution(); now.close(); }
});
