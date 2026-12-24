// NEXUS-15C: one regression test (or more) for each finding of the independent review of cb0f726, F1 to F9.
// SYNTHETIC throughout: scripted launchers, a scripted HTTP interface, scripted adapters. No program is started, no model is called, no network is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runAll } from "../../src/cleanup.ts";
import { configurationDigest, connectionReadiness, nativeRulesFor, type Connection } from "../../src/capabilities/connection.ts";
import { documentSchemaNamed, taskWithContract } from "../../src/adapters/claude-code/envelope.ts";
import type { NativeLauncher } from "../../src/adapters/claude-code/native-adapter.ts";
import { CODEX_STANDARD_NOTE, codexAdapter } from "../../src/adapters/codex/adapter.ts";
import { ollamaAdapter, type HttpReply, type OllamaHttp } from "../../src/adapters/ollama/adapter.ts";
import type { Principal, OwnerAuthenticator } from "../../src/approvals.ts";
import { connectionEffort } from "../../src/effort/store.ts";
import { DEFAULT_EFFORT_SETTINGS } from "../../src/effort/policy.ts";
import { CATALOGUE, catalogueWith, modelOf, modelSource, type FoundProvider } from "../../src/providers/catalogue.ts";
import { lookForProviders } from "../../src/providers/discovery.ts";
import type { ProviderEvent, ToolPort } from "../../src/providers/types.ts";
import { ProviderConnections } from "../../src/runner/connections.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { validate, type SchemaName } from "../../src/schemas.ts";
import { standardDisclosureDigest, STANDARD_DISCLOSURE } from "../../src/standard/disclosure.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, scripted, started } from "../providers/kit.ts";

const NOW = "2026-12-21T12:00:00.000Z";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const j = (o: unknown): string => JSON.stringify(o);
const noTools: ToolPort = { definitions: () => [], call: async () => ({ ok: false, content: "" }) };
async function all(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> { const out: ProviderEvent[] = []; for await (const e of events) out.push(e); return out; }
const code = (name: string) => (e: unknown) => (e as { code?: string }).code === name;
const ACK = { disclosure: standardDisclosureDigest(), phrase: STANDARD_DISCLOSURE.phrase };
const ORDINARY = async () => ({ state: "not-elevated" as const, integrity: null, reason: "" });

const claude = (over: Partial<Connection> = {}): Connection => ({
  id: "CONN-live", adapterId: "claude-code", transport: "live", model: "claude-sonnet-5-5", runtime: "9.9.9", effort: "low", tools: [], billingAllowed: ["subscription"], programs: "native",
  isolationBackend: null, providerEgress: "unrestricted-accepted", execution: "native", nativeTools: ["Read"], permissionMode: "dontAsk", riskDisclosure: standardDisclosureDigest(), ...over,
});
const codex = (over: Partial<Connection> = {}): Connection => claude({ id: "CONN-c", adapterId: "codex", model: "default", runtime: "0.99.1", nativeTools: ["ReadOnlyCommand", "Command", "Edit"], ...over });
const local = (over: Partial<Connection> = {}): Connection => ({
  id: "CONN-o", adapterId: "ollama", transport: "live", model: "qwen3:8b", runtime: "0.12.6", tools: ["read_file"], billingAllowed: ["local"], programs: "none", isolationBackend: null,
  providerEgress: "unrestricted-accepted", ...over,
});

function codexRig(lines: string[], o: { connection?: Connection; role?: "architect" | "implementer" | "reviewer"; status?: string } = {}) {
  const seen = { launches: [] as Array<Parameters<NativeLauncher["launch"]>[0]>, asked: [] as string[][] };
  const launcher: NativeLauncher = { launch: (spec) => { seen.launches.push(spec); return { lines: (async function* () { yield* lines; })(), exited: Promise.resolve({ code: 0, signal: null }), kill: async () => {} }; } };
  const adapter = codexAdapter({
    launcher, rightsProblem: async () => null, rulesProblem: async () => null, connection: o.connection ?? codex(), role: o.role ?? "implementer", workspaceRoot: "C:\\work\\project", timeoutMs: 60_000, envSource: () => ({ PATH: "C:\\bin" }),
    ask: async (args) => { seen.asked.push(args); return args[0] === "--version" ? { code: 0, out: "codex-cli 0.99.1" } : { code: 0, out: o.status ?? "Logged in using ChatGPT" }; },
  });
  return { adapter, seen };
}
const CODEX_STREAM = [j({ type: "thread.started", thread_id: "t" }), j({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "{\"ok\":true}" } }), j({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 2 } })];

const TAGS = { models: [{ name: "qwen3:8b", details: { family: "qwen3", parameter_size: "8.2B" } }] };
function ollamaRig(replies: unknown[], show: unknown = {}) {
  const sent: Array<{ path: string; body: unknown }> = [];
  const http: OllamaHttp = async (path, body): Promise<HttpReply> => {
    sent.push({ path, body: body === undefined ? undefined : structuredClone(body) });
    if (path === "/api/version") return { status: 200, json: { version: "0.12.6" } };
    if (path === "/api/tags") return { status: 200, json: TAGS };
    if (path === "/api/show") return { status: 200, json: show };
    return { status: 200, json: replies.shift() ?? { error: "nothing more" } };
  };
  return { http, sent };
}

/** A book of connections over a real store, with the adapter a test gives it. */
function book(o: { adapter?: (c: Connection) => ReturnType<typeof scripted>; authenticator?: OwnerAuthenticator; standIns?: boolean } = {}) {
  const t = tempDir("n15c-");
  const store = new ProviderStore(join(t.dir, "providers.db"), () => NOW);
  const b = new ProviderConnections({
    store, authenticator: o.authenticator ?? new SyntheticAuthenticator(), now: () => NOW, rights: ORDINARY, ...(o.standIns === false ? {} : { standInProviders: true }),
    adapter: (_owner, c) => { if (!o.adapter) throw new Error("no program is started"); return o.adapter(c); },
  });
  return { b, store, close: () => runAll(() => store.close(), t.cleanup) };
}

// ---- F1 ----

test("F1: Codex signed in with an API key is given NO task on a connection approved for a subscription, as a run and as a check", async () => {
  const rig = codexRig(CODEX_STREAM, { status: "Logged in using an API key - sk-****" });
  const events = await all(rig.adapter.start({ runId: "R", model: "default", prompt: "the task", signal: new AbortController().signal }, noTools).events);
  assert.equal(rig.seen.launches.length, 0, "zero task launches");
  assert.deepEqual(rig.seen.asked, [["--version"], ["login", "status"]], "only the two questions that call no model");
  assert.deepEqual([events.length, events[0]!.type, (events[0] as { blocked: boolean }).blocked], [1, "failed", true]);
  // The explicit check takes the same path: nothing is launched, and the check records a failure, not a billing source that passed.
  const checkRig = codexRig(CODEX_STREAM, { status: "Logged in using an API key - sk-****" });
  const k = book({ adapter: () => checkRig.adapter as never });
  try {
    k.b.consent(SYNTHETIC_OWNER, codex(), { acknowledgement: ACK, runs: 1, days: 1 });
    const facts = await k.b.check(codex());
    assert.equal(checkRig.seen.launches.length, 0);
    assert.equal(facts.billing?.result, "failed");
  } finally { await k.close(); }
});

// ---- F2 ----

test("F2: a demonstration owner cannot consent to, or authorise, a real provider; the signed-in owner can; stand-ins stay usable in a demonstration", async () => {
  const demo = book({ standIns: false });
  try {
    for (const c of [claude(), codex(), local()]) {
      assert.throws(() => demo.b.consent(SYNTHETIC_OWNER, c, { acknowledgement: ACK, runs: 1, days: 1 }), code("LIVE_NOT_AUTHORISED"), c.adapterId);
      assert.equal(demo.b.admissions.current(c), null, "nothing was admitted");
      assert.equal(demo.b.readiness(c).ready, false);
    }
    assert.throws(() => demo.b.authoriseLive(SYNTHETIC_OWNER, claude(), 1, 1), code("LIVE_NOT_AUTHORISED"));
    assert.match((() => { try { demo.b.consent(SYNTHETIC_OWNER, claude(), { acknowledgement: ACK, runs: 1, days: 1 }); return ""; } catch (e) { return (e as Error).message; } })(), /demonstration owner cannot give consent for a real provider.*operational mode/);
    await assert.rejects(demo.b.check(claude()), code("LIVE_NOT_AUTHORISED"), "and with no consent there is no check either");
    // NEXUS's own stand-in is what a demonstration is for.
    const standIn: Connection = { id: "CONN-s", adapterId: "synthetic-process", transport: "synthetic", model: "synthetic-model-1", runtime: "synthetic-1", tools: ["read_file"], billingAllowed: ["local"], programs: "none", isolationBackend: null, providerEgress: "unrestricted-accepted" };
    assert.equal(demo.b.consent(SYNTHETIC_OWNER, standIn, { days: 1 }).runsLeft, null);
  } finally { await demo.close(); }
  // Operational mode: the owner who signed in, within the signed-in session.
  const owner: Principal = { kind: "owner", id: "owner-1", assurance: "authenticated", stepUp: "connection.change" };
  const operational = book({ standIns: false, authenticator: { authenticate: (c) => (c === "signed-in" ? owner : null) } });
  try {
    assert.equal(operational.b.consent("signed-in", claude(), { acknowledgement: ACK, runs: 1, days: 1 }).runsLeft, 1, "exactly one run can be consented to");
  } finally { await operational.close(); }
});

// ---- F3 ----

test("F3: taking the consent back stops a check in flight, says how many operations it told to stop, and records nothing of the check", async () => {
  let adapter: ReturnType<typeof scripted> | undefined;
  const k = book({ adapter: () => (adapter = scripted([started({ tools: [], permissionMode: "dontAsk" }), { hang: true }, completed()], "live", "claude-code")) });
  const c = claude();
  try {
    k.b.consent(SYNTHETIC_OWNER, c, { acknowledgement: ACK, runs: 2, days: 1 });
    const checking = k.b.check(c);
    const settled = checking.then(() => "completed", (e: { code?: string }) => e.code ?? "error");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(adapter?.starts, 1);
    assert.deepEqual(k.b.withdraw(SYNTHETIC_OWNER, c), { stopped: 1 });
    assert.equal(await settled, "NOT_APPROVED");
    assert.ok((adapter?.cancels ?? 0) >= 1, "the check's program was told to end");
    assert.equal(k.b.facts(c).authentication, undefined, "a check that was stopped is not an answer");
    assert.equal(k.b.admissions.current(c), null);
    assert.deepEqual(k.b.withdraw(SYNTHETIC_OWNER, c), { stopped: 0 }, "with nothing in flight, none is said to have been stopped");
  } finally { await k.close(); }
});

test("F3: a check ends at a billing source the owner did not approve, as a run does, before anything more is asked", async () => {
  let asked = 0;
  let adapter: ReturnType<typeof scripted> | undefined;
  const k = book({ adapter: () => (adapter = scripted([started({ tools: [], permissionMode: "dontAsk", billing: "api-key" }), { run: () => { asked += 1; } }, completed()], "live", "claude-code")) });
  const c = claude();
  try {
    k.b.consent(SYNTHETIC_OWNER, c, { acknowledgement: ACK, runs: 1, days: 1 });
    const facts = await k.b.check(c);
    assert.equal(asked, 0, "the check did not go on past the start report");
    assert.ok((adapter?.cancels ?? 0) >= 1);
    assert.deepEqual([facts.billing?.result, facts.authentication?.result], ["failed", "failed"]);
    assert.match(facts.billing!.detail, /billing source is api-key, which is not allowed/);
  } finally { await k.close(); }
});

// ---- F4 ----

const FOUND: FoundProvider[] = [{ providerId: "ollama", at: NOW, installed: true, version: "0.12.6", note: "", models: [
  { providerId: "ollama", id: "qwen3:8b", name: "qwen3:8b", efforts: ["low", "high"], inference: "local", billing: "local", chargeable: false, reportsUsage: true },
  // The same name as a model of another provider: it must never be read as that one.
  { providerId: "ollama", id: "claude-sonnet-5-5", name: "a local model that happens to share a name", efforts: [], inference: "local", billing: "local", chargeable: false, reportsUsage: true },
] }];

test("F4: effort is decided from the connection's own provider and model: what was discovered is kept, a typed model keeps its setting, and a shared name is not confused", async () => {
  const catalogue = catalogueWith(FOUND);
  const decide = (c: Connection, cat = catalogue) => connectionEffort({ connection: c, role: "implementer", task: { step: "IMPLEMENTATION", texts: ["Change the greeting."], cycle: 0 }, settings: DEFAULT_EFFORT_SETTINGS, grant: null, catalogue: cat });
  // A model Ollama listed on this computer, with the reasoning settings Ollama said it takes: local inference, its setting left as the owner chose it.
  const discovered = decide(local({ effort: "high" }));
  assert.deepEqual([discovered.mode, discovered.status, discovered.applied], ["local-exempt", "exempt", "high"]);
  assert.deepEqual([modelOf(local(), catalogue)?.inference, modelSource(modelOf(local(), catalogue)!)], ["local", "discovered"]);
  // The static list alone knows nothing of it and would take the provider's own word for any model: still local, never the hosted default.
  assert.equal(decide(local({ effort: "high" }), CATALOGUE).mode, "local-exempt");
  // A model typed by hand keeps the setting the owner chose for it.
  const typed = claude({ model: "claude-opus-9", effort: "xhigh" });
  assert.equal(modelSource(modelOf(typed, catalogue)!), "manual");
  assert.deepEqual([decide(typed).status, decide(typed).applied], ["chosen", "xhigh"]);
  // The same identifier under two providers resolves under each one's own definition.
  assert.deepEqual([modelOf(claude(), catalogue)?.providerId, modelOf(local({ model: "claude-sonnet-5-5" }), catalogue)?.providerId], ["claude-code", "ollama"]);
  assert.equal(decide(local({ model: "claude-sonnet-5-5", effort: "automatic" })).mode, "local-exempt", "a local model is not put under hosted automatic effort because a hosted model shares its name");
  assert.equal(decide(claude({ effort: "automatic" })).mode, "auto");

  // And what was decided is what the adapter is asked with.
  const o = ollamaRig([{ message: { content: "{\"ok\":true}" }, done: true }]);
  await all(ollamaAdapter({ http: o.http }).start({ runId: "R", model: "qwen3:8b", prompt: "p", effort: discovered.applied!, signal: new AbortController().signal }, noTools).events);
  assert.equal((o.sent.find((x) => x.path === "/api/chat")!.body as { think: string }).think, "high");
  const rig = codexRig(CODEX_STREAM);
  await all(rig.adapter.start({ runId: "R", model: "gpt-new-model", prompt: "p", effort: decide(codex({ model: "gpt-new-model", effort: "xhigh" })).applied!, signal: new AbortController().signal }, noTools).events);
  assert.ok(rig.seen.launches[0]!.args.includes('model_reasoning_effort="xhigh"'), rig.seen.launches[0]!.args.join(" "));
});

// ---- F5 ----

test("F5: what Codex was asked for, what NEXUS found out beforehand and what the run reported are kept apart, in the start report and in the evidence", async () => {
  const rig = codexRig([CODEX_STREAM[0]!, j({ type: "item.completed", item: { id: "c1", type: "command_execution" } }), ...CODEX_STREAM.slice(1)], { role: "reviewer" });
  const events = await all(rig.adapter.start({ runId: "R", model: "default", prompt: "p", signal: new AbortController().signal }, noTools).events);
  const start = events[0] as Extract<ProviderEvent, { type: "started" }>;
  assert.deepEqual(start.basis, { model: "configured", permissionMode: "configured", runtime: "detected", billing: "detected", tools: "unreported" });
  assert.deepEqual(start.context, ["codex-sandbox:read-only"], "the sandbox NEXUS selected is recorded as selected");
  // A command in the read-only sandbox is a command, named as one; it is not called reading a file.
  assert.deepEqual(events.filter((e) => e.type === "foreign-tool"), [{ type: "foreign-tool", name: "ReadOnlyCommand" }]);
  assert.deepEqual(nativeRulesFor(["ReadOnlyCommand", "Command", "Edit"], "reviewer"), ["ReadOnlyCommand"], "a reviewer keeps the read-only command, and neither the other command nor editing");

  const k = book();
  try {
    k.b.observed(codex(), start);
    const f = k.b.facts(codex());
    assert.deepEqual([f.model?.basis, f.authentication?.basis, f.billing?.basis, f.toolMediation?.basis], ["configured", "detected", "detected", "unreported"]);
    assert.match(f.model!.detail, /NEXUS asked for default; the program does not say which model answered/);
    assert.match(f.toolMediation!.detail, /reports no list of its tools/);
    const gates = connectionReadiness(codex(), { ...f, liveAdmission: true, approval: { by: "owner", configuration: configurationDigest(codex()), expiresAt: "2026-12-26T00:00:00.000Z" } }).gates;
    assert.match(gates.find((g) => g.id === "model")!.detail, /as NEXUS set it at the last launch; the program does not report it/);
    assert.doesNotMatch(j(gates.filter((g) => ["model", "authentication", "billing", "tool-mediation"].includes(g.id))), /reported by the program/, "nothing Codex did not report is shown as reported");
  } finally { await k.close(); }
  // The owner is told that no prompt of Codex's is in force, beside the shared text and in the page that asks for consent.
  assert.match(CODEX_STANDARD_NOTE.join(" "), /asks nobody.*None of its permission prompts is in force/);
  assert.deepEqual(CATALOGUE.providers.find((p) => p.id === "codex")!.standardNote, CODEX_STANDARD_NOTE);
  assert.match(readFileSync(join(ROOT, "ui", "public", "providers-runs.js"), "utf8"), /standardNote/);
});

// ---- F6 ----

test("F6: an alias passes the evidence as it passes a run; Ollama is not said to have signed in; a provider that was looked for and not found makes no new connection", async () => {
  const k = book();
  try {
    const alias = claude({ model: "opus" });
    k.b.observed(alias, started({ model: "claude-opus-5-6", tools: [], permissionMode: "dontAsk" }) as never);
    assert.deepEqual([k.b.facts(alias).model?.result, k.b.facts(alias).model?.model, k.b.facts(alias).model?.basis], ["passed", "claude-opus-5-6", "observed"]);
    k.b.observed(claude({ id: "CONN-x", model: "opus" }), started({ model: "claude-sonnet-5-6", tools: [], permissionMode: "dontAsk" }) as never);
    assert.equal(k.b.facts(claude({ id: "CONN-x", model: "opus" })).model?.result, "failed", "another family is another model");

    k.b.observed(local(), { type: "started", model: "qwen3:8b", runtime: "0.12.6", billing: "local", tools: ["read_file"], foreign: [], basis: { model: "detected", runtime: "detected", billing: "detected", tools: "configured" } });
    const f = k.b.facts(local());
    assert.deepEqual([f.authentication?.basis, f.model?.basis, f.billing?.basis, f.toolMediation?.basis], ["configured", "detected", "detected", "configured"]);
    assert.match(f.authentication!.detail, /needs no sign-in: none was made and none was checked/);
    assert.doesNotMatch(f.authentication!.detail, /signed in by the owner/);
    // The record is NEXUS's own check, made for a live connection as for any other.
    assert.equal(k.b.readiness(local()).gates.find((g) => g.id === "records")!.passed, true);
    assert.deepEqual(connectionReadiness(local(), { ...f, records: { result: "failed", basis: "observed", detail: "an entry could not be read back" } }).gates.filter((g) => !g.passed).map((g) => g.id), ["records", "owner-approval", "live-authorisation"]);
  } finally { await k.close(); }
  const found = await lookForProviders({ now: () => NOW, http: ollamaRig([]).http, ask: async () => { throw new Error("not found in the folders of the PATH"); } });
  const after = catalogueWith(found);
  assert.match(after.providers.find((p) => p.id === "claude-code")!.unavailable ?? "", /Claude Code was not found/);
  assert.equal(CATALOGUE.providers.find((p) => p.id === "claude-code")!.unavailable, null, "before NEXUS has looked, nothing is claimed either way");
});

// ---- F7 ----

const DOCUMENTS = {
  "nexus.implementation-assignment/1": { schema: "nexus.implementation-assignment/1", assignmentId: "A-1", projectId: "P-1", requirementsSnapshot: { id: "RS-1", version: 1, digest: `sha256:${"a".repeat(64)}` }, summary: "s", tasks: [{ id: "T1", description: "d", requirementIds: ["R1"] }], workspace: { root: ".", allowedPaths: ["src"] } },
  "nexus.implementation-report/1": { schema: "nexus.implementation-report/1", assignmentId: "A-1", sessionId: "S-1", status: "completed", summary: "s", changes: [{ path: "src/a.ts", description: "d" }], requirementCoverage: [{ requirementId: "R1", status: "implemented", evidence: [{ kind: "file", ref: "src/a.ts" }] }] },
  "nexus.review-findings/1": { schema: "nexus.review-findings/1", assignmentId: "A-1", sessionId: "S-1", candidateId: "C-1", verdict: "pass", findings: [] },
  "nexus.verification-result/1": { schema: "nexus.verification-result/1", assignmentId: "A-1", sessionId: "S-1", candidateId: "C-1", overall: "pass", results: [{ requirementId: "R1", result: "met", evidence: [{ kind: "file", ref: "src/a.ts" }] }] },
} as const;
/** The engine's own name for each document: the validation every handover passes (schemas.ts). */
const ENGINE: Readonly<Record<string, SchemaName>> = { "nexus.implementation-assignment/1": "implementationAssignment", "nexus.implementation-report/1": "implementationReport", "nexus.review-findings/1": "reviewFindings", "nexus.verification-result/1": "verificationResult" };
const task = (answer: string): string => j({ schema: "nexus.provider-task/1", role: "reviewer", step: "INDEPENDENT_REVIEW", answer, input: {} });

test("F7: Codex and Ollama are given the structure of the document each role answers with, and what comes back is judged by the engine's own schemas", async () => {
  for (const [name, doc] of Object.entries(DOCUMENTS)) {
    const schema = documentSchemaNamed(name)!;
    assert.ok(taskWithContract(task(name)).includes(j(schema)), `${name}: the task carries the document's JSON Schema, not only its name`);
    assert.equal(validate(ENGINE[name]!, doc).ok, true, `${name}: the sample is a document the engine accepts`);

    const rig = codexRig([CODEX_STREAM[0]!, j({ type: "item.completed", item: { id: "m", type: "agent_message", text: "```json\n" + j(doc) + "\n```" } }), CODEX_STREAM[2]!]);
    const viaCodex = await all(rig.adapter.start({ runId: "R", model: "default", prompt: task(name), signal: new AbortController().signal }, noTools).events);
    assert.ok(rig.seen.launches[0]!.input.includes(j(schema)), `${name}: Codex is given the schema with its task`);
    assert.equal(validate(ENGINE[name]!, (viaCodex.at(-1) as { output: unknown }).output).ok, true, `${name}: Codex's answer passes the handover validation`);

    // Ollama: a first answer in prose is asked for again, with Ollama's own `format` holding it to the schema.
    const o = ollamaRig([{ message: { content: "All good, I think." }, done: true }, { message: { content: j(doc) }, done: true }]);
    const viaOllama = await all(ollamaAdapter({ http: o.http }).start({ runId: "R", model: "qwen3:8b", prompt: task(name), signal: new AbortController().signal }, noTools).events);
    const chats = o.sent.filter((x) => x.path === "/api/chat").map((x) => x.body as { messages: Array<{ content: string }>; format?: unknown; tools?: unknown });
    assert.ok(chats[0]!.messages[0]!.content.includes(j(schema)), `${name}: Ollama is given the schema with its task`);
    assert.deepEqual([chats.length, chats[0]!.format, chats[1]!.format, chats[1]!.tools], [2, undefined, schema, undefined]);
    assert.equal(validate(ENGINE[name]!, (viaOllama.at(-1) as { output: unknown }).output).ok, true, `${name}: Ollama's answer passes the handover validation`);
  }
  // What does not fit is still what the engine refuses: neither adapter makes a document of prose.
  const prose = ollamaRig([{ message: { content: "no" }, done: true }, { message: { content: "still no" }, done: true }]);
  const out = await all(ollamaAdapter({ http: prose.http }).start({ runId: "R", model: "qwen3:8b", prompt: task("nexus.review-findings/1"), signal: new AbortController().signal }, noTools).events);
  assert.equal(validate("reviewFindings", (out.at(-1) as { output: unknown }).output).ok, false);
  // A task that names no document (a connection check) is sent as it is.
  assert.equal(taskWithContract(j({ step: "PROBE" })), j({ step: "PROBE" }));
});

// ---- F9 ----

test("F9: the README, the guide and the confirmation wording say what is implemented, and nothing calls a real connection synthetic", () => {
  const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");
  const readme = read("README.md");
  assert.doesNotMatch(readme, /No real provider can be activated/);
  assert.doesNotMatch(readme, /Every agent is simulated\. No AI model is called/);
  // Delivery corrective delta: Q8 ran Codex, Claude Code and Ollama live; what it did not show is still said.
  assert.match(readme, /Codex as Architect \(plan and final verification\), Claude Code as Implementer and Ollama as Reviewer/);
  assert.match(readme, /Codex has not been run live as Implementer or Reviewer, nor Ollama as Architect or Implementer/);
  assert.match(readme, /read your whole disk/);
  assert.doesNotMatch(readme + read("docs/providers.md") + read("docs/quick-start.md"), /never run on a real installation|never run for real|not yet been run on a real installation/);
  assert.match(read("docs/security.md"), /Enforcement by the `elevated` sandbox is not proven/);
  // The guide is a folder of chapters: what it says is looked for in all of them together.
  const guide = readdirSync(join(ROOT, "docs/user-guide")).filter((f) => f.endsWith(".md")).map((f) => read(`docs/user-guide/${f}`)).join("\n");
  assert.match(guide, /told to stop/, "withdrawal is described as telling what runs to stop, not as a guarantee that it has ended");
  assert.match(guide, /Codex does not report which model answered/);
  assert.match(guide, /no number of runs/, "consent asks for no run count (approval and workflow corrections)");
  const confirmation = read("src/ui/confirmation.ts");
  assert.match(confirmation, /This is a REAL provider\. Saving starts nothing/);
  assert.match(confirmation, /a REAL provider: each of this role's steps calls a model/);
  assert.doesNotMatch(confirmation, /"Add a provider connection"\}\. SYNTHETIC/);
  assert.match(read("docs/providers.md"), /Outstanding/);
  // Second delta: the optional live check is said to exist; Codex is subscription only in the documents as in the catalogue; withdrawal while the last run is in flight.
  assert.doesNotMatch(guide, /There is no separate connection test/);
  assert.match(guide, /optional\s+\*\*Run the live check \(one real call\)\*\*/);
  assert.doesNotMatch(guide + read("docs/providers.md"), /approve for the other source|a ChatGPT plan, or an API key/);
  assert.match(guide, /no Codex connection can be approved for an API key/);
  assert.match(guide, /also when that operation used the last run of your consent/);
  const codexModels = CATALOGUE.models.filter((m) => m.providerId === "codex");
  assert.deepEqual([[...new Set(codexModels.map((m) => m.billing))], CATALOGUE.providers.find((p) => p.id === "codex")!.open?.billing], [["subscription"], "subscription"], "what the documents say is what the catalogue offers");
});

// ---- Second delta: F2, what an earlier version kept ----

test("F2 (upgrade): a live consent that a demonstration kept before the correction is not restored, is taken out of what is kept, and starts nothing; an operational one is kept", async () => {
  const t = tempDir("n15c-up-");
  const path = join(t.dir, "providers.db");
  const demo = claude({ id: "CONN-demo" });
  const real = claude({ id: "CONN-real" });
  const orphan = local({ id: "CONN-orphan" });
  const until = "2026-12-28T12:00:00.000Z";
  // As the version before the correction left it: an approval that names how its owner was known, and a kept consent that does not.
  const before = new ProviderStore(path, () => NOW);
  before.addApproval({ id: "APR-demo", connectionId: demo.id, configuration: configurationDigest(demo), connection: demo, by: "synthetic-owner", assurance: "synthetic", expiresAt: until });
  before.addApproval({ id: "APR-real", connectionId: real.id, configuration: configurationDigest(real), connection: real, by: "owner-1", assurance: "authenticated", expiresAt: until });
  before.saveLiveConsents([
    { connectionId: demo.id, configuration: configurationDigest(demo), expiresAt: until, runsLeft: 5, by: "synthetic-owner" },
    { connectionId: real.id, configuration: configurationDigest(real), expiresAt: until, runsLeft: 3, by: "owner-1" },
    // One with no approval beside it: where it came from cannot be shown, so it is not restored.
    { connectionId: orphan.id, configuration: configurationDigest(orphan), expiresAt: until, runsLeft: 2, by: "someone" },
  ]);
  before.close();

  const store = new ProviderStore(path, () => NOW);
  let starts = 0;
  const b = new ProviderConnections({
    store, authenticator: new SyntheticAuthenticator(), now: () => NOW, rights: ORDINARY,
    adapter: () => { starts += 1; return scripted([started({ tools: [], permissionMode: "dontAsk" }), completed()], "live", "claude-code"); },
  });
  try {
    assert.deepEqual([b.admissions.held(demo.id), b.admissions.current(demo), b.admissions.held(orphan.id)], [null, null, null]);
    assert.equal(b.readiness(demo).ready, false);
    assert.equal(b.facts(demo).liveAdmission, false);
    await assert.rejects(b.check(demo), code("LIVE_NOT_AUTHORISED"));
    assert.equal(b.admissions.consume(demo), null, "a run finds nothing to use either");
    assert.equal(starts, 0, "no program was started for it");
    assert.deepEqual(store.liveConsents().map((a) => a.connectionId), [real.id], "what is kept no longer holds them: a later start does not find them again");
    assert.deepEqual(store.decisions(demo.id).map((d) => [d.action, d.outcome, d.code]), [["restore-consent", "rejected", "DEMONSTRATION_CONSENT_NOT_RESTORED"]]);
    // The operational owner's consent, kept by the same earlier version, is still there, whole.
    assert.deepEqual([b.admissions.current(real)?.runsLeft, b.facts(real).liveAdmission], [3, true]);
    await b.check(real);
    assert.deepEqual([starts, b.admissions.current(real)?.runsLeft], [1, 2]);
  } finally { await runAll(() => store.close(), t.cleanup); }
});

test("F2 (upgrade): a new consent says how its owner was known, and a stand-in owner's is not restored at the next start", async () => {
  const t = tempDir("n15c-up2-");
  const path = join(t.dir, "providers.db");
  const c = claude();
  // A test's own book, where stand-in providers are allowed, keeps a stand-in owner's consent.
  const first = new ProviderStore(path, () => NOW);
  new ProviderConnections({ store: first, authenticator: new SyntheticAuthenticator(), now: () => NOW, rights: ORDINARY, standInProviders: true, adapter: () => { throw new Error("nothing is started"); } })
    .consent(SYNTHETIC_OWNER, c, { acknowledgement: ACK, runs: 1, days: 1 });
  assert.deepEqual(first.liveConsents().map((a) => a.assurance), ["synthetic"]);
  first.close();
  // The same record opened as a demonstration is opened: nothing of it authorises anything.
  const store = new ProviderStore(path, () => NOW);
  const b = new ProviderConnections({ store, authenticator: new SyntheticAuthenticator(), now: () => NOW, rights: ORDINARY, adapter: () => { throw new Error("nothing is started"); } });
  try {
    assert.equal(b.admissions.current(c), null);
    await assert.rejects(b.check(c), code("LIVE_NOT_AUTHORISED"));
    assert.deepEqual(store.liveConsents(), []);
  } finally { await runAll(() => store.close(), t.cleanup); }
  // And the signed-in owner's is restored.
  const t2 = tempDir("n15c-up3-");
  const owner: Principal = { kind: "owner", id: "owner-1", assurance: "authenticated", stepUp: "connection.change" };
  const auth: OwnerAuthenticator = { authenticate: (x) => (x === "signed-in" ? owner : null) };
  const s1 = new ProviderStore(join(t2.dir, "providers.db"), () => NOW);
  new ProviderConnections({ store: s1, authenticator: auth, now: () => NOW, rights: ORDINARY, adapter: () => { throw new Error("nothing is started"); } }).consent("signed-in", c, { acknowledgement: ACK, runs: 1, days: 1 });
  s1.close();
  const s2 = new ProviderStore(join(t2.dir, "providers.db"), () => NOW);
  try {
    const again = new ProviderConnections({ store: s2, authenticator: auth, now: () => NOW, rights: ORDINARY, adapter: () => { throw new Error("nothing is started"); } });
    assert.deepEqual([again.admissions.current(c)?.runsLeft, again.admissions.current(c)?.assurance, again.readiness(c).ready], [1, "authenticated", true]);
  } finally { await runAll(() => s2.close(), t2.cleanup); }
});
