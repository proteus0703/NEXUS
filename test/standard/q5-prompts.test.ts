// NEXUS-14 Q5: the owner answers a provider's own permission prompts from NEXUS.
// SYNTHETIC: the "program" is a stand-in in this process that sends real MCP requests to NEXUS's loopback approval server and replays stream lines
// built from the documented shapes. No vendor program is started, no model is called, and nothing leaves 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { claudeNativeAdapter, type NativeLauncher, type NativeProcess, type NativePrompts } from "../../src/adapters/claude-code/native-adapter.ts";
import { DEFAULT_LIMITS } from "../../src/adapters/claude-code/policy.ts";
import { configurationDigest, nativeAsks, type Connection, type ConnectionFacts, type Evidence } from "../../src/capabilities/connection.ts";
import type { Owner } from "../../src/execution/types.ts";
import type { Admission } from "../../src/providers/admission.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import type { ToolRecord } from "../../src/providers/types.ts";
import { openRunPrompts, PromptDesk, PROMPT_MS, PROMPT_TOOL, PROMPT_TOOL_FULL, PROMPT_TOKEN_ENV } from "../../src/runner/prompts.ts";
import { standardDisclosureDigest } from "../../src/standard/disclosure.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { MODEL, NOW, RUNTIME, sink, workspace } from "../providers/kit.ts";

const SID = "22222222-2222-4222-8222-222222222222";
const asking = (patch: Partial<Connection> = {}): Connection => ({
  id: "CONN-ask", adapterId: "claude-code", transport: "live", model: MODEL, runtime: RUNTIME, effort: "low", tools: [], billingAllowed: ["subscription"],
  programs: "native", isolationBackend: null, providerEgress: "unrestricted-accepted", execution: "native", nativeTools: ["Read", "Edit", "Bash(npm test:*)"],
  riskDisclosure: standardDisclosureDigest(), permissionMode: "default", ...patch,
});
const OWNER: Owner = { projectId: "P1", assignmentId: "A1", runId: "RUN-q5", role: "implementer" };
const bash = (command: string) => ({ tool_name: "Bash", input: { command }, tool_use_id: "tu_1" });
const said = (reply: { content: string }) => JSON.parse(reply.content) as { behavior: string; message?: string; updatedInput?: unknown };
const tick = () => new Promise<void>((r) => setImmediate(r));
async function waiting(desk: PromptDesk, n = 1) { for (let i = 0; i < 200 && desk.pending().length < n; i++) await tick(); return desk.pending(); }
const anyone = () => {};

function desk(o: { waitMs?: number; fail?: (r: ToolRecord) => boolean } = {}) {
  const s = sink(o.fail);
  return { d: new PromptDesk({ record: s.record, ...(o.waitMs === undefined ? {} : { waitMs: o.waitMs }) }), records: s.records };
}

test("only the modes whose prompts somebody must answer are given the approval tool", () => {
  assert.equal(nativeAsks(asking()), true);
  assert.equal(nativeAsks(asking({ permissionMode: "manual" })), true);
  assert.equal(nativeAsks(asking({ permissionMode: "acceptEdits" })), true);
  assert.equal(nativeAsks(asking({ permissionMode: "dontAsk" })), false);
  assert.equal(nativeAsks(asking({ permissionMode: "plan" })), false);
  assert.equal(nativeAsks({ ...asking(), execution: undefined }), false);
});

test("NEXUS answers an unanswered prompt well before the program stops waiting by itself (about 60 s, as observed in Q5)", async () => {
  assert.ok(PROMPT_MS <= 45_000, "at least 15 s before the program's own observed limit");
  assert.ok(PROMPT_MS >= 30_000, "and still time for a person to read and decide");
  const { d } = desk();
  const reply = d.port(OWNER, asking(), new AbortController().signal, { answers: true }).call(PROMPT_TOOL, bash("node -p process.platform"));
  const [p] = await waiting(d);
  assert.equal(Date.parse(p!.expiresAt) - Date.parse(p!.askedAt), PROMPT_MS, "the countdown the owner sees is the wait NEXUS keeps");
  d.answer(p!.id, "deny", anyone);
  await reply;
});

test("a prompt reaches the owner, and the owner's allowance is what the program is told, once", async () => {
  const { d, records } = desk();
  const port = d.port(OWNER, asking(), new AbortController().signal, { answers: true });
  assert.deepEqual(port.definitions().map((t) => t.name), [PROMPT_TOOL]);
  const reply = port.call(PROMPT_TOOL, bash("node --version"));
  const [p] = await waiting(d);
  assert.equal(p!.tool, "Bash");
  assert.equal(p!.detail, "node --version");
  assert.equal(p!.projectId, "P1");
  assert.equal(p!.runId, "RUN-q5");
  assert.equal(d.pending("another-project").length, 0);
  assert.throws(() => d.answer(p!.id, "yes", anyone), /allow or deny/);
  assert.throws(() => d.answer(p!.id, "allow", () => { throw new Error("not the owner"); }), /not the owner/);
  assert.equal(d.pending().length, 1, "a refused answerer changes nothing");
  d.answer(p!.id, "allow", anyone);
  assert.deepEqual(said(await reply), { behavior: "allow", updatedInput: { command: "node --version" } });
  assert.equal((await reply).ok, true);
  assert.throws(() => d.answer(p!.id, "deny", anyone), /no longer waiting/);
  assert.deepEqual(records.map((r) => [r.seq, r.tool, r.subject, r.outcome, r.code]), [[1, "approve", "Bash", "requested", ""], [1, "approve", "Bash", "done", "OWNER_ALLOWED"]]);
  assert.equal(records.some((r) => JSON.stringify(r).includes("node --version")), false, "the records hold a hash, not the command");
  assert.match(records[0]!.inputSha256, /^sha256:/);
});

test("a refusal is what the program is told, and so is no answer in time", async () => {
  const { d, records } = desk({ waitMs: 40 });
  const port = d.port(OWNER, asking(), new AbortController().signal, { answers: true });
  const first = port.call(PROMPT_TOOL, bash("rm -rf ."));
  const [p] = await waiting(d);
  d.answer(p!.id, "deny", anyone);
  assert.equal(said(await first).behavior, "deny");
  assert.match(said(await first).message!, /the owner refused/);
  const second = said(await port.call(PROMPT_TOOL, bash("node --version")));
  assert.equal(second.behavior, "deny");
  assert.match(second.message!, /did not answer in time/);
  assert.equal(d.pending().length, 0);
  assert.deepEqual(records.filter((r) => r.outcome === "refused").map((r) => r.code), ["OWNER_REFUSED", "PROMPT_TIMEOUT"]);
});

test("the end of the run refuses what still waits, and nothing is allowed after it", async () => {
  const { d, records } = desk();
  const run = new AbortController();
  const port = d.port(OWNER, asking(), run.signal, { answers: true });
  const open = port.call(PROMPT_TOOL, bash("node --version"));
  const [p] = await waiting(d);
  run.abort("TIMEOUT");
  assert.equal(said(await open).behavior, "deny");
  assert.throws(() => d.answer(p!.id, "allow", anyone), /no longer waiting/);
  assert.equal(said(await port.call(PROMPT_TOOL, bash("node --version"))).behavior, "deny");
  assert.deepEqual(records.filter((r) => r.outcome === "refused").map((r) => r.code), ["RUN_ENDED", "RUN_ENDED"]);
  assert.equal(records.some((r) => r.code === "OWNER_ALLOWED"), false);
});

test("the owner is not asked for what could not be allowed: a check, a tool the connection does not name, a writing tool for a role that reads, an unreadable request", async () => {
  const { d, records } = desk();
  const signal = new AbortController().signal;
  const denied = async (port: ReturnType<PromptDesk["port"]>, input: unknown) => { const r = said(await port.call(PROMPT_TOOL, input)); assert.equal(d.pending().length, 0); return `${r.behavior}: ${r.message}`; };
  assert.match(await denied(d.port({ ...OWNER, projectId: "connection-check" }, asking(), signal, { answers: false }), bash("node --version")), /^deny: .*connection check/);
  assert.match(await denied(d.port(OWNER, asking(), signal, { answers: true }), { tool_name: "WebFetch", input: { url: "https://example.invalid" } }), /^deny: .*not one the owner approved/);
  assert.match(await denied(d.port({ ...OWNER, role: "reviewer" }, asking(), signal, { answers: true }), bash("node --version")), /^deny: .*only reads/);
  assert.match(await denied(d.port({ ...OWNER, role: "reviewer" }, asking(), signal, { answers: true }), { tool_name: "Edit", input: { file_path: "a" } }), /^deny: .*only reads/);
  for (const odd of [null, "Bash", {}, { tool_name: "Bash" }, { tool_name: "", input: {} }, { tool_name: "Bash", input: "x" }, { tool_name: "Bash", input: [] }]) {
    assert.match(await denied(d.port(OWNER, asking(), signal, { answers: true }), odd), /^deny: .*could not be read/);
  }
  const other = await d.port(OWNER, asking(), signal, { answers: true }).call("read_file", { path: "a" });
  assert.equal(other.ok, false, "the server has no other tool");
  assert.equal(records.some((r) => r.outcome === "done"), false);
  assert.deepEqual([...new Set(records.filter((r) => r.outcome === "refused").map((r) => r.code))], ["CHECK_ANSWERS_NONE", "TOOL_NOT_APPROVED", "ROLE_READS_ONLY", "PROMPT_UNREADABLE"]);
});

test("a reviewer's reading tool can be asked about; a request that cannot be recorded is refused, before and after the owner's answer", async () => {
  const reading = desk();
  const r = reading.d.port({ ...OWNER, role: "reviewer" }, asking(), new AbortController().signal, { answers: true }).call(PROMPT_TOOL, { tool_name: "Read", input: { file_path: "C:\\elsewhere\\a.txt" } });
  const [p] = await waiting(reading.d);
  assert.equal(p!.detail, "C:\\elsewhere\\a.txt");
  reading.d.answer(p!.id, "allow", anyone);
  assert.equal(said(await r).behavior, "allow");

  const unwritten = desk({ fail: (rec) => rec.outcome === "requested" });
  assert.match(said(await unwritten.d.port(OWNER, asking(), new AbortController().signal, { answers: true }).call(PROMPT_TOOL, bash("node --version"))).message!, /could not be recorded/);
  assert.equal(unwritten.d.pending().length, 0);

  const late = desk({ fail: (rec) => rec.outcome === "done" });
  const reply = late.d.port(OWNER, asking(), new AbortController().signal, { answers: true }).call(PROMPT_TOOL, bash("node --version"));
  const [q] = await waiting(late.d);
  late.d.answer(q!.id, "allow", anyone);
  assert.equal(said(await reply).behavior, "deny", "an allowance that cannot be written down is not given");
});

test("a run cannot flood the owner: a few prompts at once, and a bounded number in all", async () => {
  const { d } = desk();
  const port = d.port(OWNER, asking(), new AbortController().signal, { answers: true });
  const open = [1, 2, 3, 4].map((n) => port.call(PROMPT_TOOL, bash(`echo ${n}`)));
  await waiting(d, 4);
  assert.match(said(await port.call(PROMPT_TOOL, bash("echo 5"))).message!, /more often than it may/);
  for (const p of d.pending()) d.answer(p.id, "deny", anyone);
  await Promise.all(open);
  for (let n = 6; n <= 30; n++) { const r = port.call(PROMPT_TOOL, bash(`echo ${n}`)); const [p] = await waiting(d); d.answer(p!.id, "deny", anyone); await r; }
  assert.match(said(await port.call(PROMPT_TOOL, bash("echo 31"))).message!, /more often than it may/);
  assert.equal(d.pending().length, 0);
});

test("a long request is shown cut and said to be, and is not copied back into the answer when it is very large", async () => {
  const { d } = desk();
  const port = d.port(OWNER, asking(), new AbortController().signal, { answers: true });
  const reply = port.call(PROMPT_TOOL, bash("x".repeat(40_000)));
  const [p] = await waiting(d);
  assert.equal(p!.cut, true);
  assert.equal(p!.detail.length, 4_000);
  d.answer(p!.id, "allow", anyone);
  assert.deepEqual(said(await reply), { behavior: "allow" });
});

// ---- the loopback server, asked as an MCP client asks ----

const rpc = async (url: string, token: string, body: Record<string, unknown>) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
  return { status: res.status, json: (res.status === 200 ? await res.json() : null) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ type: string; text: string }>; isError?: boolean; structuredContent?: unknown } } | null };
};

test("the approval server answers an MCP client with one text block, only for the run's token, and is gone when the run is over", async () => {
  const dir = tempDir("q5-server-");
  const { d } = desk();
  const run = new AbortController();
  const events: string[] = [];
  const opened = await openRunPrompts({ desk: d, owner: OWNER, connection: asking(), folder: dir.dir, signal: run.signal, lifetimeMs: 60_000, answers: true, onEvent: (e) => events.push(e.type) });
  try {
    assert.equal(opened.tool, PROMPT_TOOL_FULL);
    const config = JSON.parse(readFileSync(opened.mcpConfigPath, "utf8")) as { mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }> };
    assert.deepEqual(Object.keys(config.mcpServers), ["nexus"]);
    const server = config.mcpServers.nexus!;
    assert.equal(server.type, "http");
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(server.headers.Authorization, "Bearer ${NEXUS_TOOL_TOKEN}");
    const token = opened.env[PROMPT_TOKEN_ENV]!;
    assert.equal(readFileSync(opened.mcpConfigPath, "utf8").includes(token), false, "the token is not in the file");

    assert.equal((await rpc(server.url, token, { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stand-in", version: "0" } } })).status, 200);
    assert.deepEqual((await rpc(server.url, token, { id: 2, method: "tools/list", params: {} })).json!.result!.tools!.map((t) => t.name), [PROMPT_TOOL]);
    assert.equal((await rpc(server.url, "wrong-token", { id: 3, method: "tools/list", params: {} })).status, 401);

    const call = rpc(server.url, token, { id: 4, method: "tools/call", params: { name: PROMPT_TOOL, arguments: bash("node --version") } });
    const [p] = await waiting(d);
    d.answer(p!.id, "allow", anyone);
    const result = (await call).json!.result!;
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result.content!.length, 1);
    assert.equal(result.content![0]!.type, "text");
    assert.deepEqual(JSON.parse(result.content![0]!.text), { behavior: "allow", updatedInput: { command: "node --version" } });

    await opened.close();
    assert.equal(existsSync(opened.mcpConfigPath), false, "the configuration is removed");
    await assert.rejects(rpc(server.url, token, { id: 5, method: "tools/list", params: {} }), "the server is gone");
    assert.deepEqual(events, ["issued", "refused", "revoked"], "the wrong token was refused and noted");
  } finally { await opened.close(); dir.cleanup(); }
});

// ---- the launch, and the run as NEXUS supervises it ----

const line = (o: Record<string, unknown>) => JSON.stringify({ session_id: SID, ...o });
const init = (over: Record<string, unknown> = {}) => line({
  type: "system", subtype: "init", model: MODEL, claude_code_version: RUNTIME, apiKeySource: "none", permissionMode: "default",
  tools: ["Read", "Edit", "Bash", "StructuredOutput", PROMPT_TOOL_FULL], mcp_servers: [{ name: "nexus", status: "connected" }], plugins: [], ...over,
});
const assistant = (content: unknown[]) => line({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: MODEL, content } });
const result = () => line({ type: "result", subtype: "success", is_error: false, num_turns: 2, result: '{"ok":true}', total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } });
const observed = (detail: string): Evidence => ({ result: "passed", basis: "observed", detail });
const facts = (c: Connection): ConnectionFacts => ({
  authentication: observed("signed in by the owner"), model: { ...observed("model"), model: c.model }, toolMediation: observed("handshake"),
  billing: { ...observed("subscription"), source: "subscription" }, records: observed("sink"), backends: [],
  approval: { by: "owner", configuration: configurationDigest(c), expiresAt: "2026-12-26T00:00:00.000Z" }, liveAdmission: true, now: NOW,
});
const grant = (c: Connection): Admission => ({ connectionId: c.id, configuration: configurationDigest(c), expiresAt: "2026-12-19T18:00:00.000Z", runsLeft: 1, by: "owner" });
const ENV = { PATH: "C:\\bin", USERPROFILE: "C:\\Users\\x", ANTHROPIC_API_KEY: "secret", NEXUS_TOOL_TOKEN: "from-outside" };
interface Seen { args: string[]; env: Record<string, string>; asked: Array<{ behavior: string }>; closed: number; opened: number; killed: number }

/**
 * A stand-in for the program: it reads the MCP configuration it was pointed at, asks the approval tool over HTTP with the token from its
 * environment for each command it "wants" to run. As observed in Q5, the program reports the model's tool use BEFORE it asks, whatever the answer.
 * With `hangs`, it then "runs" what was allowed until it is ended, and hands over no result: a command that is still going when the owner stops the run.
 * With `survives`, ending it cannot be shown to have ended everything it started.
 */
function program(wants: string[], o: { init?: Record<string, unknown>; extra?: (allowed: boolean[]) => string[]; hangs?: boolean; survives?: boolean } = {}) {
  const seen: Seen = { args: [], env: {}, asked: [], closed: 0, opened: 0, killed: 0 };
  let end = (): void => {};
  const ended = new Promise<void>((r) => { end = r; });
  const launcher: NativeLauncher = {
    launch(spec): NativeProcess {
      seen.args = spec.args; seen.env = spec.env;
      async function* out() {
        yield init(o.init);
        const at = spec.args.indexOf("--mcp-config");
        const allowed: boolean[] = [];
        if (at >= 0) {
          const server = (JSON.parse(readFileSync(spec.args[at + 1]!, "utf8")) as { mcpServers: { nexus: { url: string } } }).mcpServers.nexus;
          for (const command of wants) {
            yield assistant([{ type: "tool_use", id: `tu_${allowed.length + 1}`, name: "Bash", input: { command } }]);
            const r = await rpc(server.url, spec.env[PROMPT_TOKEN_ENV]!, { id: 1, method: "tools/call", params: { name: PROMPT_TOOL, arguments: bash(command) } });
            const answer = JSON.parse(r.json!.result!.content![0]!.text) as { behavior: string };
            seen.asked.push(answer);
            allowed.push(answer.behavior === "allow");
          }
        }
        yield* (o.extra?.(allowed) ?? []);
        if (o.hangs) { await ended; return; }
        yield result();
      }
      return {
        lines: out(), exited: Promise.resolve({ code: 0, signal: null }),
        kill: async () => { seen.killed += 1; end(); if (o.survives) throw new Error("1 program(s) it started could not be ended"); },
      };
    },
  };
  return { launcher, seen };
}

async function run(c: Connection, p: ReturnType<typeof program>, o: { answer?: (d: PromptDesk) => Promise<void>; prompts?: boolean; promptTool?: boolean; role?: "implementer" | "reviewer"; waitMs?: number; signal?: AbortSignal } = {}) {
  const dir = tempDir("q5-run-");
  const w = await workspace(o.role ?? "implementer");
  const s = sink();
  const d = new PromptDesk({ record: s.record, waitMs: o.waitMs ?? 5_000 });
  const owner: Owner = { ...OWNER, runId: "RUN-l", role: o.role ?? "implementer" };
  let opened: NativePrompts | undefined;
  const adapter = claudeNativeAdapter({
    rightsProblem: async () => null, launcher: p.launcher, connection: c, role: owner.role, workspaceRoot: "C:\\work\\p1", envSource: () => ENV, limits: DEFAULT_LIMITS, maxTurns: 20, maxBudgetUsd: 1,
    timeoutMs: 60_000, noKeyMeans: "subscription", newSessionId: () => SID,
    ...(o.prompts === false ? {} : { prompts: async (signal: AbortSignal, lifetimeMs: number) => {
      p.seen.opened += 1;
      const made = await openRunPrompts({ desk: d, owner, connection: c, folder: dir.dir, signal, lifetimeMs, answers: true });
      opened = { ...made, close: async () => { p.seen.closed += 1; await made.close(); } };
      return opened;
    } }),
  });
  try {
    const answering = o.answer?.(d);
    const report = await superviseRun({
      runId: "RUN-l", adapter, connection: c, facts: facts(c), session: w.session, record: s.record, prompt: "the task", timeoutMs: 10_000, effort: "low", admission: grant(c),
      ...(o.promptTool === false || !nativeAsks(c) ? {} : { promptTool: PROMPT_TOOL }),
      ...(o.signal ? { signal: o.signal } : {}),
    });
    await answering;
    return { report, seen: p.seen, records: s.records, config: opened?.mcpConfigPath, desk: d };
  } finally { await w.cleanup(); dir.cleanup(); }
}
const answerEach = (verdicts: Array<"allow" | "deny">) => async (d: PromptDesk) => {
  for (const v of verdicts) { let p; for (let i = 0; i < 2_000 && !(p = d.pending()[0]); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(p, "a prompt waits for the owner"); d.answer(p.id, v, anyone); }
};
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("a run in the asking mode: launched with the approval tool, each prompt answered by the owner, a refusal respected, everything recorded, and all of it closed", async () => {
  const c = asking();
  const r = await run(c, program(["node --version", "git push"]), { answer: answerEach(["allow", "deny"]) });
  assert.equal(r.report.status, "completed", r.report.reason);
  assert.equal(after(r.seen.args, "--permission-mode"), "manual");
  assert.equal(after(r.seen.args, "--permission-prompt-tool"), PROMPT_TOOL_FULL);
  assert.equal(after(r.seen.args, "--mcp-config"), r.config);
  assert.ok(r.seen.args.includes("--strict-mcp-config"));
  assert.equal(after(r.seen.args, "--allowedTools")?.includes("mcp__"), false, "the approval tool is not pre-approved as a tool of the model");
  assert.match(r.seen.env[PROMPT_TOKEN_ENV]!, /^[A-Za-z0-9_-]{20,}$/);
  assert.notEqual(r.seen.env[PROMPT_TOKEN_ENV], "from-outside", "the run's own token, not whatever the owner's environment held");
  assert.equal(r.seen.env.ANTHROPIC_API_KEY, undefined, "the environment is still the allow-list");
  assert.deepEqual(r.seen.asked.map((a) => a.behavior), ["allow", "deny"]);
  assert.deepEqual(r.records.filter((x) => x.tool === "approve").map((x) => [x.subject, x.outcome, x.code]),
    [["Bash", "requested", ""], ["Bash", "done", "OWNER_ALLOWED"], ["Bash", "requested", ""], ["Bash", "refused", "OWNER_REFUSED"]]);
  // As in the Q5 record: a native row says the model asked for the tool. Whether it then ran is what the approve row beside it says.
  assert.deepEqual(r.records.filter((x) => x.tool === "approve" || x.code.startsWith("native:")).map((x) => x.code || x.outcome),
    ["native:Bash", "requested", "OWNER_ALLOWED", "native:Bash", "requested", "OWNER_REFUSED"]);
  assert.deepEqual([r.seen.opened, r.seen.closed], [1, 1]);
  assert.equal(existsSync(r.config!), false);
  assert.equal(r.desk.pending().length, 0);
});

test("an unanswered prompt times out as a refusal and the run goes on without that step", async () => {
  const r = await run(asking(), program(["node --version"]), { waitMs: 30 });
  assert.equal(r.report.status, "completed", r.report.reason);
  assert.deepEqual(r.seen.asked.map((a) => a.behavior), ["deny"]);
  assert.deepEqual(r.records.filter((x) => x.tool === "approve").map((x) => x.code), ["", "PROMPT_TIMEOUT"]);
  assert.equal(r.records.filter((x) => x.code.startsWith("native:")).length, 1, "the request was reported; it was not allowed");
});

test("without the approval tool the asking mode is still refused at launch, and dontAsk is launched exactly as before", async () => {
  const none = await run(asking(), program([]), { prompts: false });
  assert.equal(none.report.status === "completed", false);
  assert.match(none.report.reason, /PROMPT_TOOL/);
  assert.deepEqual(none.seen.args, [], "nothing was started");

  const quiet = await run(asking({ permissionMode: "dontAsk" }), program([], { init: { permissionMode: "dontAsk", tools: ["Read", "Edit", "Bash", "StructuredOutput"], mcp_servers: [] } }));
  assert.equal(quiet.report.status, "completed", quiet.report.reason);
  assert.equal(quiet.seen.opened, 0, "no server is opened for a mode that asks nobody");
  assert.equal(quiet.seen.args.includes("--permission-prompt-tool"), false);
  assert.equal(quiet.seen.args.includes("--mcp-config"), false);
  assert.equal(quiet.seen.env[PROMPT_TOKEN_ENV], undefined);
});

test("the start report is judged as before: the approval tool is expected only where NEXUS gave it, and nothing else of its kind is", async () => {
  const unexpected = await run(asking(), program([]), { promptTool: false });
  assert.equal(unexpected.report.code, "TOOL_NOT_ALLOWED");
  const foreign = await run(asking(), program([], { init: { mcp_servers: [{ name: "nexus", status: "connected" }, { name: "other", status: "connected" }], tools: ["Read", "Edit", "Bash", PROMPT_TOOL_FULL, "mcp__other__x"] } }));
  assert.equal(foreign.report.code, "UNMEDIATED_TOOL");
  const down = await run(asking(), program([], { init: { mcp_servers: [{ name: "nexus", status: "failed" }] } }));
  assert.equal(down.report.code, "PROTOCOL");
  assert.match(down.report.reason, /did not connect/);
  const mode = await run(asking(), program([], { init: { permissionMode: "bypassPermissions" } }));
  assert.equal(mode.report.code, "UNMEDIATED_TOOL");
  for (const r of [unexpected, foreign, down, mode]) { assert.equal(r.seen.closed, 1, "closed however the run ended"); assert.equal(existsSync(r.config!), false); }
});

test("the model using the approval tool as a tool of its own ends the run", async () => {
  const r = await run(asking(), program([], { extra: () => [assistant([{ type: "tool_use", id: "tu_9", name: PROMPT_TOOL_FULL, input: bash("git push") }])] }));
  assert.equal(r.report.code, "UNMEDIATED_TOOL");
  assert.match(r.report.reason, /only the provider's program may ask/);
});

// ---- Q6: the owner's stop of a run in the asking mode ----

const until = async (what: () => boolean) => { for (let i = 0; i < 2_000 && !what(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(what(), "what was waited for happened"); };

test("Q6: the owner's stop while a prompt is open refuses the prompt, ends the program, and closes everything the run was given", async () => {
  const stop = new AbortController();
  const r = await run(asking(), program(["node --version"], { hangs: true }), { signal: stop.signal, answer: async (d) => { await until(() => d.pending().length === 1); stop.abort("halted"); } });
  assert.equal(r.report.code, "CANCELLED", r.report.reason);
  assert.notEqual(r.report.status, "completed");
  assert.equal(r.report.unconfirmed, undefined, "the program was ended and said so");
  assert.equal(r.seen.killed, 1);
  assert.deepEqual(r.records.filter((x) => x.tool === "approve").map((x) => x.code || x.outcome), ["requested", "RUN_ENDED"]);
  assert.deepEqual([r.seen.opened, r.seen.closed], [1, 1]);
  assert.equal(existsSync(r.config!), false);
  assert.equal(r.desk.pending().length, 0);
});

test("Q6: the owner's stop while an allowed command is still going ends the program; the allowance stays on record and no result is taken", async () => {
  const stop = new AbortController();
  const p = program(['node -e "setTimeout(Object,100000)" q6-wait'], { hangs: true });
  const r = await run(asking(), p, { signal: stop.signal, answer: async (d) => { await answerEach(["allow"])(d); await until(() => p.seen.asked.length === 1); stop.abort("halted"); } });
  assert.equal(r.report.code, "CANCELLED", r.report.reason);
  assert.equal(r.report.answered, false, "a stopped run handed over no result");
  assert.equal(r.report.unconfirmed, undefined);
  assert.equal(r.seen.killed, 1);
  assert.deepEqual(r.records.filter((x) => x.tool === "approve").map((x) => x.code || x.outcome), ["requested", "OWNER_ALLOWED"]);
  assert.deepEqual([r.seen.opened, r.seen.closed], [1, 1]);
  assert.equal(existsSync(r.config!), false);
});

test("Q6: a stop that cannot show everything ended is reported as not confirmed, and what the run was given is closed all the same", async () => {
  const stop = new AbortController();
  const p = program(["node --version"], { hangs: true, survives: true });
  const r = await run(asking(), p, { signal: stop.signal, answer: async (d) => { await answerEach(["allow"])(d); await until(() => p.seen.asked.length === 1); stop.abort("paused"); } });
  assert.equal(r.report.code, "CANCELLED", r.report.reason);
  assert.equal(r.report.unconfirmed, true);
  assert.deepEqual([r.seen.opened, r.seen.closed], [1, 1]);
  assert.equal(existsSync(r.config!), false);
});
