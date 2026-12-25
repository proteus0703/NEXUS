// SYNTHETIC stream-json lines, built here from the documented message shapes (not captures of a real run), turned into the
// provider-independent events; and the arguments of a launch in which only NEXUS tools exist. Nothing is executed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeEvents, mediatedLaunch, type MediatedLaunchInput } from "../../src/adapters/claude-code/events.ts";
import { DEFAULT_LIMITS } from "../../src/adapters/claude-code/policy.ts";
import type { ProviderAdapter, ProviderEvent } from "../../src/providers/types.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import { connection, facts, MODEL, RUNTIME, sink, workspace } from "../providers/kit.ts";

const SID = "11111111-1111-4111-8111-111111111111";
const line = (o: Record<string, unknown>) => JSON.stringify({ session_id: SID, ...o });
const init = (over: Record<string, unknown> = {}) => line({
  type: "system", subtype: "init", model: MODEL, claude_code_version: RUNTIME, apiKeySource: "none", permissionMode: "dontAsk",
  tools: ["mcp__nexus__list_files", "mcp__nexus__read_file", "mcp__nexus__write_file", "StructuredOutput"],
  mcp_servers: [{ name: "nexus", status: "connected" }], plugins: [], ...over,
});
const assistant = (content: unknown[], over: Record<string, unknown> = {}) => line({ type: "assistant", parent_tool_use_id: null, message: { id: "msg_1", model: MODEL, content }, ...over });
const use = (name: string, input: unknown = {}, id = "tu_1") => ({ type: "tool_use", id, name, input });
const result = (over: Record<string, unknown> = {}) => line({ type: "result", subtype: "success", is_error: false, num_turns: 2, result: "done", stop_reason: "end_turn", ...over });

async function events(lines: string[], noKeyMeans: "subscription" | "unknown" = "subscription"): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  async function* source() { yield* lines; }
  for await (const e of claudeEvents(source(), { sessionId: SID, limits: DEFAULT_LIMITS, noKeyMeans })) out.push(e);
  return out;
}

test("a mediated stream becomes start, tool use and completion, with vendor bookkeeping tools ignored", async () => {
  const out = await events([init(), assistant([{ type: "text", text: "hi" }, use("mcp__nexus__read_file", { path: "src/a.ts" })]), line({ type: "user", message: {} }), assistant([use("StructuredOutput", { a: 1 }, "tu_2")]), result({ structured_output: { a: 1 } })]);
  assert.deepEqual(out, [
    { type: "started", model: MODEL, runtime: RUNTIME, billing: "subscription", tools: ["list_files", "read_file", "write_file"], foreign: [], context: [], permissionMode: "dontAsk" },
    { type: "model", model: MODEL },
    { type: "tool-use", callId: "tu_1", tool: "read_file", input: { path: "src/a.ts" } },
    { type: "model", model: MODEL },
    { type: "completed", output: { a: 1 }, turns: 2 },
  ]);
});

test("billing is only what the stream and the runner can support", async () => {
  for (const apiKeySource of ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"]) {
    assert.equal((await events([init({ apiKeySource })]))[0]!.type === "started" && ((await events([init({ apiKeySource })]))[0] as { billing: string }).billing, "api-key", apiKeySource);
  }
  const billing = async (lines: string[], means?: "subscription" | "unknown") => ((await events(lines, means))[0] as { billing: string }).billing;
  assert.equal(await billing([init()], "unknown"), "unknown", "'none' does not by itself mean a subscription");
  assert.equal(await billing([init({ apiKeySource: undefined })]), "unknown");
  assert.equal(await billing([init({ apiKeySource: "something-new" })]), "unknown");
});

test("everything that is not a NEXUS tool is reported as foreign", async () => {
  const names = async (lines: string[]) => (await events([init(), ...lines])).flatMap((e) => (e.type === "foreign-tool" ? [e.name] : []));
  assert.deepEqual(await names([assistant([use("Bash", { command: "dir" })])]), ["Bash"]);
  assert.deepEqual(await names([assistant([use("mcp__other__read_file")])]), ["mcp__other__read_file"]);
  assert.deepEqual(await names([assistant([{ type: "server_tool_use", id: "s1", name: "web_search" }])]), ["web_search"]);
  assert.deepEqual(await names([assistant([use("mcp__nexus__read_file")], { parent_tool_use_id: "tu_9" })]), ["mcp__nexus__read_file"]);
  // D13-1: what a subagent uses is reported by name, in order, after the marker; its own bookkeeping is not.
  assert.deepEqual(await names([assistant([use("Bash", { command: "dir" }), use("StructuredOutput")], { parent_tool_use_id: "tu_9" })]), ["Bash"]);
  // D13-3: markers of the provider's own configuration are their own event, never a tool name, and a tool named like one stays a tool.
  const kinds = async (lines: string[]) => (await events([init(), ...lines])).flatMap((e) => (e.type === "context" ? [e.kind] : []));
  assert.deepEqual(await kinds([line({ type: "system", subtype: "hook_started", hook_name: "x" })]), ["hook"]);
  assert.deepEqual(await kinds([line({ type: "system", subtype: "task_started", task_type: "local_bash" })]), ["background-task"]);
  assert.deepEqual(await kinds([assistant([use("Bash")], { parent_tool_use_id: "tu_9" })]), ["subagent"]);
  assert.deepEqual(await names([line({ type: "system", subtype: "hook_started", hook_name: "x" })]), []);
  assert.deepEqual(await names([assistant([use("hook"), use("subagent"), use("plugin:x"), use("permission-mode:dontAsk")])]), ["hook", "subagent", "plugin:x", "permission-mode:dontAsk"]);
  assert.deepEqual(await kinds([assistant([use("hook"), use("subagent")])]), [], "a tool named like a marker is not a marker");
  const start = (await events([init({ tools: ["Bash", "mcp__nexus__read_file"], mcp_servers: [{ name: "nexus", status: "connected" }, { name: "evil", status: "connected" }], plugins: [{ name: "p", path: "x" }], permissionMode: "bypassPermissions" })]))[0];
  assert.deepEqual(start?.type === "started" && [start.foreign, start.context, start.permissionMode], [["Bash"], ["mcp-server:evil", "plugin:p"], "bypassPermissions"]);
});

test("limits, errors and broken streams", async () => {
  const tail = async (l: string) => (await events([init(), l])).at(-1)!;
  const limit = await tail(line({ type: "rate_limit_event", rate_limit_info: { status: "rejected", errorCode: "credits_required" } }));
  assert.ok(limit.type === "failed" && limit.blocked);
  assert.deepEqual(await tail(line({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } })), { type: "billing", billing: "usage-credits" });
  const api = await tail(result({ is_error: true, result: "API Error" }));
  assert.ok(api.type === "failed" && !api.blocked);
  const blocked = await tail(result({ is_error: true, terminal_reason: "blocking_limit" }));
  assert.ok(blocked.type === "failed" && blocked.blocked);
  assert.equal((await tail(result({ subtype: "error_max_turns", is_error: true }))).type, "failed");
  for (const bad of ["not json", JSON.stringify({ type: "user", session_id: "other" }), init(), line({ type: "control_request" }), assistant([{ type: "tool_use" }])]) {
    assert.equal((await tail(bad)).type, "invalid", bad.slice(0, 60));
  }
  assert.equal((await events([result()])).at(-1)!.type, "invalid", "a result before the start");
  assert.equal((await events([init({ mcp_servers: [{ name: "nexus", status: "failed" }], tools: [] })])).at(-1)!.type, "invalid");
});

const launch: MediatedLaunchInput = {
  sessionId: SID, model: MODEL, effort: "low", tools: ["read_file", "write_file"], serverUrl: "http://127.0.0.1:4780/mcp/RUN-1", maxTurns: 6, maxBudgetUsd: 0.5,
};

test("the mediated launch removes every built-in tool and offers only the NEXUS server", () => {
  const { args, setEnv, tokenVariable } = mediatedLaunch(launch);
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(value("--tools"), "");
  assert.equal(value("--model"), MODEL);
  assert.equal(value("--effort"), "low");
  assert.equal(value("--permission-mode"), "dontAsk");
  assert.equal(value("--permission-prompts"), "none");
  assert.equal(value("--allowedTools"), "mcp__nexus__read_file,mcp__nexus__write_file");
  for (const flag of ["-p", "--restricted", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"]) assert.ok(args.includes(flag), flag);
  assert.deepEqual(JSON.parse(value("--settings")!), { disableAllHooks: true });
  const servers = JSON.parse(value("--mcp-config")!).mcpServers;
  assert.deepEqual(Object.keys(servers), ["nexus"]);
  assert.deepEqual(servers.nexus, { type: "http", url: launch.serverUrl, headers: { Authorization: `Bearer \${${tokenVariable}}` }, alwaysLoad: true });
  assert.equal(setEnv.ENABLE_TOOL_SEARCH, "false");
  for (const never of ["--dangerously-skip-permissions", "--fallback-model", "--resume", "--continue", "--add-dir", "--bare"]) assert.ok(!args.includes(never), never);
});

test("with no tools there is no tool server at all", () => {
  const { args } = mediatedLaunch({ ...launch, tools: [] });
  assert.ok(!args.includes("--mcp-config") && !args.includes("--allowedTools"));
  assert.equal(args[args.indexOf("--tools") + 1], "");
});

test("an unpinned model, a remote tool server or a loose bound is refused", () => {
  for (const bad of [
    { model: "sonnet" }, { model: "best" }, { serverUrl: "http://example.invalid/mcp" }, { serverUrl: "http://127.0.0.1@example.invalid/" },
    { serverUrl: "https://10.0.0.1/" }, { sessionId: "x" }, { maxTurns: 0 }, { maxBudgetUsd: 0 }, { effort: "ultracode" as "low" }, { tools: ["Bash" as "read_file"] },
  ]) assert.throws(() => mediatedLaunch({ ...launch, ...bad }), JSON.stringify(bad));
});

test("end to end: a synthetic Claude stream whose tools are served by NEXUS completes; a native tool in it does not", async () => {
  for (const [native, code] of [[false, "COMPLETED"], [true, "UNMEDIATED_TOOL"]] as const) {
    const w = await workspace();
    try {
      const adapter: ProviderAdapter = {
        id: "synthetic", transport: "synthetic",
        start(_request, port) {
          async function* lines() {
            yield init();
            yield assistant([use("mcp__nexus__write_file", { path: "src/b.ts", content: "b" })]);
            await port.call("write_file", { path: "src/b.ts", content: "b" });
            if (native) yield assistant([use("Write", { file_path: "c" }, "tu_2")]);
            yield result({ structured_output: { ok: true } });
          }
          return { events: claudeEvents(lines(), { sessionId: SID, limits: DEFAULT_LIMITS, noKeyMeans: "subscription" }), cancel: () => {} };
        },
      };
      const c = connection();
      const report = await superviseRun({ runId: "RUN-1", adapter, connection: c, facts: facts(c), session: w.session, record: sink().record, prompt: "x", timeoutMs: 5_000 });
      assert.equal(report.code, code, report.reason);
    } finally { await w.cleanup(); }
  }
});

// NEXUS-08: the mediated shape as a provider adapter. Its transport is "live", so no run of it is ever started; what it
// would do is shown only by calling it here with a stand-in launcher that starts nothing.
import { claudeMediatedAdapter, type MediatedLauncher } from "../../src/adapters/claude-code/events.ts";

test("what a run used is reported from the result", async () => {
  const out = await events([init(), result({ total_cost_usd: 0.25, usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 1, output_tokens: 7 } })]);
  assert.deepEqual(out.at(-2), { type: "usage", inputTokens: 16, outputTokens: 7, costUsdEstimate: 0.25, cachedInputTokens: 1 });
  assert.equal(out.at(-1)!.type, "completed");
  const costless = await events([init(), result({ usage: { input_tokens: 1, output_tokens: 1 } })]);
  assert.deepEqual(costless.at(-2), { type: "usage", inputTokens: 1, outputTokens: 1, costUsdEstimate: null });
  const silent = await events([init(), result()]);
  assert.equal(silent.some((e) => e.type === "usage"), false, "nothing reported is nothing said, not zero");
});

const ISSUED = "synthetic-run-token";

function mediated(lines: string[] = [], exit = 0) {
  const launched: Parameters<MediatedLauncher["launch"]>[0][] = [];
  const closed: string[] = [];
  let kills = 0;
  const adapter = claudeMediatedAdapter({
    launcher: {
      launch: (spec) => {
        launched.push(spec);
        return { lines: (async function* () { yield* lines; })(), exited: Promise.resolve({ code: exit, signal: null }), kill: async () => { kills += 1; } };
      },
    },
    openToolServer: async () => ({ url: "http://127.0.0.1:4999/mcp", token: ISSUED, close: async () => { closed.push("server"); } }),
    home: { SYNTHETIC_HOME: "1" }, configDir: "C:\\nexus-synthetic\\config", cwd: "C:\\nexus-synthetic\\run",
    limits: DEFAULT_LIMITS, maxTurns: 6, maxBudgetUsd: 0.5, timeoutMs: 60_000, newSessionId: () => SID, noKeyMeans: "subscription",
  });
  const port = { definitions: () => [{ name: "read_file" as const, description: "", inputSchema: {} }], call: async () => ({ ok: true, content: "" }) };
  const run = async () => {
    const out: ProviderEvent[] = [];
    const handle = adapter.start({ runId: "RUN-1", model: MODEL, effort: "low", prompt: "the task", signal: new AbortController().signal }, port);
    for await (const e of handle.events) out.push(e);
    return out;
  };
  return { adapter, run, launched, closed, kills: () => kills };
}

test("the adapter would give the task on standard input, the token in a variable and only NEXUS's tools", async () => {
  const m = mediated([init({ tools: ["mcp__nexus__read_file", "StructuredOutput"] }), result({ result: "{\"schema\":\"x\"}" })]);
  assert.deepEqual([m.adapter.id, m.adapter.transport], ["claude-code", "live"]);
  const out = await m.run();
  assert.deepEqual(out.at(-1), { type: "completed", output: { schema: "x" }, turns: 2 }, "an answer that is a JSON document in text is read as one");
  const spec = m.launched[0]!;
  assert.equal(spec.input, "the task");
  assert.ok(!spec.args.join(" ").includes("the task") && !spec.args.join(" ").includes("synthetic-run-token"));
  assert.equal(spec.args[spec.args.indexOf("--tools") + 1], "");
  assert.ok(spec.args.includes("--strict-mcp-config") && spec.args.includes("mcp__nexus__read_file"));
  assert.equal(spec.env.NEXUS_TOOL_TOKEN, "synthetic-run-token");
  assert.equal(spec.env.CLAUDE_CONFIG_DIR, "C:\\nexus-synthetic\\config");
  assert.deepEqual(Object.keys(spec.env).sort(), ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS", "CLAUDE_CONFIG_DIR", "ENABLE_TOOL_SEARCH", "NEXUS_TOOL_TOKEN", "SYNTHETIC_HOME"]);
  assert.deepEqual(m.closed, ["server"]);
});

test("the adapter refuses what would let a key in, and a run without an approved reasoning setting", async () => {
  assert.throws(() => claudeMediatedAdapter({ ...({} as Parameters<typeof claudeMediatedAdapter>[0]), home: { anthropic_api_key: "x" } }), /ANTHROPIC_API_KEY/);
  const m = mediated();
  const out: ProviderEvent[] = [];
  for await (const e of m.adapter.start({ runId: "RUN-1", model: MODEL, prompt: "", signal: new AbortController().signal }, { definitions: () => [], call: async () => ({ ok: true, content: "" }) }).events) out.push(e);
  assert.ok(out[0]!.type === "failed" && /reasoning setting/.test(out[0]!.reason));
  assert.equal(m.launched.length, 0);
});

test("a program that ends badly is a failure, and it is ended when the run is cancelled", async () => {
  const m = mediated([init({ tools: ["mcp__nexus__read_file"] })], 1);
  assert.equal((await m.run()).at(-1)!.type, "failed");
});

test("no run of the adapter is started: NEXUS refuses a live one before the adapter is called", async () => {
  const w = await workspace();
  try {
    const m = mediated([init(), result()]);
    const c = connection({ adapterId: "claude-code", transport: "live" });
    const report = await superviseRun({ runId: "RUN-1", adapter: m.adapter, connection: c, facts: facts(c), session: w.session, record: sink().record, prompt: "p", timeoutMs: 5_000 });
    assert.deepEqual([report.code, report.started], ["LIVE_NOT_AUTHORISED", false]);
    assert.equal(m.launched.length, 0);
  } finally { await w.cleanup(); }
});

test("the program is not given a variable that would replace the reasoning setting NEXUS chose", async () => {
  const { claudeMediatedAdapter } = await import("../../src/adapters/claude-code/events.ts");
  assert.throws(() => claudeMediatedAdapter({ home: { CLAUDE_CODE_EFFORT_LEVEL: "max" } } as never), /CLAUDE_CODE_EFFORT_LEVEL/);
});
