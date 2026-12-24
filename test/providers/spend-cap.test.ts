// NEXUS-08: the limit on the total cost of a connection. What a report leaves out is unknown, not nothing: a run whose
// cost is not known can never let more be spent. SYNTHETIC: a scripted adapter; the figures are not money.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import type { AgentRequest } from "../../src/agents.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, started, type Scripted, type Step } from "./kit.ts";

const usage = (cost: number | null): Step => ({ type: "usage", inputTokens: 10, outputTokens: 10, costUsdEstimate: cost });
const hello = started({ tools: ["list_files", "read_file"] });

async function harness(limit: number | undefined, run: (scripted: Scripted, store: ProviderStore, start: (steps: Step[] | "throws", signal?: AbortSignal) => Promise<[string, boolean, string]>) => Promise<void>) {
  const t = tempDir("cap-");
  const store = new ProviderStore(join(t.dir, "providers.db"));
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  try {
    const root = host.createWorkspace("P1", { "README.md": "x\n" });
    const c = connection({ tools: ["list_files", "read_file"], ...(limit === undefined ? {} : { limits: { maxTotalCostUsdEstimate: limit } }) });
    let steps: Step[] | "throws" = [];
    let made = scripted([]);
    const agent = providerAgent({
      agentId: "arch", role: "architect", connection: () => c, connections: { facts: () => facts(c) }, store, host,
      adapter: () => {
        made = scripted(steps === "throws" ? [] : steps);
        return steps === "throws" ? { ...made, start: () => { throw new Error("synthetic: it cannot be started"); } } : made;
      },
    });
    let n = 0;
    /** One run; answers with its status, whether it was left untried, and the reason. */
    const start = async (next: Step[] | "throws", signal?: AbortSignal): Promise<[string, boolean, string]> => {
      steps = next;
      made = scripted([]);
      const runId = `RUN-${++n}`;
      const request = {
        runId, sessionId: `S-${runId}`, projectId: "P1", assignmentId: "A-1", maxTurns: 10, role: "architect", step: "ARCHITECTURE_ASSESSMENT",
        context: { requirements: [], workspaceRoot: root, allowedPaths: null, ...(signal ? { signal } : {}) },
        input: { schema: "nexus.architecture-request/1", assignmentId: "A-1", projectId: "P1", workspaceRoot: root, snapshot: {} },
      } as unknown as AgentRequest;
      const answer = await agent.run(request);
      return [answer.status, answer.unattempted ?? false, answer.reason ?? ""];
    };
    await run(made, store, start);
  } finally { await runAll(() => host.close(), () => store.close(), t.cleanup); }
}
const refused = (result: [string, boolean, string], why: RegExp): void => {
  assert.deepEqual([result[0], result[1]], ["blocked", true], result[2]);
  assert.match(result[2], why);
};
const UNKNOWN = /BUDGET_EXCEEDED: what 1 earlier run\(s\) of this connection cost was never reported in full/;

test("a cost that was reported counts, whatever a later report of the same run leaves out", async () => {
  await harness(1, async (_first, store, start) => {
    // Stopped as it passes the limit (NEXUS-09); what it had reported still counts.
    assert.equal((await start([hello, usage(100), usage(null), completed()]))[0], "blocked");
    assert.equal(store.connectionUsage("CONN-1").reportedCostUsd, 100);
    refused(await start([hello, completed()]), /BUDGET_EXCEEDED: the runs of this connection have reported the total cost its limit allows/);
    assert.equal(store.run("RUN-2")!.code, "BUDGET_EXCEEDED");
  });
});

for (const [name, steps] of [
  ["a report without a cost", [hello, usage(0.1), usage(null), completed()]],
  ["no usage report at all", [hello, completed()]],
  ["a run that failed before it reported anything", [hello, { type: "failed", blocked: false, reason: "synthetic" }]],
] as const) {
  test(`with a total limit, a run whose cost is not known stops further runs: ${name}`, async () => {
    await harness(1, async (_first, store, start) => {
      await start([...steps]);
      for (let again = 0; again < 2; again++) refused(await start([hello, usage(0), completed()]), UNKNOWN);
      assert.equal(store.connectionUsage("CONN-1").unknownCost, 1, "the refused runs cost nothing and are not added");
    });
  });
}

test("without a total limit an unknown cost stops nothing, and runs that started nothing are never unknown", async () => {
  await harness(undefined, async (_first, _store, start) => {
    await start([hello, completed()]);
    assert.equal((await start([hello, completed()]))[0], "completed");
  });
  await harness(1, async (_first, store, start) => {
    refused(await start("throws"), /START_REFUSED/);
    assert.equal((await start([hello, usage(0.5), completed()]))[0], "completed");
    assert.equal((await start([hello, usage(0.25), completed()]))[0], "completed");
    assert.equal(store.connectionUsage("CONN-1").unknownCost, undefined);
    assert.equal(store.connectionUsage("CONN-1").reportedCostUsd, 0.75);
  });
});

// Review B recheck (R-B2): a cost that was reported for part of a run is not what the run cost. A run that was asked to
// work and did not end with a result has an unknown cost, however much of it was reported before it was stopped.
test("with a total limit, a run halted after it reported a cost stops further runs", async () => {
  await harness(1, async (_first, store, start) => {
    const halt = new AbortController();
    await start([hello, usage(0.001), { run: () => halt.abort("halted") }, completed()], halt.signal);
    assert.equal(store.run("RUN-1")!.code, "CANCELLED");
    refused(await start([hello, usage(0), completed()]), UNKNOWN);
    assert.equal(store.connectionUsage("CONN-1").reportedCostUsd, 0.001, "what was reported still counts");
    assert.equal(store.run("RUN-1")!.usage!.costUsdEstimate, null, "and is not shown as what the run cost");
  });
});

for (const [name, steps] of [
  ["its provider failed", [hello, usage(0.001), { type: "failed", blocked: false, reason: "synthetic" }]],
  ["its output ended without a result", [hello, usage(0.001)]],
  ["it was stopped for what it did", [hello, usage(0.001), { type: "foreign-tool", name: "Bash" }, completed()]],
] as const) {
  test(`with a total limit, a run without a result has an unknown cost: ${name}`, async () => {
    await harness(1, async (_first, store, start) => {
      await start([...steps]);
      refused(await start([hello, usage(0), completed()]), UNKNOWN);
      assert.equal(store.connectionUsage("CONN-1").unknownCost, 1);
    });
  });
}

test("a run that handed over its result and was then refused has the cost it reported", async () => {
  await harness(1, async (_first, store, start) => {
    await start([hello, { silent: "list_files", input: {} }, usage(0.001), completed()]);
    assert.equal(store.run("RUN-1")!.code, "UNEXPLAINED_CALL");
    assert.equal((await start([hello, usage(0), completed()]))[0], "completed");
    assert.equal(store.connectionUsage("CONN-1").unknownCost, undefined);
  });
});

// A crash: what recovery finds is what had been reported when the process ended, not what the run cost.
test("a run recovered after a crash has an unknown cost, also when it had reported some", () => {
  const t = tempDir("cap-crash-");
  const store = new ProviderStore(join(t.dir, "providers.db"));
  try {
    store.beginRun({ runId: "RUN-1", projectId: "P1", assignmentId: "A-1", sessionId: "S", role: "architect", step: "ARCHITECTURE_ASSESSMENT", connectionId: "CONN-1", configuration: "c" });
    store.record({ runId: "RUN-1", seq: 0, tool: "run", subject: "CONN-1", inputSha256: "", outcome: "requested", code: "", at: "2026-12-20T00:00:00.000Z" });
    store.noteUsage("RUN-1", { inputTokens: 1, outputTokens: 1, costUsdEstimate: 0.001 });
    store.recover();
    assert.deepEqual([store.connectionUsage("CONN-1").unknownCost, store.connectionUsage("CONN-1").reportedCostUsd], [1, 0.001]);
  } finally { store.close(); t.cleanup(); }
});

// NEXUS-09 (R-B2 remainder): the limit is held while runs are in flight, not only looked at when one starts.
test("runs side by side cannot each use the same remaining budget", async () => {
  await harness(1, async (_first, store, start) => {
    let second: [string, boolean, string] | undefined;
    const first = await start([hello, { run: async () => { second = await start([hello, usage(0.1), completed()]); } }, usage(0.2), completed()]);
    assert.equal(first[0], "completed", first[2]);
    refused(second!, /BUDGET_EXCEEDED: what is left of this connection's total cost limit \(USD 1\) is held by a run that has not ended/);
    assert.equal((await start([hello, usage(0.1), completed()]))[0], "completed", "what the run did not use is free again");
  });
});

test("a run that passes what is left of the total limit is stopped while it runs", async () => {
  await harness(1, async (_first, store, start) => {
    assert.equal((await start([hello, usage(0.8), completed()]))[0], "completed");
    const over = await start([hello, usage(0.3), completed()]);
    assert.equal(over[0], "blocked");
    assert.match(over[2], /BUDGET_EXCEEDED: the provider reports a higher cost than was left of the connection's total limit/);
    assert.equal(store.run("RUN-2")!.status, "blocked");
    refused(await start([hello, completed()]), /BUDGET_EXCEEDED/);
  });
});
