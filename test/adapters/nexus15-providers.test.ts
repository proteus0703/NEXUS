/**
 * NEXUS-15: OpenAI Codex and Ollama, and looking for providers. Everything here is offline: Codex's stream is replayed from synthetic lines in
 * the shape its documentation shows, Ollama's HTTP interface is a stand-in, and no vendor's program is started. Neither is installed on the
 * computer this was written on; what only a real run shows is listed in NEXUS-15-FUNCTIONAL-COMPLETION.md.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CODEX_DISABLED, answerDocument, codexAdapter, codexArgs, codexBilling, codexItemTool, codexSandbox, codexVersion, CODEX_WINDOWS_SHELL } from "../../src/adapters/codex/adapter.ts";
import { ollamaAdapter, ollamaModels, type HttpReply, type OllamaHttp } from "../../src/adapters/ollama/adapter.ts";
import type { NativeLauncher } from "../../src/adapters/claude-code/native-adapter.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { CATALOGUE, USE_DEFAULTS, catalogueWith, draftConnection, modelMatches } from "../../src/providers/catalogue.ts";
import { lookForProviders } from "../../src/providers/discovery.ts";
import type { ProviderEvent, ToolPort } from "../../src/providers/types.ts";
import { standardDisclosureDigest } from "../../src/standard/disclosure.ts";

const NOW = "2026-12-21T12:00:00.000Z";
const j = (o: unknown): string => JSON.stringify(o);
const noTools: ToolPort = { definitions: () => [], call: async () => ({ ok: false, content: "" }) };
async function all(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> { const out: ProviderEvent[] = []; for await (const e of events) out.push(e); return out; }

// ---- Codex ----

const codexConnection = (over: Partial<Connection> = {}): Connection => ({
  id: "CONN-c", adapterId: "codex", transport: "live", model: "default", runtime: "0.99.1", tools: [], billingAllowed: ["subscription"], programs: "native", isolationBackend: null,
  providerEgress: "unrestricted-accepted", execution: "native", nativeTools: ["ReadOnlyCommand", "Command", "Edit"], permissionMode: "dontAsk", riskDisclosure: standardDisclosureDigest(), ...over,
});
function codexRig(lines: string[], o: { role?: "architect" | "implementer" | "reviewer"; connection?: Connection; exit?: number; status?: string; version?: string; env?: Record<string, string> } = {}) {
  const seen = { launches: [] as Array<Parameters<NativeLauncher["launch"]>[0]>, asked: [] as string[][], killed: 0 };
  const launcher: NativeLauncher = { launch: (spec) => { seen.launches.push(spec); return { lines: (async function* () { yield* lines; })(), exited: Promise.resolve({ code: o.exit ?? 0, signal: null }), kill: async () => { seen.killed += 1; } }; } };
  const adapter = codexAdapter({
    launcher, rightsProblem: async () => null, rulesProblem: async () => null, connection: o.connection ?? codexConnection(), role: o.role ?? "implementer", workspaceRoot: "C:\\work\\project", timeoutMs: 60_000,
    envSource: () => ({ PATH: "C:\\bin", ["OPENAI_API" + "_KEY"]: "not-passed", ["CODEX_API" + "_KEY"]: "also-not", ...(o.env ?? {}) }),
    ask: async (args) => { seen.asked.push(args); return args[0] === "--version" ? { code: 0, out: o.version ?? "codex-cli 0.99.1" } : { code: 0, out: o.status ?? "Logged in using ChatGPT" }; },
  });
  return { adapter, seen };
}
const STREAM = [
  j({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
  j({ type: "turn.started" }),
  j({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "bash -lc ls", status: "in_progress" } }),
  j({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "bash -lc ls", status: "completed" } }),
  j({ type: "item.completed", item: { id: "item_2", type: "file_change", status: "completed" } }),
  j({ type: "item.completed", item: { id: "item_3", type: "agent_message", text: "{\"ok\":true}" } }),
  j({ type: "turn.completed", usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122, reasoning_output_tokens: 0 } }),
];

test("Codex: the launch is the vendor's non-interactive mode, in its own sandbox by role, asking nobody, with no key of the owner's", async () => {
  const { adapter, seen } = codexRig(STREAM);
  const events = await all(adapter.start({ runId: "R", model: "gpt-6.2-sol", prompt: "the task", effort: "high", signal: new AbortController().signal }, noTools).events);
  const spec = seen.launches[0]!;
  assert.equal(spec.executable, "codex");
  // Q8: the run is started without the owner's configuration (codex-isolation.test.ts says what each of these keeps out).
  const isolation = ["--ignore-user-config", "--no-subagents", ...CODEX_DISABLED.flatMap((f) => ["--disable", f])];
  assert.deepEqual(spec.args, ["exec", "--json", "--color", "never", "--skip-git-repo-check", ...isolation, "--sandbox", "workspace-write", "--cd", "C:\\work\\project", "--model", "gpt-6.2-sol", "-c", 'approval_policy="never"', "-c", 'windows.sandbox="elevated"', "-c", 'web_search="disabled"', "-c", 'model_reasoning_effort="high"', "-"]);
  assert.equal(spec.input, "the task" + (process.platform === "win32" ? CODEX_WINDOWS_SHELL : ""), "the task is given on standard input");
  assert.deepEqual(Object.keys(spec.env), ["PATH"], "no key reaches the program: what pays is the owner's own sign-in");
  assert.equal(spec.args.some((a) => /danger|bypass|yolo|full-auto/.test(a)), false);
  assert.deepEqual(seen.asked, [["--version"], ["login", "status"]]);
  // What Codex did not say itself is marked: the model and the mode are what NEXUS asked for, the version and the sign-in what it found out before.
  assert.deepEqual(events[0], { type: "started", model: "gpt-6.2-sol", runtime: "0.99.1", billing: "subscription", tools: [], foreign: [], permissionMode: "dontAsk", context: ["codex-sandbox:workspace-write"], conversation: "0199a213-81c0-7800-8aa1-bbab2a035a53",
    basis: { model: "configured", permissionMode: "configured", runtime: "detected", billing: "detected", tools: "unreported" } });
  assert.deepEqual(events.slice(1), [
    { type: "foreign-tool", name: "Command", callId: "item_1", input: { command: "bash -lc ls" } }, { type: "tool-result", callId: "item_1", ok: true },
    { type: "foreign-tool", name: "Edit", callId: "item_2", input: {} }, { type: "tool-result", callId: "item_2", ok: true },
    { type: "usage", inputTokens: 24763, outputTokens: 122, costUsdEstimate: null, cachedInputTokens: 24448 },
    { type: "completed", output: { ok: true }, turns: 1 },
  ], "each thing Codex did is reported once, by the rule the owner approved it under");
  assert.equal(adapter.reportsCost, false, "Codex reports tokens, not money: a cost limit cannot be held for it");
  // No model named: Codex uses its own.
  assert.equal(codexArgs({ model: "default", sandbox: "read-only", cwd: "x" }).includes("--model"), false);
});

test("Codex: an Architect and a Reviewer run in the read-only sandbox, whatever the connection names; what they run there is recorded as a command in that sandbox, not as reading", async () => {
  for (const role of ["architect", "reviewer"] as const) {
    const { adapter, seen } = codexRig(STREAM.filter((l) => !l.includes("file_change")), { role });
    const events = await all(adapter.start({ runId: "R", model: "default", prompt: "p", signal: new AbortController().signal }, noTools).events);
    assert.equal(seen.launches[0]!.args[seen.launches[0]!.args.indexOf("--sandbox") + 1], "read-only", role);
    assert.deepEqual(events.filter((e) => e.type === "foreign-tool"), [{ type: "foreign-tool", name: "ReadOnlyCommand", callId: "item_1", input: { command: "bash -lc ls" } }]);
  }
  assert.equal(codexSandbox(["ReadOnlyCommand"], "implementer"), "read-only", "an Implementer whose connection only reads stays read-only");
  assert.equal(codexSandbox(["ReadOnlyCommand", "Edit"], "implementer"), "workspace-write");
  assert.equal(codexItemTool("command_execution", "read-only"), "ReadOnlyCommand");
  assert.deepEqual(["command_execution", "file_change", "web_search", "mcp_tool_call", "reasoning", "todo_list"].map((t) => codexItemTool(t, "workspace-write")), ["Command", "Edit", "WebSearch", "Mcp", null, null]);
});

test("Codex: what it cannot be started for is said plainly, and nothing is started", async () => {
  const start = async (o: Parameters<typeof codexRig>[1], model = "default", effort?: string) => {
    const { adapter, seen } = codexRig(STREAM, o);
    const events = await all(adapter.start({ runId: "R", model, prompt: "p", ...(effort ? { effort } : {}), signal: new AbortController().signal }, noTools).events);
    return { events, launched: seen.launches.length };
  };
  const signedOut = await start({ status: "Not logged in" });
  assert.deepEqual([signedOut.launched, signedOut.events[0]!.type, (signedOut.events[0] as { blocked: boolean }).blocked], [0, "failed", true]);
  assert.match(j(signedOut.events), /open Codex yourself and sign in/);
  assert.match(j((await start({ version: "codex" })).events), /did not say which version/);
  assert.match(j((await start({ connection: codexConnection({ permissionMode: "default" }) })).events), /asks nobody/);
  assert.match(j((await start({}, "default", "enormous")).events), /no reasoning setting called enormous/);
  assert.equal((await start({}, "bad model name")).launched, 0);
  // NEXUS-15C, F1: signed in with an API key, on a connection approved for a subscription: NO task is given to Codex. It is asked its version and
  // its sign-in, which call no model, and nothing else.
  const keyed = await start({ status: "Logged in using an API key - sk-****" });
  assert.deepEqual([keyed.launched, keyed.events.length, keyed.events[0]!.type, (keyed.events[0] as { blocked: boolean }).blocked], [0, 1, "failed", true]);
  assert.match(j(keyed.events), /paid from api-key.*approved for subscription only: nothing was started/);
  // The same sign-in on a connection the owner approved for it runs, and says what pays.
  const approved = await start({ status: "Logged in using an API key - sk-****", connection: codexConnection({ billingAllowed: ["api-key"] }) });
  assert.deepEqual([approved.launched, (approved.events[0] as { billing?: string }).billing], [1, "api-key"]);
});

test("Codex: a failure, a stream with no answer, and a bad exit are failures, never a result", async () => {
  const run = async (lines: string[], exit = 0) => all(codexRig(lines, { exit }).adapter.start({ runId: "R", model: "default", prompt: "p", signal: new AbortController().signal }, noTools).events);
  const failed = await run([STREAM[0]!, j({ type: "turn.failed", error: { message: "You've hit your usage limit." } })]);
  assert.deepEqual(failed.at(-1), { type: "failed", blocked: true, reason: "Codex: You've hit your usage limit." });
  assert.equal(failed.some((e) => e.type === "completed"), false);
  assert.match(j((await run([STREAM[0]!, STREAM[1]!])).at(-1)), /without an answer/);
  assert.match(j((await run(STREAM, 2)).at(-1)), /exit code 2/);
  assert.match(j((await run(["not json", ""])).at(-1)), /without starting a session/);
  assert.equal(codexVersion("codex-cli 1.2.3\n"), "1.2.3");
  assert.equal(codexVersion("nothing"), null);
  assert.deepEqual([codexBilling({ code: 0, out: "Logged in using ChatGPT" }), codexBilling({ code: 0, out: "Logged in using an API key" }), codexBilling({ code: 1, out: "Logged in using ChatGPT" }), codexBilling({ code: 0, out: "ok" })], ["subscription", "api-key", "unknown", "unknown"]);
  assert.deepEqual(answerDocument("Here it is:\n```json\n{\"a\":1}\n```\nDone."), { a: 1 });
  assert.equal(answerDocument("plain words"), "plain words");
});

// ---- Ollama ----

const TAGS = { models: [
  { name: "qwen3:8b", model: "qwen3:8b", size: 5_000_000_000, details: { family: "qwen3", parameter_size: "8.2B" } },
  { name: "gpt-oss:120b-cloud", model: "gpt-oss:120b-cloud", remote_host: "https://ollama.com", remote_model: "gpt-oss:120b", size: 0, details: {} },
] };
function ollamaRig(replies: unknown[], o: { down?: boolean; status?: number } = {}) {
  const sent: Array<{ path: string; body: unknown }> = [];
  const http: OllamaHttp = async (path, body): Promise<HttpReply> => {
    sent.push({ path, body: body === undefined ? undefined : structuredClone(body) });
    if (o.down) throw new Error("connect ECONNREFUSED");
    if (path === "/api/version") return { status: 200, json: { version: "0.12.6" } };
    if (path === "/api/tags") return { status: 200, json: TAGS };
    if (path === "/api/show") return { status: 200, json: (body as { model: string }).model.startsWith("gpt-oss") ? { thinking: { values: ["low", "medium", "high"], default: "medium" }, capabilities: ["completion", "thinking"] } : { thinking: { values: [false, true] } } };
    return { status: o.status ?? 200, json: replies.shift() ?? { error: "nothing more" } };
  };
  return { http, sent };
}
const FILES: ToolPort & { calls: Array<[string, unknown]> } = {
  calls: [],
  definitions: () => [{ name: "read_file", description: "Reads a file of the project.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
  call: async (tool, input) => { FILES.calls.push([tool, input]); return { ok: true, content: "export const a = 1;" }; },
};

test("Ollama: a model on this computer is asked over Ollama's own interface, uses only NEXUS's tools through NEXUS, and costs nothing", async () => {
  FILES.calls.length = 0;
  const { http, sent } = ollamaRig([
    { model: "qwen3:8b", message: { role: "assistant", content: "", tool_calls: [{ function: { name: "read_file", arguments: { path: "src/a.ts" } } }] }, done: true, done_reason: "stop", prompt_eval_count: 169, eval_count: 18 },
    { model: "qwen3:8b", message: { role: "assistant", content: "{\"ok\":true}" }, done: true, done_reason: "stop", prompt_eval_count: 220, eval_count: 9 },
  ]);
  const run = ollamaAdapter({ http }).start({ runId: "R", model: "qwen3:8b", prompt: "the task", signal: new AbortController().signal }, FILES);
  assert.equal(run.ran?.(), false, "nothing has been asked of a model yet");
  const events = await all(run.events);
  assert.deepEqual(events, [
    { type: "started", model: "qwen3:8b", runtime: "0.12.6", billing: "local", tools: ["read_file"], foreign: [], basis: { model: "detected", runtime: "detected", billing: "detected", tools: "configured" } },
    { type: "usage", inputTokens: 169, outputTokens: 18, costUsdEstimate: 0 },
    { type: "tool-use", callId: "1-0", tool: "read_file", input: { path: "src/a.ts" } },
    { type: "usage", inputTokens: 220, outputTokens: 9, costUsdEstimate: 0 },
    { type: "completed", output: { ok: true }, turns: 2 },
  ]);
  assert.deepEqual(FILES.calls, [["read_file", { path: "src/a.ts" }]], "the request reached NEXUS, which is what performs it");
  const chats = sent.filter((x) => x.path === "/api/chat").map((x) => x.body as { model: string; stream: boolean; tools: Array<{ type: string; function: { name: string } }>; messages: Array<Record<string, unknown>>; think?: unknown });
  assert.deepEqual([chats[0]!.model, chats[0]!.stream, chats[0]!.tools[0]!.type, chats[0]!.tools[0]!.function.name, "think" in chats[0]!], ["qwen3:8b", false, "function", "read_file", false]);
  assert.deepEqual(chats[1]!.messages.at(-1), { role: "tool", tool_name: "read_file", content: "export const a = 1;" }, "the result goes back in Ollama's documented shape");
  assert.equal(run.ran?.(), true);
});

test("Ollama: not running, a model that is not there, a refusal and a model on Ollama's cloud are each said plainly", async () => {
  const start = async (rig: ReturnType<typeof ollamaRig>, model = "qwen3:8b", o: Parameters<typeof ollamaAdapter>[0] | null = null, effort?: string) =>
    all(ollamaAdapter(o ?? { http: rig.http }).start({ runId: "R", model, prompt: "p", ...(effort ? { effort } : {}), signal: new AbortController().signal }, noTools).events);
  const down = await start(ollamaRig([], { down: true }));
  assert.deepEqual(down, [{ type: "failed", blocked: true, reason: "Ollama did not answer on this computer. Start Ollama, then run this step again." }]);
  assert.match(j(await start(ollamaRig([]), "llama9")), /Get it with: ollama pull llama9/);
  const refused = await start(ollamaRig([{ error: "registry.ollama.ai/library/qwen3:8b does not support tools" }], { status: 400 }));
  assert.equal(refused[0]!.type, "started");
  assert.match(j(refused.at(-1)), /Ollama refused the request: .*does not support tools/);
  // A model served elsewhere is never called local: without the owner's word for what pays, its billing is unknown and the supervisor ends the run.
  const cloud = ollamaRig([{ message: { content: "x" }, done: true }]);
  assert.equal(((await start(cloud, "gpt-oss:120b-cloud"))[0] as { billing: string }).billing, "unknown");
  const allowed = ollamaRig([{ message: { content: "x" }, done: true, prompt_eval_count: 1, eval_count: 1 }]);
  const paid = await start(allowed, "gpt-oss:120b-cloud", { http: allowed.http, remoteBilling: "usage-credits" }, "high");
  assert.deepEqual([(paid[0] as { billing: string }).billing, (paid[1] as { costUsdEstimate: number | null }).costUsdEstimate], ["usage-credits", null]);
  assert.equal((allowed.sent.find((x) => x.path === "/api/chat")!.body as { think: string }).think, "high", "the reasoning setting is sent in the model's own word");
  assert.deepEqual(ollamaModels(TAGS).map((m) => [m.name, m.remote]), [["qwen3:8b", false], ["gpt-oss:120b-cloud", true]]);
  assert.deepEqual(ollamaModels({ nonsense: true }), []);
});

// ---- looking for providers, and the catalogue it fills ----

test("looking for providers: each is asked about itself, one that is missing never hides another, and what is found becomes usable without a change to NEXUS", async () => {
  const asked: string[] = [];
  const found = await lookForProviders({
    now: () => NOW, http: ollamaRig([]).http,
    ask: async (program, args) => {
      asked.push(`${program} ${args.join(" ")}`);
      if (program === "codex") throw new Error("the vendor's program (codex.exe) was not found in the folders of the PATH it would be given");
      return { code: 0, out: "2.1.354 (Claude Code)" };
    },
  });
  assert.deepEqual(asked, ["claude --version", "codex --version"], "a version is asked for; no model is called");
  assert.deepEqual(found.map((x) => [x.providerId, x.installed, x.version]), [["claude-code", true, "2.1.354"], ["codex", false, null], ["ollama", true, "0.12.6"]]);
  assert.match(found[1]!.note, /Codex was not found/);
  assert.match(found[2]!.note, /Ollama 0\.12\.6 is running with 2 models/);
  const local = found[2]!.models[0]!;
  assert.deepEqual([local.id, local.billing, local.chargeable, local.inference, local.efforts], ["qwen3:8b", "local", false, "local", []]);
  const cloud = found[2]!.models[1]!;
  assert.deepEqual([cloud.billing, cloud.chargeable, cloud.efforts], ["usage-credits", true, ["low", "medium", "high"]], "a model that is not on this computer is chargeable, and is never picked by default");

  const catalogue = catalogueWith(found);
  assert.deepEqual(catalogue.providers.map((p) => [p.id, p.unavailable === null]), [["nexus-standin", true], ["claude-code", true], ["codex", false], ["ollama", true]]);
  // A model NEXUS has never heard of, found on this computer, makes a connection.
  const made = draftConnection({ id: "CONN-o", name: "Local", providerId: "ollama", modelId: "qwen3:8b", tools: [...USE_DEFAULTS.ollama!.builds.tools] }, catalogue).connection;
  assert.deepEqual([made.adapterId, made.transport, made.runtime, made.model, made.programs, made.execution, made.billingAllowed], ["ollama", "live", "0.12.6", "qwen3:8b", "none", undefined, ["local"]]);
  assert.throws(() => draftConnection({ id: "CONN-o", name: "Local", providerId: "ollama", modelId: "qwen3:8b", tools: ["read_file", "run_tests"] }, catalogue), /not run programs/);
  assert.throws(() => draftConnection({ id: "CONN-o", name: "Cloud", providerId: "ollama", modelId: "gpt-oss:120b-cloud", tools: ["read_file"] }, catalogue), /chargeable/);
  assert.throws(() => draftConnection({ id: "CONN-x", name: "Codex", providerId: "codex", modelId: "default", tools: [], nativeTools: ["Read"], acceptCharges: true }, catalogue), /Codex was not found/);
  assert.throws(() => draftConnection({ id: "CONN-o", name: "Local", providerId: "ollama", modelId: "qwen3:8b", tools: ["read_file"] }), /did not answer on this computer/, "before NEXUS has looked, nothing is made of it");
});

test("a new model needs no change to NEXUS: a vendor's alias is held to its family, and any name can be given by hand in Expert mode", () => {
  assert.equal(modelMatches("opus", "claude-opus-5-6"), true);
  assert.equal(modelMatches("opus", "claude-sonnet-5-6"), false, "another family is another model");
  assert.equal(modelMatches("claude-sonnet-5-5", "claude-sonnet-5-6"), false, "a model named exactly is held exactly");
  assert.equal(modelMatches("default", "default"), true);
  const base = { id: "CONN-n", name: "New", providerId: "claude-code", tools: [], nativeTools: ["Read"], acceptCharges: true };
  assert.throws(() => draftConnection({ ...base, modelId: "claude-opus-9" }), /no such model/);
  const typed = draftConnection({ ...base, modelId: "claude-opus-9", customModel: true, effort: "xhigh" }).connection;
  assert.deepEqual([typed.model, typed.effort, typed.billingAllowed], ["claude-opus-9", "xhigh", ["subscription"]]);
  assert.throws(() => draftConnection({ ...base, modelId: "claude-opus-9", customModel: true, acceptCharges: false }), /accept the charges/, "a model typed by hand is never taken to be free");
  assert.throws(() => draftConnection({ ...base, modelId: "bad name!", customModel: true }), /no such model/);
  // Changing a connection that already has such a model keeps it without saying so again.
  assert.equal(draftConnection({ ...base, modelId: "claude-opus-9" }, CATALOGUE, { model: "claude-opus-9" }).connection.model, "claude-opus-9");
  // Automatic effort for a hosted model, and no setting is refused for being above Low.
  assert.equal(draftConnection({ ...base, modelId: "opus" }).connection.effort, "automatic");
  assert.equal(draftConnection({ ...base, modelId: "opus", effort: "max" }).connection.effort, "max");
});

test("what a connection is for sets what it may do, by provider: reading for an Architect or a Reviewer, building for an Implementer", () => {
  const found = catalogueWith([{ providerId: "codex", at: NOW, installed: true, version: "0.99.1", note: "", models: [] }, { providerId: "ollama", at: NOW, installed: true, version: "0.12.6", note: "",
    models: [{ providerId: "ollama", id: "qwen3:8b", name: "qwen3:8b", efforts: [], inference: "local", billing: "local", chargeable: false, reportsUsage: true }] }]);
  const model: Record<string, string> = { "nexus-standin": "synthetic-model-1", "claude-code": "sonnet", codex: "default", ollama: "qwen3:8b" };
  for (const provider of found.providers) {
    for (const use of ["reads", "builds"] as const) {
      const d = USE_DEFAULTS[provider.id]![use];
      const c = draftConnection({ id: "CONN-d", name: "d", providerId: provider.id, modelId: model[provider.id]!, tools: [...d.tools], acceptCharges: true,
        ...(d.nativeTools ? { nativeTools: [...d.nativeTools], permissionMode: d.permissionMode! } : {}) }, found).connection;
      assert.equal(c.adapterId, provider.adapterId, `${provider.id} ${use}`);
      if (use === "reads") assert.equal([...c.tools, ...(c.nativeTools ?? [])].some((t) => /write|Edit|Write|Bash|Shell|run_/.test(t)), false, `${provider.id}: a reading connection names nothing that writes or runs`);
    }
  }
  assert.equal(USE_DEFAULTS["claude-code"]!.builds.permissionMode, "default", "a Claude Code Implementer asks the owner for what its rules do not allow");
  assert.throws(() => draftConnection({ id: "CONN-d", name: "d", providerId: "codex", modelId: "default", tools: [], nativeTools: ["Read"], permissionMode: "default", acceptCharges: true }, found), /launches only in the mode dontAsk/);
});

// ---- through the supervisor: the same judgement as for any provider ----

import { configurationDigest, connectionReadiness, type ConnectionFacts } from "../../src/capabilities/connection.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import { sink, workspace } from "../providers/kit.ts";

const factsFor = (c: Connection): ConnectionFacts => ({
  records: { result: "passed", basis: "observed", detail: "sink" }, backends: [], liveAdmission: true, now: NOW,
  approval: { by: "owner", configuration: configurationDigest(c), expiresAt: "2026-12-26T00:00:00.000Z" },
});
const admitted = (c: Connection) => ({ connectionId: c.id, configuration: configurationDigest(c), expiresAt: "2026-12-22T12:00:00.000Z", runsLeft: 1, by: "owner" });

test("Codex under the supervisor: a consented connection runs with no separate check; an unapproved kind of work ends the run; a later version is taken up and recorded", async () => {
  const run = async (c: Connection, lines: string[], role: "implementer" | "reviewer" = "implementer", version?: string) => {
    const w = await workspace(role);
    const s = sink();
    const rig = codexRig(lines, { role, connection: c, ...(version ? { version } : {}) });
    try {
      assert.equal(connectionReadiness(c, factsFor(c)).ready, true, connectionReadiness(c, factsFor(c)).reason);
      const report = await superviseRun({ runId: "RUN-c", adapter: rig.adapter, connection: c, facts: factsFor(c), session: w.session, record: s.record, prompt: "the task", timeoutMs: 5_000, admission: admitted(c) });
      return { report, records: s.records.map((r) => r.code), seen: rig.seen };
    } finally { await w.cleanup(); }
  };
  const ok = await run(codexConnection(), STREAM);
  assert.equal(ok.report.code, "COMPLETED", ok.report.reason);
  assert.deepEqual(ok.report.output, { ok: true });
  assert.deepEqual([ok.report.usage.inputTokens, ok.report.usage.outputTokens, ok.report.usage.costUsdEstimate, ok.report.nativeToolUses], [24763, 122, null, 2]);
  assert.deepEqual(ok.records.filter((c) => c.startsWith("native:")), ["native:Command", "native:Edit"]);
  // A connection made for reading does not cover a change to a file: the run is ended, and it is said that what was done is not undone.
  const narrow = await run(codexConnection({ nativeTools: ["ReadOnlyCommand", "Command"] }), STREAM);
  assert.equal(narrow.report.code, "UNMEDIATED_TOOL");
  assert.match(narrow.report.reason, /Edit, which the owner did not approve/);
  assert.ok(narrow.seen.killed >= 1, "the program was ended");
  const reviewer = await run(codexConnection(), STREAM.filter((l) => !l.includes("file_change")), "reviewer");
  assert.equal(reviewer.report.code, "COMPLETED", reviewer.report.reason);
  assert.deepEqual(reviewer.records.filter((c) => c.startsWith("native:")), ["native:ReadOnlyCommand"]);
  const updated = await run(codexConnection(), STREAM, "implementer", "codex-cli 0.103.0");
  assert.equal(updated.report.code, "COMPLETED", updated.report.reason);
  assert.ok(updated.records.includes("program-version:0.103.0"));
  assert.equal((await run(codexConnection(), STREAM, "implementer", "codex-cli 1.0.0")).report.code, "RUNTIME_MISMATCH", "another major version is the owner's to take up");
  // A cost limit cannot be held for a program that reports no cost.
  const capped = await run(codexConnection({ limits: { maxCostUsdEstimate: 1 } }), STREAM);
  assert.equal(capped.report.code, "USAGE_UNREPORTED");
});

test("Ollama under the supervisor: the model's file request is performed by NEXUS in the run's own workspace, and the run completes", async () => {
  const c: Connection = { id: "CONN-o", adapterId: "ollama", transport: "live", model: "qwen3:8b", runtime: "0.12.6", tools: ["list_files", "read_file"], billingAllowed: ["local"], programs: "none", isolationBackend: null, providerEgress: "unrestricted-accepted" };
  const w = await workspace("reviewer");
  const s = sink();
  try {
    const rig = ollamaRig([
      { message: { role: "assistant", content: "", tool_calls: [{ function: { name: "list_files", arguments: {} } }] }, done: true, prompt_eval_count: 10, eval_count: 2 },
      { message: { role: "assistant", content: "{\"ok\":true}" }, done: true, prompt_eval_count: 30, eval_count: 4 },
    ]);
    assert.equal(connectionReadiness(c, factsFor(c)).ready, true, connectionReadiness(c, factsFor(c)).reason);
    const report = await superviseRun({ runId: "RUN-o", adapter: ollamaAdapter({ http: rig.http }), connection: c, facts: factsFor(c), session: w.session, record: s.record, prompt: "the task", timeoutMs: 5_000, admission: admitted(c) });
    assert.equal(report.code, "COMPLETED", report.reason);
    assert.deepEqual([report.output, report.turns, report.usage.inputTokens, report.usage.costUsdEstimate], [{ ok: true }, 2, 40, 0]);
    assert.ok(s.records.some((r) => r.tool === "list_files" && r.outcome === "done"), "the request is on NEXUS's record, performed by NEXUS");
    const result = rig.sent.filter((x) => x.path === "/api/chat")[1]!.body as { messages: Array<{ role: string; content: string }> };
    assert.equal(result.messages.at(-1)!.role, "tool");
    // A tool the connection does not offer is refused by NEXUS, as for any provider.
    const greedy = ollamaRig([{ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "write_file", arguments: { path: "x", content: "y" } } }] }, done: true }]);
    const refused = await superviseRun({ runId: "RUN-o2", adapter: ollamaAdapter({ http: greedy.http }), connection: c, facts: factsFor(c), session: w.session, record: sink().record, prompt: "the task", timeoutMs: 5_000, admission: admitted(c) });
    assert.notEqual(refused.code, "COMPLETED");
    // Without the owner's consent nothing is asked of the model.
    const silent = ollamaRig([]);
    const none = await superviseRun({ runId: "RUN-o3", adapter: ollamaAdapter({ http: silent.http }), connection: c, facts: { ...factsFor(c), liveAdmission: false }, session: w.session, record: sink().record, prompt: "the task", timeoutMs: 5_000 });
    assert.equal(none.code, "LIVE_NOT_AUTHORISED");
    assert.deepEqual(silent.sent, []);
  } finally { await w.cleanup(); }
});

test("Ollama: a model that stops learning anything new, by repeating or by going round, is stopped; one that goes on learning is not", async () => {
  const ask = (path: string) => ({ message: { role: "assistant", content: "", tool_calls: [{ function: { name: "read_file", arguments: { path } } }] }, done: true, prompt_eval_count: 1, eval_count: 1 });
  const done = { message: { role: "assistant", content: "{\"ok\":true}" }, done: true, prompt_eval_count: 1, eval_count: 1 };
  const run = async (replies: unknown[]) => all(ollamaAdapter({ http: ollamaRig(replies).http }).start({ runId: "R", model: "qwen3:8b", prompt: "the task", signal: new AbortController().signal }, FILES).events);
  for (const [paths, used] of [[["a", "a", "a", "a", "a", "a"], 4], [["a", "b", "a", "b", "a", "b", "a"], 5], [["a", "b", "c", "a", "b", "c", "a"], 6]] as const) {
    const looping = await run(paths.map(ask));
    const last = looping.at(-1)!;
    assert.equal(last.type, "failed", paths.join());
    assert.match(last.type === "failed" ? last.reason : "", /nothing new/);
    assert.equal(looping.filter((e) => e.type === "tool-use").length, used, paths.join());
  }
  const working = await run([ask("a"), ask("b"), ask("a"), ask("b"), ask("c"), ask("a"), ask("b"), ask("d"), done]);
  assert.equal(working.at(-1)!.type, "completed");
});
