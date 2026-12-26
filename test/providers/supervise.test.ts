// The supervised run: SYNTHETIC event streams, including hostile ones. An effect NEXUS did not mediate fails the run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { superviseRun, type SuperviseOptions } from "../../src/providers/supervise.ts";
import type { ProviderEvent, ToolRecord } from "../../src/providers/types.ts";
import type { ExecutionSession } from "../../src/execution/types.ts";
import { completed, connection, facts, NOW, scripted, sink, started, workspace, type Scripted, type Step } from "./kit.ts";

async function run(steps: Step[], over: Partial<SuperviseOptions> = {}, failOn?: Parameters<typeof sink>[0]) {
  const w = await workspace("implementer");
  const s = sink(failOn);
  const adapter = scripted(steps);
  const c = connection();
  try {
    const report = await superviseRun({ runId: "RUN-1", adapter, connection: c, facts: facts(c), session: w.session, record: s.record, prompt: "synthetic task", timeoutMs: 5_000, ...over });
    let files: string[] = [];
    try { files = w.session.listFiles(); } catch { /* the session was closed by the test */ }
    return { report, adapter, records: s.records, files };
  } finally { await w.cleanup(); }
}
const write = { use: "write_file", input: { path: "src/b.ts", content: "export const b = 2;\n" } };

test("a mediated run completes, with every request and the outcome recorded", async () => {
  const r = await run([started(), write, completed({ summary: "added b" })]);
  assert.equal(r.report.code, "COMPLETED");
  assert.equal(r.report.status, "completed");
  assert.deepEqual(r.report.output, { summary: "added b" });
  assert.ok(r.files.includes("src/b.ts"));
  assert.deepEqual(r.records.map((x) => [x.tool, x.outcome]), [["run", "requested"], ["write_file", "requested"], ["write_file", "done"], ["run", "done"]]);
});

test("a connection that is not ready is never started", async () => {
  const c = connection();
  const f = facts(c);
  delete f.approval;
  const r = await run([started(), completed()], { facts: f });
  assert.equal(r.report.code, "NOT_READY");
  assert.equal(r.adapter.starts, 0);
  assert.match(r.report.reason, /owner-approval/);
});

test("nothing is started when the run cannot be recorded", async () => {
  const r = await run([started(), completed()], {}, () => true);
  assert.equal(r.report.code, "RECORDING_FAILED");
  assert.equal(r.adapter.starts, 0);
});

const hostile: Array<[string, Step[], string]> = [
  ["a provider-native tool", [started(), { type: "foreign-tool", name: "Bash" }, completed()], "UNMEDIATED_TOOL"],
  ["a native tool offered at start", [started({ foreign: ["Bash"] }), completed()], "UNMEDIATED_TOOL"],
  ["a native tool after the result", [started(), completed(), { type: "foreign-tool", name: "Write" }], "UNMEDIATED_TOOL"],
  ["a NEXUS tool announced but never asked of NEXUS", [started(), { type: "tool-use", callId: "x", tool: "write_file", input: { path: "a", content: "b" } }, completed()], "UNMEDIATED_TOOL"],
  ["a call NEXUS received that the model never made", [started(), { silent: "list_files" }, completed()], "UNEXPLAINED_CALL"],
  ["a tool not in the allow-list", [started(), { use: "run_script", input: { script: "x.js" } }, completed()], "TOOL_NOT_ALLOWED"],
  ["a tool offered that the connection does not allow", [started({ tools: ["read_file", "delete_file"] }), completed()], "TOOL_NOT_ALLOWED"],
  ["API key billing where subscription is expected", [started({ billing: "api-key" }), completed()], "BILLING_SOURCE"],
  ["unknown billing", [started({ billing: "unknown" }), completed()], "BILLING_SOURCE"],
  ["billing that changes during the run", [started(), { type: "billing", billing: "usage-credits" }, completed()], "BILLING_SOURCE"],
  ["another model at start", [started({ model: "claude-opus-5-5" }), completed()], "MODEL_MISMATCH"],
  ["a model change during the run", [started(), { type: "model", model: "claude-sonnet-5" }, completed()], "MODEL_MISMATCH"],
  ["another runtime version", [started({ runtime: "2.1.999" }), completed()], "RUNTIME_MISMATCH"],
  ["no start event", [completed()], "PROTOCOL"],
  ["a second start event", [started(), started(), completed()], "PROTOCOL"],
  ["two results", [started(), completed(), completed()], "PROTOCOL"],
  ["no result", [started()], "PROTOCOL"],
  ["an invalid line", [started(), { type: "invalid", reason: "a stream line is not valid JSON" }], "PROTOCOL"],
  ["an event of an unknown kind", [started(), { type: "surprise" } as unknown as ProviderEvent, completed()], "PROTOCOL"],
  ["a provider failure", [started(), { type: "failed", blocked: false, reason: "boom" }], "PROVIDER_FAILED"],
  ["a usage limit", [started(), { type: "failed", blocked: true, reason: "usage limit" }], "PROVIDER_BLOCKED"],
];

for (const [name, steps, code] of hostile) {
  test(`hostile stream: ${name} -> ${code}`, async () => {
    const r = await run(steps);
    assert.equal(r.report.code, code, r.report.reason);
    assert.notEqual(r.report.status, "completed");
    assert.equal(r.report.output, undefined);
    assert.deepEqual(r.records.at(-1), { ...r.records.at(-1), tool: "run", outcome: "failed", code });
  });
}

test("after a violation the provider is cancelled and later requests do nothing", async () => {
  const r = await run([started(), { type: "foreign-tool", name: "Bash" }, write, completed()]);
  assert.equal(r.report.code, "UNMEDIATED_TOOL");
  assert.equal(r.adapter.cancels, 1);
  assert.ok(!r.files.includes("src/b.ts"));
  assert.equal((await r.adapter.port!.call("list_files", {})).ok, false);
});

test("a violation raised while the stream is silent ends the run at once", async () => {
  const r = await run([started(), { silent: "Bash" }, { hang: true }], { timeoutMs: 60_000 });
  assert.equal(r.report.code, "TOOL_NOT_ALLOWED");
  assert.equal(r.adapter.cancels, 1);
});

test("cancellation stops the run, the provider and every further effect", async () => {
  const controller = new AbortController();
  const r = await run([started(), { run: () => { controller.abort(); } }, { hang: true }, write, completed()], { signal: controller.signal });
  assert.equal(r.report.status, "cancelled");
  assert.equal(r.report.code, "CANCELLED");
  assert.equal(r.adapter.cancels, 1);
  assert.equal((await r.adapter.port!.call("write_file", { path: "src/late.ts", content: "x" })).ok, false);
  assert.ok(!r.files.includes("src/late.ts"));
});

test("a run cancelled before it starts never starts the provider", async () => {
  const controller = new AbortController();
  controller.abort();
  const r = await run([started(), completed()], { signal: controller.signal });
  assert.equal(r.report.code, "CANCELLED");
  assert.equal(r.adapter.starts, 0);
});

test("a silent provider is stopped by the time limit", async () => {
  const r = await run([started(), { hang: true }], { timeoutMs: 50 });
  assert.equal(r.report.code, "TIMEOUT");
  assert.equal(r.adapter.cancels, 1);
});

test("an endless stream is bounded", async () => {
  const flood: Step[] = [started(), ...Array.from({ length: 30 }, (): Step => ({ type: "model", model: "claude-sonnet-5-5" })), completed()];
  const r = await run(flood, { maxEvents: 10 });
  assert.equal(r.report.code, "PROTOCOL");
});

test("a long run is not ended for the number of things the program reported", async () => {
  const long: Step[] = [started(), ...Array.from({ length: 6_000 }, (): Step => ({ type: "model", model: "claude-sonnet-5-5" })), completed()];
  const r = await run(long, {});
  assert.equal(r.report.status, "completed", r.report.reason);
});

test("the provider is told the moment NEXUS stops a run, before abort() returns", async () => {
  const controller = new AbortController();
  const seen: unknown[] = [];
  await run([started(), { run: (request) => {
    controller.abort("halted");
    seen.push(request.signal.aborted, request.signal.reason);
  } }, { hang: true }], { signal: controller.signal });
  assert.deepEqual(seen, [true, "halted"]);
});

test("the provider is told when the run is stopped for any other reason, and when it is over", async () => {
  const why = async (steps: Step[], over: Partial<SuperviseOptions> = {}): Promise<unknown> => {
    let signal: AbortSignal | undefined;
    await run([{ run: (request) => { signal = request.signal; } }, ...steps], over);
    return signal?.aborted ? signal.reason : "not told";
  };
  assert.equal(await why([started(), { silent: "Bash" }, { hang: true }], { timeoutMs: 60_000 }), "TOOL_NOT_ALLOWED");
  assert.equal(await why([started(), { hang: true }], { timeoutMs: 50 }), "TIMEOUT");
  assert.equal(await why([started(), completed()]), "the run is over");
});

const usage = (inputTokens: number, outputTokens: number, costUsdEstimate: number | null = null): ProviderEvent =>
  ({ type: "usage", inputTokens, outputTokens, costUsdEstimate });
const limited = (limits: NonNullable<ReturnType<typeof connection>["limits"]>) => {
  const c = connection({ limits });
  return { connection: c, facts: facts(c) };
};

test("what the provider says it used is added up", async () => {
  const r = await run([started(), usage(10, 2, 0.01), write, usage(30, 5, 0.02), completed()]);
  assert.equal(r.report.code, "COMPLETED", r.report.reason);
  assert.deepEqual(r.report.usage, { reports: 2, inputTokens: 40, outputTokens: 7, costUsdEstimate: 0.03 });
  assert.deepEqual((await run([started(), completed()])).report.usage, { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null });
  assert.equal((await run([started(), usage(1, 1), usage(1, 1, 0.5), completed()])).report.usage.costUsdEstimate, null, "a figure that is only partly known is not a total");
});

test("usage that is not a count is a broken stream", async () => {
  for (const bad of [usage(-1, 0), usage(0, 1.5), usage(Number.NaN, 0), usage(0, 0, -1), usage(0, 0, Number.POSITIVE_INFINITY)]) {
    assert.equal((await run([started(), bad, completed()])).report.code, "PROTOCOL", JSON.stringify(bad));
  }
});

test("passing a limit the owner approved stops the run and needs a decision", async () => {
  for (const [limits, event] of [
    [{ maxInputTokens: 100 }, usage(101, 0)], [{ maxOutputTokens: 100 }, usage(0, 101)], [{ maxCostUsdEstimate: 0.5 }, usage(1, 1, 0.51)],
  ] as const) {
    const r = await run([started(), event, write, completed()], limited(limits));
    assert.equal(r.report.code, "BUDGET_EXCEEDED", JSON.stringify(limits));
    assert.equal(r.report.status, "blocked");
    assert.equal(r.adapter.cancels, 1);
    assert.ok(!r.files.includes("src/b.ts"));
  }
  assert.equal((await run([started(), usage(100, 100, 0.5), completed()], limited({ maxInputTokens: 100, maxOutputTokens: 100, maxCostUsdEstimate: 0.5 }))).report.code, "COMPLETED");
});

test("a limit that cannot be checked is not treated as kept", async () => {
  const silent = await run([started(), completed()], limited({ maxOutputTokens: 100 }));
  assert.equal(silent.report.code, "USAGE_UNREPORTED");
  assert.equal(silent.report.status, "blocked");
  assert.equal(silent.report.output, undefined);
  const noCost = await run([started(), usage(1, 1), completed()], limited({ maxCostUsdEstimate: 1 }));
  assert.equal(noCost.report.code, "USAGE_UNREPORTED");
});

test("an approval that runs out while a run is in flight ends the run, and what the run was given with it", async () => {
  const f = facts(connection());
  const soon = { ...f, approval: { ...f.approval!, expiresAt: new Date(Date.parse(NOW) + 300).toISOString() } };
  const seen: { authorisedMs?: number; aborted: boolean } = { aborted: false };
  const thinking: Step = {
    run: (request) => new Promise<void>((resolve) => {
      seen.authorisedMs = request.authorisedMs;
      const longer = setTimeout(resolve, 3_000);
      request.signal.addEventListener("abort", () => { seen.aborted = true; clearTimeout(longer); resolve(); }, { once: true });
    }),
  };
  const r = await run([started(), thinking, write, completed()], { facts: soon });
  assert.deepEqual([r.report.status, r.report.code], ["blocked", "APPROVAL_EXPIRED"], r.report.reason);
  assert.deepEqual(seen, { authorisedMs: 300, aborted: true });
  assert.ok(!r.files.includes("src/b.ts"), "nothing is performed after the approval ran out");
});

test("a cost limit passed by what was reported stops the run, also when another report has no cost", async () => {
  const c = connection({ limits: { maxCostUsdEstimate: 1 } });
  const usage = (costUsdEstimate: number | null): Step => ({ type: "usage", inputTokens: 1, outputTokens: 1, costUsdEstimate });
  for (const reports of [[usage(null), usage(500)], [usage(0.6), usage(null), usage(0.6)]]) {
    const r = await run([started(), ...reports, write, completed()], { connection: c, facts: facts(c) });
    assert.equal(r.report.code, "BUDGET_EXCEEDED", r.report.reason);
    assert.equal(r.adapter.replies.length, 0, "the run does not go on");
    assert.equal(r.report.usage.costUsdEstimate, null, "what the run cost in all stays unknown");
  }
});

// Review B recheck (R-B5): what waited its turn and may never be done is judged when the run is closed. A violation found
// only then counts like every other, and judging takes nothing from how fast a halt takes effect.
/** A session whose `run_tests` does not end until the test says so. */
const slow = () => {
  let release: () => void = () => {};
  const session = {
    root: "C:/synthetic", permissions: { workspace: "write", terminal: "verify", browser: false },
    run: () => new Promise((resolve) => { release = () => resolve({ outcome: "succeeded", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1 }); }),
  } as unknown as ExecutionSession;
  return { session, release: () => release() };
};
const tests = connection({ tools: ["run_tests"], programs: "synthetic-fixtures" });
/** The provider asks for a slow tool and, behind it, `behind` times for one it was not offered. */
const askBehind = (adapter: () => Scripted, behind: number) => (): void => {
  void adapter().port!.call("run_tests", {});
  for (let i = 0; i < behind; i += 1) void adapter().port!.call("delete_file", { path: "src/a.ts" });
};

test("a forbidden request still waiting when the provider hands over its result fails the run", async () => {
  const t = slow();
  const s = sink();
  const stops: string[] = [];
  const adapter: Scripted = scripted([
    started({ tools: ["run_tests"] }), { type: "tool-use", callId: "1", tool: "run_tests", input: {} }, { type: "tool-use", callId: "2", tool: "delete_file", input: { path: "src/a.ts" } },
    { run: askBehind(() => adapter, 1) }, completed(),
  ]);
  const report = await superviseRun({ runId: "RUN-1", connection: tests, facts: facts(tests), adapter, session: t.session, record: s.record, prompt: "x", timeoutMs: 5_000, onStop: (code) => stops.push(code) });
  t.release();
  assert.deepEqual([report.status, report.code, report.output, report.answered], ["failed", "TOOL_NOT_ALLOWED", undefined, true]);
  assert.deepEqual(stops, ["TOOL_NOT_ALLOWED"]);
  assert.deepEqual(s.records.filter((r) => r.tool === "delete_file").map((r) => r.code), ["TOOL_NOT_ALLOWED"]);
  assert.equal(s.records.at(-1)!.code, "TOOL_NOT_ALLOWED", "the run's own outcome says it too");
});

test("a halt revokes the token and stops the program before anything that waited is judged", async () => {
  const t = slow();
  const halt = new AbortController();
  /** What had happened when each refusal was written. */
  const written: Array<[boolean, number]> = [];
  let revoked: AbortSignal | undefined;
  let stopped = 0;
  const inner: Scripted = scripted([started({ tools: ["run_tests"] }), { run: askBehind(() => inner, 40) }, { hang: true }]);
  const adapter: Scripted = {
    ...inner,
    start: (request, port) => {
      revoked = request.signal;
      const run = inner.start(request, port);
      return { ...run, cancel: async () => { await new Promise((done) => setTimeout(done, 20)); run.cancel(); stopped += 1; } };
    },
  };
  const record = (entry: ToolRecord): void => { if (entry.outcome === "refused") written.push([revoked!.aborted, stopped]); };
  const running = superviseRun({ runId: "RUN-1", connection: tests, facts: facts(tests), adapter, session: t.session, record, prompt: "x", timeoutMs: 5_000, signal: halt.signal });
  await new Promise((done) => setTimeout(done, 50)); // the program has asked, and everything waits behind its first request
  halt.abort("halted");
  assert.deepEqual([revoked!.aborted, written.length], [true, 0], "the halt has returned, the token is gone, and nothing was written for it yet");
  const report = await running;
  t.release();
  assert.equal(report.code, "CANCELLED");
  assert.equal(written.length, 40, "each one is judged all the same");
  assert.ok(written.every(([gone, programs]) => gone && programs === 1), JSON.stringify(written[0]));
});
