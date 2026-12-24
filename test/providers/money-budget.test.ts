// NEXUS-09C (R-B2): money limits are shared by connection checks and runs, are held while either is in flight, and a
// project has a limit of its own over all its connections. SYNTHETIC: a scripted adapter; the figures are not money.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import type { AgentRequest } from "../../src/agents.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { ProviderConnections } from "../../src/runner/connections.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, started, type Step } from "./kit.ts";

const usage = (cost: number | null): Step => ({ type: "usage", inputTokens: 1, outputTokens: 1, costUsdEstimate: cost });
const tools: Connection["tools"] = ["list_files", "read_file"];
const hello = started({ tools, billing: "api-key" });
const made = (limits: Connection["limits"], id = "CONN-1"): Connection =>
  connection({ id, tools, billingAllowed: ["api-key"], ...(limits ? { limits } : {}) });

interface Harness {
  store: ProviderStore;
  check(c: Connection, steps: Step[], reportsCost?: boolean): ReturnType<ProviderConnections["check"]>;
  /** One run of P1; answers with its status and reason. */
  run(c: Connection, steps: Step[], budget?: number, reportsCost?: boolean): Promise<[string, string]>;
}

async function harness(body: (h: Harness) => Promise<void>): Promise<void> {
  const t = tempDir("money-");
  const store = new ProviderStore(join(t.dir, "providers.db"));
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  try {
    const root = host.createWorkspace("P1", { "README.md": "x\n" });
    const adapter = (steps: Step[], reportsCost?: boolean) => ({ ...scripted(steps), ...(reportsCost === undefined ? {} : { reportsCost }) });
    let n = 0;
    await body({
      store,
      check: (c, steps, reportsCost) => new ProviderConnections({ store, authenticator: { authenticate: () => null } as never, adapter: () => adapter(steps, reportsCost) }).check(c),
      run: async (c, steps, budget, reportsCost) => {
        const agent = providerAgent({
          agentId: "arch", role: "architect", connection: () => c, connections: { facts: () => facts(c, { billing: { result: "passed", basis: "synthetic", detail: "synthetic account", source: "api-key" } }) }, store, host,
          adapter: () => adapter(steps, reportsCost), ...(budget === undefined ? {} : { projectBudget: () => budget }),
        });
        const runId = `RUN-${++n}`;
        const answer = await agent.run({
          runId, sessionId: `S-${runId}`, projectId: "P1", assignmentId: "A-1", maxTurns: 10, role: "architect", step: "ARCHITECTURE_ASSESSMENT",
          context: { requirements: [], workspaceRoot: root, allowedPaths: null },
          input: { schema: "nexus.architecture-request/1", assignmentId: "A-1", projectId: "P1", workspaceRoot: root, snapshot: {} },
        } as unknown as AgentRequest);
        return [answer.status, answer.reason ?? ""];
      },
    });
  } finally { await runAll(() => host.close(), () => store.close(), t.cleanup); }
}

// The independent reviewer's case: USD 1.00 in all, USD 0.50 a time, two reports of USD 0.60.
test("a check is stopped at the first report past what it may cost, and what was reported is recorded at once", async () => {
  await harness(async ({ store, check }) => {
    const c = made({ maxTotalCostUsdEstimate: 1, maxCostUsdEstimate: 0.5 });
    const seen: Array<[number, number]> = [];
    const look: Step = { run: () => { seen.push([store.heldCost(c.id), store.connectionUsage(c.id).reportedCostUsd]); } };
    const found = await check(c, [hello, look, usage(0.6), look, usage(0.6), look, completed()]);
    assert.equal(found.authentication!.result, "failed");
    assert.match(found.authentication!.detail, /USD 0\.6.*more than the USD 0\.5/);
    assert.deepEqual(seen, [[0.5, 0]], "held before anything is reported; nothing after the overrun runs");
    const after = store.connectionUsage(c.id);
    assert.deepEqual([after.reportedCostUsd, after.unknownCost], [0.6, 1], "cut off: what it cost in all is not known");
    await assert.rejects(check(c, [hello, usage(0), completed()]), /LIMIT_REACHED|cannot be told/);
    assert.equal(store.heldCost(c.id), 0);
  });
});

test("a completed check counts what it reported, as it reports it, and holds nothing afterwards", async () => {
  await harness(async ({ store, check }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    const seen: Array<[number, number]> = [];
    const look: Step = { run: () => { seen.push([store.heldCost(c.id), store.connectionUsage(c.id).reportedCostUsd]); } };
    assert.equal((await check(c, [hello, usage(0.25), look, completed()])).authentication!.result, "passed");
    assert.deepEqual(seen, [[0.75, 0.25]]);
    const after = store.connectionUsage(c.id);
    assert.deepEqual([after.reportedCostUsd, after.unknownCost, store.heldCost(c.id)], [0.25, undefined, 0]);
  });
});

test("a run cannot have the money a check holds, and a check cannot have what is spent", async () => {
  await harness(async ({ store, check, run }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    let during: [string, string] = ["", ""];
    await check(c, [hello, { run: async () => { during = await run(c, [hello, usage(0.1), completed()]); } }, usage(1), completed()]);
    assert.equal(during[0], "blocked", during[1]);
    assert.match(during[1], /held/);
    assert.equal(store.connectionUsage(c.id).reportedCostUsd, 1);
    await assert.rejects(check(c, [hello, completed()]), /LIMIT_REACHED|limit/);
  });
});

test("a check that was never seen to end is recorded as unknown, with what it had reported", async () => {
  await harness(async ({ store }) => {
    store.holdCheck("CHECK-x", "CONN-1", 0.5, true);
    store.noteCheckUsage("CHECK-x", 0.2);
    store.recover();
    const after = store.connectionUsage("CONN-1");
    assert.deepEqual([after.reportedCostUsd, after.unknownCost, store.heldCost("CONN-1")], [0.2, 1, 0]);
    store.recover();
    assert.equal(store.connectionUsage("CONN-1").reportedCostUsd, 0.2, "recorded once");
  });
});

test("a project's money limit is over all its connections, caps what one run may report, and stops further runs", async () => {
  await harness(async ({ store, run }) => {
    const a = made(undefined), b = made(undefined, "CONN-2");
    assert.equal((await run(a, [hello, usage(0.7), completed()], 1))[0], "completed");
    const over = await run(b, [hello, usage(0.4), completed()], 1);
    assert.equal(over[0], "blocked", over[1]);
    assert.equal(store.connectionUsage("CONN-2").reportedCostUsd, 0.4, "what was reported is recorded, past the limit or not");
    const next = await run(a, [hello, usage(0), completed()], 1);
    assert.match(next[1], /money limit of this project/);
  });
});

test("with a project money limit, a cost that was never reported stops further runs", async () => {
  await harness(async ({ run }) => {
    const c = made(undefined);
    await run(c, [hello, completed()], 1);
    assert.match((await run(c, [hello, usage(0), completed()], 1))[1], /money limit of this project.*never reported|never reported.*money limit of this project/);
  });
});

test("a provider that says it cannot report cost is not started where a cost limit has to be held", async () => {
  await harness(async ({ store, run, check }) => {
    for (const c of [made({ maxTotalCostUsdEstimate: 1 }), made({ maxCostUsdEstimate: 1 })]) {
      assert.match((await run(c, [hello, completed()], undefined, false))[1], /cannot report what it costs/);
      await assert.rejects(check(c, [hello, completed()], false), /cannot report what it costs/);
    }
    assert.match((await run(made(undefined), [hello, completed()], 5, false))[1], /cannot report what it costs/);
    assert.equal(store.connectionUsage("CONN-1").reportedCostUsd, 0);
  });
});

// NEXUS-09C.2: found by the independent reviewer. A cost reported as unknown was only counted at the end, while the
// check went on and passed.
for (const [name, limits] of [["a total limit", { maxTotalCostUsdEstimate: 1 }], ["a per-operation limit", { maxCostUsdEstimate: 0.5 }]] as const) {
  test(`a chargeable check with ${name} stops at the first unknown cost`, async () => {
    await harness(async ({ store, check }) => {
      const c = made(limits);
      let went = false;
      const found = await check(c, [hello, usage(0.1), usage(null), { run: () => { went = true; } }, usage(0.2), completed()]);
      assert.equal(went, false, "nothing more is asked of the provider");
      assert.equal(found.authentication!.result, "failed");
      assert.match(found.authentication!.detail, /did not say what it cost/);
      const after = store.connectionUsage(c.id);
      assert.deepEqual([after.reportedCostUsd, after.unknownCost, store.heldCost(c.id)], [0.1, 1, 0]);
    });
  });
}

test("a chargeable check with a limit that completes without any cost report does not pass", async () => {
  await harness(async ({ store, check }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    assert.equal((await check(c, [hello, completed()])).authentication!.result, "failed");
    assert.equal(store.connectionUsage(c.id).unknownCost, 1);
  });
});

test("a chargeable run stops at the first unknown cost, under the connection's limit or the project's", async () => {
  for (const [limits, budget] of [[{ maxTotalCostUsdEstimate: 1 }, undefined], [{ maxCostUsdEstimate: 1 }, undefined], [undefined, 1]] as const) {
    await harness(async ({ store, run }) => {
      const c = made(limits);
      let went = false;
      const answer = await run(c, [hello, usage(0.1), usage(null), { run: () => { went = true; } }, completed()], budget);
      assert.equal(went, false, answer[1]);
      assert.equal(answer[0], "blocked");
      assert.match(answer[1], /did not say what it cost/);
      const after = store.connectionUsage(c.id);
      assert.deepEqual([after.reportedCostUsd, after.unknownCost, store.heldCost(c.id)], [0.1, 1, 0]);
    });
  }
});

test("an unknown cost stops nothing on a connection that is not charged, or where no limit applies", async () => {
  await harness(async ({ check, run }) => {
    const subscription = connection({ tools, limits: { maxTotalCostUsdEstimate: 1 } });
    let went = 0;
    const steps = (billed: Step): Step[] => [billed, usage(null), { run: () => { went += 1; } }, usage(0), completed()];
    assert.equal((await check(subscription, steps(started({ tools })))).authentication!.result, "passed");
    assert.equal((await check(made(undefined, "CONN-2"), steps(hello))).authentication!.result, "passed");
    await run(made(undefined, "CONN-3"), steps(hello));
    assert.equal(went, 3);
  });
});

// NEXUS-09C.3 (independent review, F-4): a run with no usage report completed under a total or a project limit.
test("a chargeable run with no usage report at all does not complete under any money limit", async () => {
  for (const [limits, budget] of [[{ maxTotalCostUsdEstimate: 1 }, undefined], [{ maxCostUsdEstimate: 1 }, undefined], [undefined, 1]] as const) {
    await harness(async ({ store, run }) => {
      const c = made(limits);
      const [status, reason] = await run(c, [hello, completed()], budget);
      assert.equal(status, "blocked", reason);
      const after = store.connectionUsage(c.id);
      assert.deepEqual([after.reportedCostUsd, after.unknownCost, store.heldCost(c.id)], [0, 1, 0]);
      // An unknown cost bars later work where an amount in all is held; a per-operation limit judges each run by itself.
      const next = limits?.maxCostUsdEstimate === undefined ? "blocked" : "completed";
      assert.equal((await run(c, [hello, usage(0.1), completed()], budget))[0], next);
    });
  }
});

test("without an applicable limit, or without a charge, a run with no usage report completes as before", async () => {
  await harness(async ({ check, run }) => {
    assert.deepEqual(await run(made(undefined, "CONN-2"), [hello, completed()]), ["completed", ""]);
    const subscription = connection({ tools, limits: { maxTotalCostUsdEstimate: 1 } });
    assert.equal((await check(subscription, [started({ tools }), completed()])).authentication!.result, "passed");
  });
});

// NEXUS-09C.4 (owner decision F-6): the lock-out stays; the owner may settle an unknown cost, which only ever adds.
const settlement = { evidence: "the provider's statement of 2026-12-20 (synthetic)", reason: "the run was cancelled", by: "owner", assurance: "synthetic" };

test("settling an unknown cost counts it against every limit and lets work go on only within them", async () => {
  await harness(async ({ store, run }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    await run(c, [hello, usage(0.1), usage(null), completed()], 2);
    const [found] = store.unknownCosts();
    assert.deepEqual([found!.kind, found!.ref, found!.projectId, found!.reportedUsd], ["run", "RUN-1", "P1", 0.1]);
    const before = { record: store.run("RUN-1"), reports: store.usageReports("RUN-1") };
    assert.equal((await run(c, [hello, usage(0.1), completed()], 2))[0], "blocked");

    store.reconcile({ kind: "run", ref: "RUN-1", additionalUsd: 0.3, ...settlement });
    assert.deepEqual({ record: store.run("RUN-1"), reports: store.usageReports("RUN-1") }, before, "what was recorded stays as it was");
    assert.deepEqual([store.connectionUsage(c.id).reportedCostUsd, store.connectionUsage(c.id).unknownCost], [0.4, undefined]);
    assert.deepEqual([store.projectCost("P1").reportedCostUsd, store.projectCost("P1").unknownCost], [0.4, undefined]);
    assert.deepEqual(store.reconciliations().map((r) => [r.ref, r.projectId, r.additionalUsd, r.by, r.reason, r.at !== ""]), [["RUN-1", "P1", 0.3, "owner", "the run was cancelled", true]]);
    // What is left is 0.6: a run that reports more is stopped, and one within it goes on.
    assert.equal((await run(c, [hello, usage(0.2), completed()], 2))[0], "completed");
  });
});

test("an amount that reaches the limit keeps work stopped; one unsettled cost among several keeps it stopped too", async () => {
  await harness(async ({ store, run }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    await run(c, [hello, completed()]);
    store.reconcile({ kind: "run", ref: "RUN-1", additionalUsd: 5, ...settlement });
    assert.match((await run(c, [hello, usage(0.1), completed()]))[1], /reported the total cost its limit allows/);
  });
  await harness(async ({ store, check, run }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    // Two unknown costs, from a check and a run that started before either was known.
    store.holdCheck("CHK-a", c.id, 0.2, true);
    await run(c, [hello, completed()]);
    store.endCheck("CHK-a", { ran: true, complete: false });
    assert.deepEqual(store.unknownCosts().map((u) => u.kind).sort(), ["check", "run"]);
    store.reconcile({ kind: "run", ref: "RUN-1", additionalUsd: 0, ...settlement });
    assert.equal(store.connectionUsage(c.id).unknownCost, 1);
    assert.equal((await run(c, [hello, usage(0.1), completed()]))[0], "blocked");
    await assert.rejects(check(c, [hello, usage(0.1), completed()]), /cannot be told/);
    store.reconcile({ kind: "check", ref: store.unknownCosts()[0]!.ref, additionalUsd: 0.2, ...settlement });
    assert.deepEqual([store.connectionUsage(c.id).reportedCostUsd, store.connectionUsage(c.id).unknownCost], [0.2, undefined]);
    assert.equal((await run(c, [hello, usage(0.1), completed()]))[0], "completed");
  });
});

test("only an ended unknown cost is settled, once, with an amount that cannot lower anything and with its grounds", async () => {
  await harness(async ({ store, run }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    await run(c, [hello, usage(0.2), usage(null), completed()]);
    const good = { kind: "run" as const, ref: "RUN-1", additionalUsd: 0, ...settlement };
    for (const bad of [{ additionalUsd: -0.1 }, { additionalUsd: Number.NaN }, { additionalUsd: Infinity }, { evidence: "  " }, { reason: "" }, { ref: "RUN-9" }, { kind: "check" as const }]) {
      assert.throws(() => store.reconcile({ ...good, ...bad }), { code: "INVALID_INPUT" }, JSON.stringify(bad));
    }
    assert.equal(store.connectionUsage(c.id).unknownCost, 1);
    store.reconcile(good);
    assert.equal(store.connectionUsage(c.id).reportedCostUsd, 0.2, "what was reported is not lowered");
    // A second entry is a correction: it has an amount to add.
    assert.throws(() => store.reconcile(good), { code: "INVALID_INPUT" });
  });
});

// NEXUS-09C.5: an amount recorded too low is put right by a further entry. Entries only add, and none is changed.
test("a cost recorded too low is corrected by a further entry, and the limits follow", async () => {
  await harness(async ({ store, run }) => {
    const c = made({ maxTotalCostUsdEstimate: 1 });
    await run(c, [hello, usage(0.2), usage(null), completed()]);
    store.reconcile({ kind: "run", ref: "RUN-1", additionalUsd: 0.1, ...settlement });
    const first = store.reconciliations();
    assert.deepEqual(store.settledCosts().map((u) => [u.kind, u.ref, u.projectId, u.settledUsd]), [["run", "RUN-1", "P1", 0.1]]);

    store.reconcile({ kind: "run", ref: "RUN-1", additionalUsd: 0.7, ...settlement, reason: "the statement had a second line" });
    assert.deepEqual(store.reconciliations().slice(0, 1), first, "the first entry stays as it was");
    assert.equal(store.reconciliations().length, 2);
    assert.equal(store.settledCosts()[0]!.settledUsd.toFixed(4), "0.8000");
    assert.equal(store.connectionUsage(c.id).reportedCostUsd.toFixed(4), "1.0000");
    assert.equal(store.projectCost("P1").reportedCostUsd.toFixed(4), "1.0000");
    assert.match((await run(c, [hello, usage(0.1), completed()]))[1], /reported the total cost its limit allows/);
  });
});
