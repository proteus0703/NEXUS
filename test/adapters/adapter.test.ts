// Offline: ClaudeCodeAdapter over a SCRIPTED FAKE process, replaying SYNTHETIC fixtures. No process, no model, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeCodeAdapter, type ClaudeCodeAdapterOptions } from "../../src/adapters/claude-code/adapter.ts";
import type { AdapterPolicy, LedgerEntry, Scheduler } from "../../src/adapters/claude-code/contract.ts";
import { trialImplementerPolicy, trialReviewerPolicy } from "../../src/adapters/claude-code/policy.ts";
import { validate } from "../../src/schemas.ts";
import type { AgentRequest, AgentResponse } from "../../src/agents.ts";
import { FakeLauncher, exited, fixtureLines, fromFixture, type Script } from "../../testkit/adapters/fake-process.ts";
import { architectRequest, CLI_SESSION, DISPOSABLE_ROOT, implementationRequest, reviewRequest, syntheticReport, syntheticReview } from "../../testkit/adapters/requests.ts";
import { hostile } from "../../testkit/helpers.ts";

class ManualClock implements Scheduler {
  pending: Array<{ ms: number; fn: () => void; live: boolean }> = [];
  after(ms: number, fn: () => void): () => void { const t = { ms, fn, live: true }; this.pending.push(t); return () => { t.live = false; }; }
  /** Fires the live timer scheduled for `ms`. */
  fire(ms: number): void { const t = this.pending.find((p) => p.live && p.ms === ms); assert.ok(t, `no live timer for ${ms} ms`); t.live = false; t.fn(); }
  get live(): number[] { return this.pending.filter((p) => p.live).map((p) => p.ms); }
}
const tick = () => new Promise<void>((r) => setImmediate(r));

interface Rig { adapter: ClaudeCodeAdapter; launcher: FakeLauncher; clock: ManualClock; ledger: LedgerEntry[]; order: string[]; policy: AdapterPolicy }
function rig(scripts: Script[] | ((i: number) => Script), over: Partial<ClaudeCodeAdapterOptions> & { policy?: AdapterPolicy; role?: "implementer" | "reviewer" } = {}): Rig {
  const order: string[] = [];
  const ledger: LedgerEntry[] = [];
  const launcher = new FakeLauncher(typeof scripts === "function" ? (_p, i) => scripts(i) : scripts);
  const realLaunch = launcher.launch.bind(launcher);
  launcher.launch = (plan, env) => { order.push("launch"); return realLaunch(plan, env); };
  const clock = new ManualClock();
  const role = over.role ?? "implementer";
  const policy = over.policy ?? (role === "implementer" ? trialImplementerPolicy(DISPOSABLE_ROOT) : trialReviewerPolicy(DISPOSABLE_ROOT));
  const adapter = new ClaudeCodeAdapter({
    agentId: "claude-code-synthetic", role, policy, launcher, scheduler: clock,
    ledger: { recordLaunch: (e) => { order.push("ledger"); ledger.push(e); } },
    envSource: () => ({ PATH: "p", ANTHROPIC_API_KEY: "SYNTHETIC-NOT-A-KEY" }),
    newSessionId: () => CLI_SESSION,
    ...over,
  });
  return { adapter, launcher, clock, ledger, order, policy };
}
const impl = (r: Rig, req: AgentRequest = implementationRequest()): Promise<AgentResponse> => r.adapter.run(req);
const rec = (r: Rig) => r.adapter.records.at(-1);

test("completion: the structured output is handed over unmodified and validates against the NEXUS schema", async () => {
  const r = rig([fromFixture("synthetic-implementer-completed.jsonl")]);
  const res = await impl(r);
  assert.equal(res.status, "completed");
  assert.equal(res.turns, 3);
  assert.deepEqual(res.output, syntheticReport());
  assert.equal(validate("implementationReport", res.output).ok, true);
  assert.equal(rec(r)?.outcome, "COMPLETED");
  assert.equal(rec(r)?.cliSessionId, CLI_SESSION);
  assert.deepEqual(rec(r)?.exit, exited(0));
});

test("the session is recorded durably BEFORE the process is launched, and the launch uses only the filtered environment", async () => {
  const r = rig([fromFixture("synthetic-implementer-completed.jsonl")]);
  await impl(r);
  assert.deepEqual(r.order, ["ledger", "launch"]);
  assert.deepEqual(r.ledger.map((e) => [e.nexusSessionId, e.runId, e.cliSessionId, e.role, e.step]), [["SESS-synthetic01", "RUN-1", CLI_SESSION, "implementer", "IMPLEMENTATION"]]);
  const launch = r.launcher.launches[0]!;
  assert.deepEqual(launch.env, { PATH: "p" });
  assert.equal(launch.plan.args[launch.plan.args.indexOf("--session-id") + 1], CLI_SESSION);
});

test("a reviewer completes with review findings", async () => {
  const r = rig([fromFixture("synthetic-reviewer-completed.jsonl")], { role: "reviewer" });
  const res = await r.adapter.run(reviewRequest());
  assert.equal(res.status, "completed");
  assert.deepEqual(res.output, syntheticReview());
  assert.equal(validate("reviewFindings", res.output).ok, true);
});

test("blocked and failed outcomes come through the envelope with their reason", async () => {
  const blocked = await impl(rig([fromFixture("synthetic-implementer-blocked.jsonl")]));
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.reason ?? "", /ambiguous/);
  assert.equal(blocked.output, undefined);
  const failed = await impl(rig([fromFixture("synthetic-implementer-failed.jsonl")]));
  assert.equal(failed.status, "failed");
  assert.match(failed.reason ?? "", /Cannot write/);
});

test("a success result WITHOUT structured_output is never reported as completed", async () => {
  const r = rig([fromFixture("synthetic-no-structured-output.jsonl")]);
  const res = await impl(r);
  assert.equal(res.status, "blocked");
  assert.equal(rec(r)?.outcome, "NO_STRUCTURED_OUTPUT");
  const retries = await impl(rig([fromFixture("synthetic-structured-retries-exhausted.jsonl", exited(1))]));
  assert.equal(retries.status, "blocked");
});

test("a wrong-schema document is passed through RAW so the engine's strict validation rejects it", async () => {
  const res = await impl(rig([fromFixture("synthetic-wrong-schema.jsonl")]));
  assert.equal(res.status, "completed");
  const v = validate("implementationReport", res.output);
  assert.equal(v.ok, false);
  assert.deepEqual((res.output as { summary: unknown }).summary, 42, "the adapter did not repair the value");
});

test("approval-like keys are passed through RAW and the engine's schema flags SELF_APPROVAL_ATTEMPT", async () => {
  const res = await impl(rig([fromFixture("synthetic-self-approval.jsonl")]));
  assert.equal(res.status, "completed");
  const v = validate("implementationReport", res.output);
  assert.ok(!v.ok && v.errors.some((e) => e.code === "SELF_APPROVAL_ATTEMPT"));
  assert.ok(Object.hasOwn(res.output as object, "approved"), "the key was not stripped");
});

test("malformed stream lines fail the run, terminate the process, and never yield a completion", async () => {
  const garbage = rig([fromFixture("synthetic-malformed-line.jsonl")]);
  const res = await impl(garbage);
  assert.equal(res.status, "failed");
  assert.equal(rec(garbage)?.outcome, "MALFORMED_STREAM");
  assert.equal(garbage.launcher.launches[0]!.process.terminateCalls, 1);
  const trunc = rig([fromFixture("synthetic-truncated.jsonl", exited(0))]);
  assert.equal((await impl(trunc)).status, "failed");
  assert.equal(rec(trunc)?.outcome, "MALFORMED_STREAM");
  const noSession = rig([fromFixture("synthetic-missing-session.jsonl")]);
  assert.equal((await impl(noSession)).status, "failed");
  assert.equal(rec(noSession)?.outcome, "MALFORMED_STREAM");
});

test("oversize structured output fails the run", async () => {
  const policy = trialImplementerPolicy(DISPOSABLE_ROOT);
  policy.limits.maxOutputBytes = 100;
  const r = rig([fromFixture("synthetic-implementer-completed.jsonl")], { policy });
  assert.equal((await impl(r)).status, "failed");
  assert.equal(rec(r)?.outcome, "OUTPUT_TOO_LARGE");
});

test("session identity: a stream whose id differs from the assigned id is a failure, in init or in result", async () => {
  for (const f of ["synthetic-session-mismatch.jsonl", "synthetic-result-session-mismatch.jsonl"]) {
    const r = rig([fromFixture(f)]);
    const res = await impl(r);
    assert.equal(res.status, "failed", f);
    assert.equal(rec(r)?.outcome, "SESSION_MISMATCH", f);
    assert.equal(r.launcher.launches[0]!.process.terminateCalls, 1);
  }
});

test("a result before any init event is refused", async () => {
  const lines = fixtureLines("synthetic-implementer-completed.jsonl").filter((l) => !l.includes('"subtype":"init"'));
  const r = rig([{ lines, exit: exited(0) }]);
  assert.equal((await impl(r)).status, "failed");
});

test("two concurrent runs for one NEXUS session are refused; a later run is allowed once the first is over", async () => {
  const r = rig((i) => (i === 0 ? { lines: fixtureLines("synthetic-implementer-completed.jsonl").slice(0, 2), exit: "never", hang: true } : fromFixture("synthetic-implementer-completed.jsonl")));
  const first = impl(r);
  await tick();
  const second = await impl(r, implementationRequest({ runId: "RUN-2" }));
  assert.equal(second.status, "failed");
  assert.equal(rec(r)?.outcome, "SESSION_BUSY");
  assert.equal(r.launcher.launches.length, 1, "no second process was launched");
  r.clock.fire(r.policy.timeoutMs);
  assert.equal((await first).status, "failed");
  const third = await impl(r, implementationRequest({ runId: "RUN-3" }));
  assert.equal(third.status, "completed");
  assert.equal(r.launcher.launches.length, 2);
});

test("a different NEXUS session may run alongside (its own CLI session id)", async () => {
  let n = 0;
  const ids = [CLI_SESSION, "22222222-2222-4333-8444-555555555555"];
  const r = rig((i) => (i === 0 ? { lines: fixtureLines("synthetic-implementer-completed.jsonl").slice(0, 1), exit: "never", hang: true } : { lines: fixtureLines("synthetic-implementer-completed.jsonl").map((l) => l.replaceAll(CLI_SESSION, ids[1]!)), exit: exited(0) }), { newSessionId: () => ids[n++]! });
  const first = impl(r);
  await tick();
  const other = await impl(r, implementationRequest({ sessionId: "SESS-other", runId: "RUN-9" }));
  assert.equal(other.status, "completed");
  r.clock.fire(r.policy.timeoutMs);
  await first;
});

test("timeout: the adapter's own timer terminates the process and reports failure, even if a result had already streamed", async () => {
  const r = rig([{ lines: fixtureLines("synthetic-implementer-completed.jsonl"), exit: "never", hang: true }]);
  const run = impl(r);
  await tick();
  assert.deepEqual(r.clock.live, [r.policy.timeoutMs], "one timeout timer is armed");
  r.clock.fire(r.policy.timeoutMs);
  const res = await run;
  assert.equal(res.status, "failed");
  assert.equal(res.output, undefined, "no output after a timeout");
  assert.match(res.reason ?? "", /TIMEOUT/);
  assert.equal(rec(r)?.outcome, "TIMEOUT");
  assert.equal(rec(r)?.exitConfirmed, true);
  assert.equal(r.launcher.launches[0]!.process.terminateCalls, 1);
  assert.deepEqual(r.clock.live, [], "no timer is left armed");
});

test("timeout of a process that ignores termination: the run still ends (failed, exit unconfirmed) after the grace period", async () => {
  const r = rig([{ lines: [], exit: "never", hang: true, ignoreTerminate: true }], { terminateGraceMs: 777 });
  const run = impl(r);
  await tick();
  r.clock.fire(r.policy.timeoutMs);
  await tick();
  r.clock.fire(777);
  const res = await run;
  assert.equal(res.status, "failed");
  assert.equal(rec(r)?.exitConfirmed, false);
});

test("the timer is cancelled when the run ends normally", async () => {
  const r = rig([fromFixture("synthetic-implementer-completed.jsonl")]);
  await impl(r);
  assert.deepEqual(r.clock.live, []);
});

test("unexpected termination maps to explicit failures: SIGTERM 143, non-zero exit, exit mid-stream, no result", async () => {
  const cut = fixtureLines("synthetic-implementer-completed.jsonl").slice(0, 3);
  const cases: Array<[string, Script, string]> = [
    ["SIGTERM", { lines: cut, exit: exited(143, "SIGTERM") }, "TERMINATED"],
    ["exit 143 without signal", { lines: cut, exit: exited(143) }, "TERMINATED"],
    ["non-zero exit mid-stream", { lines: cut, exit: exited(1) }, "PROCESS_EXIT"],
    ["killed by signal", { lines: cut, exit: exited(null, "SIGKILL") }, "PROCESS_EXIT"],
    ["clean exit without a result", { lines: cut, exit: exited(0) }, "NO_RESULT"],
    ["no output at all", { lines: [], exit: exited(0) }, "NO_RESULT"],
  ];
  for (const [name, script, outcome] of cases) {
    const r = rig([script]);
    const res = await impl(r);
    assert.equal(res.status, "failed", name);
    assert.equal(rec(r)?.outcome, outcome, name);
    assert.equal(res.output, undefined, name);
  }
});

test("a success result with a non-zero exit is a conflict, not a completion", async () => {
  const r = rig([fromFixture("synthetic-implementer-completed.jsonl", exited(1))]);
  assert.equal((await impl(r)).status, "failed");
  assert.equal(rec(r)?.outcome, "EXIT_RESULT_CONFLICT");
});

test("documented error results map to explicit outcomes with the CLI's own counts", async () => {
  const turns = await impl(rig([fromFixture("synthetic-error-max-turns.jsonl", exited(1))]));
  assert.deepEqual([turns.status, turns.turns], ["failed", 12]);
  assert.match(turns.reason ?? "", /error_max_turns/);
  const budget = rig([fromFixture("synthetic-error-max-budget.jsonl", exited(1))]);
  assert.equal((await impl(budget)).status, "failed");
  assert.equal(rec(budget)?.costUsdEstimate, 1.02);
  const during = await impl(rig([fromFixture("synthetic-error-during-execution.jsonl", exited(1))]));
  assert.equal(during.status, "failed");
  const api = rig([fromFixture("synthetic-api-error.jsonl", exited(1))]);
  assert.equal((await impl(api)).status, "failed");
  assert.equal(rec(api)?.outcome, "API_ERROR_RESULT");
  const limit = await impl(rig([fromFixture("synthetic-blocking-limit.jsonl", exited(1))]));
  assert.equal(limit.status, "blocked", "a usage limit needs an owner decision, not a silent retry");
});

test("a second result message, or a flood of turns, fails the run", async () => {
  const two = rig([fromFixture("synthetic-two-results.jsonl")]);
  assert.equal((await impl(two)).status, "failed");
  assert.equal(rec(two)?.outcome, "MULTIPLE_RESULTS");
  const flood = rig([fromFixture("synthetic-turn-flood.jsonl", exited(0), { hang: true })]);
  const res = await impl(flood);
  assert.equal(res.status, "failed");
  assert.equal(rec(flood)?.outcome, "TURN_LIMIT");
  assert.equal(flood.launcher.launches[0]!.process.terminateCalls, 1);
});

test("harmless trailing events after the result are tolerated", async () => {
  const res = await impl(rig([fromFixture("synthetic-trailing-events.jsonl")]));
  assert.equal(res.status, "completed");
});

test("a failing ledger prevents the launch; a failing launch, a policy error and a read error are failures, never exceptions", async () => {
  const noLedger = rig([fromFixture("synthetic-implementer-completed.jsonl")], { ledger: { recordLaunch: () => { throw new Error("disk full"); } } });
  assert.equal((await impl(noLedger)).status, "failed");
  assert.equal(rec(noLedger)?.outcome, "LEDGER_FAILED");
  assert.equal(noLedger.launcher.launches.length, 0, "no process without a durable record");

  const asyncLedger = rig([fromFixture("synthetic-implementer-completed.jsonl")], { ledger: { recordLaunch: () => Promise.reject(new Error("nope")) } });
  assert.equal((await impl(asyncLedger)).status, "failed");
  assert.equal(asyncLedger.launcher.launches.length, 0);

  const noLaunch = rig([fromFixture("synthetic-implementer-completed.jsonl")]);
  noLaunch.launcher.throwOnLaunch = "spawn ENOENT";
  assert.equal((await impl(noLaunch)).status, "failed");
  assert.equal(rec(noLaunch)?.outcome, "LAUNCH_FAILED");
  assert.deepEqual(noLaunch.clock.live, []);

  const unsafe = rig([fromFixture("synthetic-implementer-completed.jsonl")], { policy: hostile<AdapterPolicy>({ ...trialImplementerPolicy(DISPOSABLE_ROOT), permissionMode: "bypassPermissions" }) });
  assert.equal((await impl(unsafe)).status, "failed");
  assert.equal(rec(unsafe)?.outcome, "POLICY_INVALID");
  assert.equal(unsafe.launcher.launches.length, 0);

  const readFail = rig([{ lines: ["{\"type\":\"user\"}"], exit: "never", readError: "EPIPE" }]);
  assert.equal((await impl(readFail)).status, "failed");
  assert.equal(rec(readFail)?.outcome, "PROCESS_EXIT");
});

test("a request outside the role, an architect step, a workspace outside the disposable root: failed, nothing launched", async () => {
  const r = rig([fromFixture("synthetic-implementer-completed.jsonl")]);
  for (const [req, outcome] of [[reviewRequest(), "UNSUPPORTED_STEP"], [architectRequest(), "UNSUPPORTED_STEP"], [implementationRequest({ workspaceRoot: process.platform === "win32" ? "D:\\elsewhere" : "/elsewhere" }), "PLAN_REFUSED"]] as const) {
    const res = await impl(r, req);
    assert.equal(res.status, "failed", outcome);
    assert.equal(rec(r)?.outcome, outcome);
  }
  assert.equal(r.launcher.launches.length, 0);
  const hostileRes = await r.adapter.run(hostile<AgentRequest>(null));
  assert.equal(hostileRes.status, "failed");
});

test("EXPLICIT RECOVERY: the adapter never relaunches, retries or resumes after any failure", async () => {
  const scripts = ["synthetic-malformed-line.jsonl", "synthetic-error-max-turns.jsonl", "synthetic-no-structured-output.jsonl"].map((f) => fromFixture(f, exited(1)));
  for (const script of scripts) {
    const r = rig([script]);
    await impl(r);
    assert.equal(r.launcher.launches.length, 1, "exactly one launch per run");
    assert.ok(!r.launcher.launches[0]!.plan.args.some((a) => ["--resume", "--continue", "-c", "-r", "--fork-session"].includes(a)));
  }
  const r = rig([{ lines: [], exit: exited(143, "SIGTERM") }]);
  await impl(r);
  await impl(r, implementationRequest({ runId: "RUN-2" }));
  assert.equal(r.ledger.length, 2, "an explicit second run is a new run with its own ledger entry");
  assert.equal(new Set(r.launcher.launches.map((l) => l.plan.nexus.runId)).size, 2);
});

test("every response has a valid shape: status in the allowed set and an integer turn count >= 0", async () => {
  const all = ["synthetic-implementer-completed", "synthetic-implementer-blocked", "synthetic-implementer-failed", "synthetic-malformed-line", "synthetic-truncated", "synthetic-error-max-turns", "synthetic-two-results", "synthetic-turn-flood", "synthetic-api-error"];
  for (const f of all) {
    const res = await impl(rig([fromFixture(`${f}.jsonl`, exited(1), { hang: false })]));
    assert.ok(["completed", "blocked", "failed"].includes(res.status), f);
    assert.ok(Number.isInteger(res.turns) && res.turns >= 0, f);
  }
});

test("audit records never contain prompt text or credentials", async () => {
  const r = rig([fromFixture("synthetic-implementer-completed.jsonl")]);
  await impl(r);
  const text = JSON.stringify(r.adapter.records);
  assert.ok(!/SYNTHETIC-NOT-A-KEY|pure function|ANTHROPIC/.test(text));
});
