// AO-3, AO-4: continuing a role's provider conversation. A task is begun again only where the program confirms that there is no such
// conversation and that nothing was run. Offline: the programs' output is replayed from synthetic lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { codexAdapter, codexArgs } from "../../src/adapters/codex/adapter.ts";
import { claudeNativeAdapter, type NativeLauncher } from "../../src/adapters/claude-code/native-adapter.ts";
import { NATIVE_STREAM_LIMITS } from "../../src/adapters/claude-code/policy.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import type { ProviderAdapter, ProviderEvent, ToolPort } from "../../src/providers/types.ts";
import { standardDisclosureDigest } from "../../src/standard/disclosure.ts";
import { followUpTask, sectionsOf } from "../../src/runner/task.ts";

const j = (o: unknown): string => JSON.stringify(o);
const noTools: ToolPort = { definitions: () => [], call: async () => ({ ok: false, content: "" }) };
const ID = "0199a213-81c0-7800-8aa1-bbab2a035a53";

interface Ran { lines: string[]; exit?: number; errors?: string }
/** A launcher that plays one scripted program per launch and keeps what each was started with. */
function programs(...runs: Ran[]) {
  const launched: Array<{ args: string[]; input: string }> = [];
  const launcher: NativeLauncher = {
    launch: (spec) => {
      launched.push({ args: spec.args, input: spec.input });
      const run = runs[launched.length - 1] ?? { lines: [], exit: 1 };
      return { lines: (async function* () { yield* run.lines; })(), exited: Promise.resolve({ code: run.exit ?? 0, signal: null, errors: run.errors ?? "" }), kill: async () => {} };
    },
  };
  return { launcher, launched };
}
const connection = (adapterId: "codex" | "claude-code"): Connection => ({
  id: "CONN-r", adapterId, transport: "live", model: "default", runtime: "0.99.1", tools: [], billingAllowed: ["subscription"], programs: "native", isolationBackend: null,
  providerEgress: "unrestricted-accepted", execution: "native", nativeTools: adapterId === "codex" ? ["ReadOnlyCommand", "Command", "Edit"] : ["Read", "Edit"], permissionMode: "dontAsk", riskDisclosure: standardDisclosureDigest(),
});
const codex = (launcher: NativeLauncher): ProviderAdapter => codexAdapter({
  launcher, rightsProblem: async () => null, rulesProblem: async () => null, connection: connection("codex"), role: "implementer", workspaceRoot: "C:\\work\\project", timeoutMs: 60_000,
  envSource: () => ({ PATH: "C:\\bin" }), ask: async (args) => ({ code: 0, out: args[0] === "--version" ? "codex-cli 0.99.1" : "Logged in using ChatGPT" }),
});
const claude = (launcher: NativeLauncher): ProviderAdapter => claudeNativeAdapter({
  rightsProblem: async () => null, launcher, connection: connection("claude-code"), role: "implementer", workspaceRoot: "C:\\work\\p1", envSource: () => ({ PATH: "C:\\bin" }),
  limits: NATIVE_STREAM_LIMITS, maxBudgetUsd: 1, timeoutMs: 60_000, noKeyMeans: "subscription", newSessionId: () => "11111111-2222-4333-8444-555555555555",
});
async function events(adapter: ProviderAdapter): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of adapter.start({ runId: "R", model: "default", prompt: "the whole task", followUp: "what is new", resume: ID, signal: new AbortController().signal }, noTools).events) out.push(e);
  return out;
}

const turn = [j({ type: "turn.started" }), j({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "{\"ok\":true}" } }), j({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })];
const init = (session: string) => j({ type: "system", subtype: "init", session_id: session, tools: [], mcp_servers: [], plugins: [], apiKeySource: "none", model: "claude-sonnet-5-5", claude_code_version: "2.1.358" });
const lostResult = (words: string) => j({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, errors: [words] });

test("Codex: a resumed turn that does not announce its thread is read as it is, and is not run a second time", async () => {
  const p = programs({ lines: turn });
  const seen = await events(codex(p.launcher));
  assert.equal(p.launched.length, 1);
  assert.equal(seen.at(-1)!.type, "completed", j(seen.at(-1)));
  const started = seen.find((e) => e.type === "started")!;
  assert.equal(started.type === "started" ? started.conversation : "", ID);
  assert.ok(p.launched[0]!.input.startsWith("what is new"), "a continued conversation is told what is new");
});

for (const [name, run] of [
  ["a turn that ran and failed", { lines: [j({ type: "turn.started" }), j({ type: "turn.failed", error: { message: "boom" } })], exit: 1 }],
  ["a program that ended saying nothing of why", { lines: [], exit: 1 }],
  ["a program that could not sign in", { lines: [], exit: 1, errors: "Error: 401 Unauthorized" }],
  ["a program that was ended", { lines: [], exit: null as unknown as number, errors: "no conversation found" }],
  ["a missing conversation named after work had begun", { lines: [j({ type: "turn.started" })], exit: 1, errors: "no conversation found" }],
] as Array<[string, Ran]>) {
  test(`Codex: ${name} is not run again`, async () => {
    const p = programs(run);
    const seen = await events(codex(p.launcher));
    assert.equal(p.launched.length, 1);
    assert.notEqual(seen.at(-1)!.type, "completed");
  });
}

test("Codex: a conversation the program confirms it does not have is begun again with the whole task, once", async () => {
  const p = programs({ lines: [], exit: 1, errors: `Error: no rollout found for thread id ${ID}` }, { lines: [j({ type: "thread.started", thread_id: "0199a213-0000-7800-8aa1-bbab2a035a53" }), ...turn] });
  const seen = await events(codex(p.launcher));
  assert.equal(p.launched.length, 2);
  assert.ok(!p.launched[1]!.args.includes("resume"));
  assert.ok(p.launched[1]!.input.startsWith("the whole task"));
  assert.equal(seen.at(-1)!.type, "completed");
});

// Observed live with codex-cli 0.179.0: the program refuses a resume that names a subagent setting, before it calls a model. The setting
// belongs to the thread and is retained: a thread created with --no-subagents offers none when it is resumed (qualification Q-1).
const REFUSED = "Error: --subagents and --no-subagents require a fresh local exec prompt";
/** A stand-in for that program's argument check: what it refuses, it refuses with those words; otherwise it plays the given turn. */
function codex0179(...runs: Ran[]) {
  const launched: string[][] = [];
  const launcher: NativeLauncher = {
    launch: (spec) => {
      launched.push(spec.args);
      const refused = spec.args.includes("resume") && spec.args.some((a) => a === "--subagents" || a === "--no-subagents");
      const run: Ran = refused ? { lines: [], exit: 1, errors: REFUSED } : runs.shift() ?? { lines: [], exit: 1 };
      return { lines: (async function* () { yield* run.lines; })(), exited: Promise.resolve({ code: run.exit ?? 0, signal: null, errors: run.errors ?? "" }), kill: async () => {} };
    },
  };
  return { launcher, launched };
}
const announced = (thread: string): Ran => ({ lines: [j({ type: "thread.started", thread_id: thread }), ...turn] });

test("Codex: a resume is not sent the subagent setting the program refuses on it, and continues the same conversation", async () => {
  const p = codex0179(announced(ID));
  const seen = await events(codex(p.launcher));
  assert.equal(p.launched.length, 1);
  assert.equal(seen.at(-1)!.type, "completed", j(seen.at(-1)));
  const started = seen.find((e) => e.type === "started")!;
  assert.equal(started.type === "started" ? started.conversation : "", ID);
});

test("Codex: a resume differs from a new conversation only by that setting, so sandbox and isolation are the same", () => {
  for (const sandbox of ["read-only", "workspace-write"] as const) {
    const options = { model: "m", sandbox, cwd: "C:\\work\\project", effort: "low", outputSchema: "schema.json" };
    const fresh = codexArgs(options), resumed = codexArgs({ ...options, resume: ID });
    assert.equal(fresh.filter((a) => a === "--no-subagents").length, 1, "a new conversation is created without subagents");
    assert.deepEqual(resumed, [...fresh.slice(0, -1).filter((a) => a !== "--no-subagents"), "resume", ID, "-"]);
  }
});

test("Codex: the conversation begun after a missing one is created without subagents", async () => {
  const p = codex0179({ lines: [], exit: 1, errors: `Error: thread/resume: thread/resume failed: no rollout found for thread id ${ID} (code -32600)` }, announced("0199a213-0000-7800-8aa1-bbab2a035a53"));
  const seen = await events(codex(p.launcher));
  assert.equal(p.launched.length, 2);
  assert.ok(!p.launched[0]!.includes("--no-subagents") && p.launched[0]!.includes("resume"));
  assert.ok(p.launched[1]!.includes("--no-subagents") && !p.launched[1]!.includes("resume"));
  assert.equal(seen.at(-1)!.type, "completed");
});

test("Claude Code: a conversation the program confirms it does not have is begun again with the whole task, once", async () => {
  const words = `No conversation found with session ID: ${ID}`;
  for (const lost of [{ lines: [lostResult(words)], exit: 1 }, { lines: [], exit: 1, errors: words }]) {
    const p = programs(lost, { lines: [init("11111111-2222-4333-8444-555555555555")], exit: 0 });
    await events(claude(p.launcher));
    assert.equal(p.launched.length, 2, j(lost));
    assert.ok(p.launched[0]!.args.includes("--resume") && p.launched[0]!.input === "what is new");
    assert.ok(p.launched[1]!.args.includes("--session-id") && p.launched[1]!.input === "the whole task");
  }
});

for (const [name, run] of [
  ["answered without its start report", { lines: [j({ type: "assistant", session_id: ID, message: { id: "m1", content: [{ type: "text", text: "done" }] } })], exit: 1, errors: "No conversation found" }],
  ["reports turns it ran", { lines: [j({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 2, errors: ["session not found"] })], exit: 1 }],
  ["ended saying nothing of why", { lines: [], exit: 1 }],
] as Array<[string, Ran]>) {
  test(`Claude Code: a resumed program that ${name} is not run again`, async () => {
    const p = programs(run);
    const seen = await events(claude(p.launcher));
    assert.equal(p.launched.length, 1);
    assert.notEqual(seen.at(-1)!.type, "completed");
  });
}

// AO-6: a continued conversation is told what is new. NEXUS keeps the whole record; a new conversation is given all of it.
const task = (findings: string[], runs: number) => JSON.stringify({
  schema: "nexus.provider-task/1", role: "architect", step: "ARCHITECT_ASSESSMENT", instructions: "Verify.", answer: { verdict: "text" },
  ids: { projectId: "P", assignmentId: "A-1", sessionId: "S" }, requirements: [{ id: "R-1", text: "x".repeat(300) }],
  input: { candidateId: "A-1:c1", report: { summary: "s".repeat(400) },
    record: { untrusted: { plan: { summary: "p".repeat(500) }, earlierFindings: findings.map((d, i) => ({ id: `F-${i}`, description: d.repeat(300) })) }, recorded: { runs: Array.from({ length: runs }, (_, i) => ({ ref: `run:${i}`, note: "n".repeat(250) })) } } },
});

test("a follow-up carries the instructions, the requirements and what is new, not what the conversation already has", () => {
  const first = task(["a"], 2);
  const told = new Set(sectionsOf(first));
  const next = followUpTask(task(["a", "b"], 3), told);
  const doc = JSON.parse(next) as { instructions: string; requirements: unknown[]; input: { candidateId: string; report: unknown; record: { untrusted: { plan: unknown; earlierFindings: unknown[] }; recorded: { runs: unknown[] } } } };
  assert.equal(doc.instructions, "Verify.");
  assert.equal(doc.requirements.length, 1);
  assert.equal(doc.input.candidateId, "A-1:c1");
  assert.match(String(doc.input.report), /given earlier/);
  assert.match(JSON.stringify(doc.input.record.untrusted.plan), /given earlier/);
  assert.equal(doc.input.record.untrusted.earlierFindings.length, 2, "the new finding and a note of the one already given");
  assert.match(JSON.stringify(doc.input.record.untrusted.earlierFindings), /F-1/);
  assert.match(JSON.stringify(doc.input.record.recorded.runs), /run:2/);
  assert.doesNotMatch(next, /run:0|F-0|p{500}/);
  assert.equal(followUpTask(first, new Set()), first, "a conversation that was told nothing is given everything");
});

// BO-1: a program that was asked to continue a conversation is read to the end, or is ended. It is never left working unread.
const OTHER = "0199a213-9999-7800-8aa1-bbab2a035a53";
const said = (session: string) => j({ type: "assistant", session_id: session, message: { id: "m1", content: [{ type: "text", text: "working" }] } });
const succeeded = (session: string) => j({ type: "result", subtype: "success", session_id: session, is_error: false, num_turns: 2, structured_output: { ok: true } });
/** A program whose reading is watched: how many of its lines were taken, and whether it was ended. */
function observed(lines: string[], endless = false) {
  const state = { taken: 0, killed: false, launches: 0 };
  let stop: () => void = () => {};
  const ended = new Promise<void>((resolve) => { stop = resolve; });
  const launcher: NativeLauncher = {
    launch: () => {
      state.launches += 1;
      return {
        lines: (async function* () { for (const line of lines) { state.taken += 1; yield line; } if (endless) await ended; })(),
        exited: (endless ? ended : Promise.resolve()).then(() => ({ code: 0, signal: null, errors: "" })),
        kill: async () => { state.killed = true; stop(); },
      };
    },
  };
  return { launcher, state };
}

test("Claude Code: a resumed run reporting another session identity is observed to its end and its result is kept", async () => {
  const p = observed([init(OTHER), said(OTHER), succeeded(OTHER)]);
  const seen = await events(claude(p.launcher));
  assert.equal(p.state.launches, 1);
  assert.equal(p.state.taken, 3, "every line the program wrote was read");
  assert.equal(seen.at(-1)!.type, "completed", j(seen.at(-1)));
  const started = seen.find((e) => e.type === "started")!;
  assert.ok(started.type === "started" && started.conversation === OTHER && started.diverted === true, j(started));
});

test("Claude Code: a third identity within one run is still refused", async () => {
  const p = observed([init(OTHER), said("0199a213-7777-7800-8aa1-bbab2a035a53")]);
  const seen = await events(claude(p.launcher));
  assert.equal(seen.at(-1)!.type, "invalid", j(seen.at(-1)));
});

test("Claude Code: a fault before anything ran, then work, ends the program at once and records the fault", { timeout: 5_000 }, async () => {
  const p = observed(["not an event", said(ID)], true);
  const seen = await events(claude(p.launcher));
  assert.equal(p.state.launches, 1, "work was seen, so nothing is run again");
  assert.equal(p.state.killed, true, "the program is not left working unread");
  assert.equal(seen.at(-1)!.type, "invalid", j(seen.at(-1)));
});

for (const [name, words] of [
  ["Claude Code", [j({ type: "result", session_id: ID, subtype: "error_during_execution", is_error: true, num_turns: 3, terminal_reason: "prompt_too_long", errors: ["Prompt is too long"] })]],
] as Array<[string, string[]]>) {
  test(`${name}: a conversation with no room left is told apart, for the owner to continue from the record`, async () => {
    const seen = await events(claude(observed([init(ID), ...words]).launcher));
    const last = seen.at(-1)!;
    assert.ok(last.type === "failed" && last.blocked && last.limit === "context", j(last));
  });
}

test("Codex: a full context window is told apart in the same way", async () => {
  const full = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
  const seen = await events(codex(observed([j({ type: "thread.started", thread_id: ID }), j({ type: "turn.started" }), j({ type: "turn.failed", error: { message: full } })]).launcher));
  const last = seen.find((e) => e.type === "failed")!;
  assert.ok(last.type === "failed" && last.blocked && last.limit === "context", j(seen));
});

test("Claude Code: a compaction the program reports is passed on", async () => {
  const boundary = j({ type: "system", subtype: "compact_boundary", session_id: ID, compact_metadata: { trigger: "auto" } });
  const seen = await events(claude(observed([init(ID), boundary, succeeded(ID)]).launcher));
  assert.ok(seen.some((e) => e.type === "context" && e.kind === "compaction"), j(seen));
});
