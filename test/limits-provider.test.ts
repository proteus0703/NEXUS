// Configurable execution limits, outside the engine: how a run's limit reaches NEXUS, what a provider's program is started with, and the
// owner's routes. SYNTHETIC: stream lines are built here, no program is started and no model is called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { claudeEvents } from "../src/adapters/claude-code/events.ts";
import { DEFAULT_LIMITS, NATIVE_STREAM_LIMITS } from "../src/adapters/claude-code/policy.ts";
import { nativeArgs, standardPolicy, validateNativePolicy } from "../src/adapters/claude-code/native-plan.ts";
import { documentSchemaForTask } from "../src/adapters/claude-code/envelope.ts";
import { parseEvent } from "../src/providers/ndjson.ts";
import { superviseRun } from "../src/providers/supervise.ts";
import type { ProviderAdapter, ProviderEvent } from "../src/providers/types.ts";
import { providerTask } from "../src/runner/task.ts";
import { STEP_TIME_CEILING_MS } from "../src/steptime.ts";
import { createDemoEnv } from "../src/ui/demo-env.ts";
import { createUiServer } from "../src/ui/server.ts";
import type { Overview } from "../src/ui/model.ts";
import type { AgentRequest } from "../src/agents.ts";
import { connection, facts, MODEL, RUNTIME, sink, workspace } from "./providers/kit.ts";
import { cleanupScratch, raw, scratchDir } from "./ui/harness.ts";

const dirs = new Set<string>();
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

const SID = "11111111-1111-4111-8111-111111111111";
const line = (o: Record<string, unknown>) => JSON.stringify({ session_id: SID, ...o });
const init = line({
  type: "system", subtype: "init", model: MODEL, claude_code_version: RUNTIME, apiKeySource: "none", permissionMode: "dontAsk",
  tools: ["mcp__nexus__read_file", "StructuredOutput"], mcp_servers: [{ name: "nexus", status: "connected" }], plugins: [],
});
const ended = (over: Record<string, unknown>) => line({ type: "result", is_error: true, num_turns: 41, stop_reason: null, errors: [], ...over });
async function events(lines: string[]): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  async function* source() { yield* lines; }
  for await (const e of claudeEvents(source(), { sessionId: SID, limits: DEFAULT_LIMITS, noKeyMeans: "subscription" })) out.push(e);
  return out;
}

test("the program's own turn and money limits are said as such", async () => {
  const turns = (await events([init, ended({ subtype: "error_max_turns" })])).at(-1)!;
  assert.deepEqual([turns.type, turns.type === "failed" && turns.limit, turns.type === "failed" && turns.turns], ["failed", "turns", 41]);
  const money = (await events([init, ended({ subtype: "error_max_budget_usd" })])).at(-1)!;
  assert.equal(money.type === "failed" && money.limit, "budget");
  const other = (await events([init, ended({ subtype: "error_during_execution" })])).at(-1)!;
  assert.equal(other.type === "failed" && "limit" in other, false);
});

test("a failure from a program of its own may name the limit, and nothing else new is taken", () => {
  assert.equal(parseEvent(JSON.stringify({ type: "failed", blocked: false, reason: "x", limit: "turns", turns: 7 })).type, "failed");
  assert.equal(parseEvent(JSON.stringify({ type: "failed", blocked: false, reason: "x", limit: "whatever" })).type, "invalid");
  assert.equal(parseEvent(JSON.stringify({ type: "failed", blocked: false, reason: "x", extra: 1 })).type, "invalid");
});

test("the run's report carries the limit that ended it", async () => {
  const w = await workspace();
  try {
    const adapter: ProviderAdapter = {
      id: connection().adapterId, transport: "synthetic",
      start: () => ({ events: claudeEvents((async function* () { yield init; yield ended({ subtype: "error_max_turns" }); })(), { sessionId: SID, limits: DEFAULT_LIMITS, noKeyMeans: "subscription" }), cancel: () => {} }),
    };
    const c = connection();
    const report = await superviseRun({ runId: "RUN-1", adapter, connection: c, facts: facts(c), session: w.session, record: sink().record, prompt: "x", timeoutMs: 5_000 });
    assert.deepEqual([report.code, report.limit, report.turns], ["PROVIDER_FAILED", "turns", 41]);
  } finally { await w.cleanup(); }
});

test("the program is given the owner's turn limit, none where there is none, and any time limit the settings allow", () => {
  const workspaceRoot = process.platform === "win32" ? "C:\\synthetic\\ws" : "/synthetic/ws";
  const policy = standardPolicy(workspaceRoot, { model: "sonnet", allowedTools: ["Read"], permissionMode: "dontAsk", permissionPromptTool: null, timeoutMs: STEP_TIME_CEILING_MS });
  const checked = validateNativePolicy(policy);
  assert.equal(checked.ok, true, checked.ok ? "" : JSON.stringify(checked));
  assert.equal(nativeArgs(policy, "implementer", SID, undefined).includes("--max-turns"), false);
  const some = nativeArgs(policy, "implementer", SID, 150);
  assert.equal(some[some.indexOf("--max-turns") + 1], "150");
  assert.equal(validateNativePolicy({ ...policy, timeoutMs: STEP_TIME_CEILING_MS + 1 }).ok, false);
});

const request = (step: AgentRequest["step"], continuation?: AgentRequest["context"]["continuation"]): AgentRequest => ({
  role: step === "CONTINUATION_DECISION" ? "architect" : "implementer", step, projectId: "P-1", assignmentId: "A-1", sessionId: "SESS-1", runId: "RUN-1", maxTurns: 40,
  context: { requirements: [], allowedPaths: [], workspaceRoot: "/synthetic/ws", ...(continuation ? { continuation } : {}) },
  input: (step === "IMPLEMENTATION" ? { workspace: { root: "/synthetic/ws" } } : {}),
} as unknown as AgentRequest);

test("the next run is told to continue, and the Architect has a shape to answer in", () => {
  const task = JSON.parse(providerTask(request("IMPLEMENTATION", { reason: "turn limit", files: ["a.md"] }))) as { instructions: string; continuation?: { files: string[] } };
  assert.match(task.instructions, /do not start again from nothing/);
  assert.deepEqual(task.continuation!.files, ["a.md"]);
  const fresh = JSON.parse(providerTask(request("IMPLEMENTATION"))) as { instructions: string; continuation?: unknown };
  assert.equal(fresh.continuation, undefined);
  assert.doesNotMatch(fresh.instructions, /start again from nothing/);
  const decision = documentSchemaForTask(providerTask(request("CONTINUATION_DECISION"))) as { required: string[] } | undefined;
  assert.ok(decision?.required.includes("next"));
});

test("the owner sets and removes execution limits through the page's own route", async () => {
  const dir = scratchDir();
  dirs.add(dir);
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  try {
    const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
    const post = (route: string, body: unknown) => raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
    const made = await post("project-create", { name: "Limits", requirements: "A thing.", workspace: "new" });
    const { projectId } = (made.json as { result: { projectId: string } }).result;
    assert.equal((await post("execution-policy", { projectId, maxTurnsPerRun: 150, maxAgentRuns: null })).status, 200);
    assert.notEqual((await post("execution-policy", { projectId, maxTurnsPerRun: 0 })).status, 200);
    assert.notEqual((await post("execution-policy", { projectId, maxSpend: 9 })).status, 200);
    const overview = (await raw(server.port, "GET", "/api/overview", { headers })).json as { result: Overview };
    const view = overview.result.projects.find((p) => p.id === projectId)!.executionLimits;
    assert.deepEqual([view.limits.maxTurnsPerRun, view.limits.maxAgentRuns, view.set.maxAgentRuns], [150, null, null]);
    assert.notEqual((await post("assignment-recover", { projectId, assignmentId: "A-none" })).status, 200);
  } finally { await server.close(); await env.closeExecution(); env.close(); }
});

test("XL: Claude Code's own stream safeguard says that it was a size limit, so the step can be continued", async () => {
  const init = JSON.stringify({ type: "system", subtype: "init", session_id: SID, tools: [], mcp_servers: [], plugins: [], apiKeySource: "none", model: MODEL, claude_code_version: RUNTIME });
  for (const small of [{ ...DEFAULT_LIMITS, maxEvents: 1 }, { ...DEFAULT_LIMITS, maxTotalBytes: Buffer.byteLength(init) + 1 }]) {
    const seen: ProviderEvent[] = [];
    for await (const e of claudeEvents((async function* () { yield init; yield init; })(), { sessionId: SID, limits: small, noKeyMeans: "subscription" })) seen.push(e);
    const last = seen.at(-1)!;
    assert.equal(last.type, "invalid");
    assert.equal(last.type === "invalid" ? last.limit : undefined, "size");
  }
  const w = await workspace();
  const c = connection();
  const adapter: ProviderAdapter = { id: c.adapterId, transport: "synthetic", start: () => ({ events: (async function* (): AsyncGenerator<ProviderEvent> { yield { type: "invalid", reason: "more than 5000 stream events", limit: "size" }; })(), cancel: () => {} }) };
  const report = await superviseRun({ runId: "RUN-1", adapter, connection: c, facts: facts(c), session: w.session, record: sink().record, prompt: "x", timeoutMs: 5_000 });
  assert.equal(report.limit, "size");
  await w.cleanup();
});

test("a program's long output is bounded per message, not in events or in total, and a size stop is no violation", async () => {
  assert.deepEqual([NATIVE_STREAM_LIMITS.maxEvents, NATIVE_STREAM_LIMITS.maxTotalBytes], [undefined, undefined]);
  const init = JSON.stringify({ type: "system", subtype: "init", session_id: SID, tools: [], mcp_servers: [], plugins: [], apiKeySource: "none", model: MODEL, claude_code_version: RUNTIME });
  const seen: ProviderEvent[] = [];
  for await (const e of claudeEvents((async function* () { yield init; yield "x".repeat(NATIVE_STREAM_LIMITS.maxLineBytes + 1); })(), { sessionId: SID, limits: NATIVE_STREAM_LIMITS, noKeyMeans: "subscription" })) seen.push(e);
  assert.equal(seen.at(-1)!.type, "invalid", "one message too large to hold is still refused");
  const w = await workspace();
  const c = connection();
  const told: string[] = [];
  const adapter: ProviderAdapter = { id: c.adapterId, transport: "synthetic", start: () => ({ events: (async function* (): AsyncGenerator<ProviderEvent> { yield { type: "invalid", reason: "too large", limit: "size" }; })(), cancel: async () => {} }) };
  await superviseRun({ runId: "RUN-2", adapter, connection: c, facts: facts(c), session: w.session, record: sink().record, prompt: "x", timeoutMs: 5_000, onStop: (code) => told.push(code) });
  assert.deepEqual(told, [], "NEXUS's own safeguard is not the provider breaking a rule");
  await w.cleanup();
});
