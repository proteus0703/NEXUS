// NXR-7: the input tokens a provider reports include what it read again from its cache. NEXUS keeps that part apart, where it is said,
// so that a large figure is not taken for that much new input. SYNTHETIC event streams.
import { test } from "node:test";
import assert from "node:assert/strict";
import { superviseRun } from "../../src/providers/supervise.ts";
import { effortLine } from "../../ui/public/sheets.js";
import { tokensLine } from "../../ui/public/view.js";
import { completed, connection, facts, scripted, sink, started, workspace } from "./kit.ts";

test("the cached part is summed beside the input it belongs to, and is absent where no report says it", async () => {
  for (const [reports, want] of [
    [[{ type: "usage", inputTokens: 100, outputTokens: 5, costUsdEstimate: 0, cachedInputTokens: 80 }, { type: "usage", inputTokens: 50, outputTokens: 1, costUsdEstimate: 0, cachedInputTokens: 30 }], 110],
    [[{ type: "usage", inputTokens: 100, outputTokens: 5, costUsdEstimate: 0 }], undefined],
  ] as const) {
    const w = await workspace("implementer");
    const c = connection();
    try {
      const report = await superviseRun({ runId: "RUN-1", connection: c, facts: facts(c), adapter: scripted([started(), ...reports, completed()]), session: w.session, record: sink().record, prompt: "x", timeoutMs: 5_000 });
      assert.equal(report.usage.cachedInputTokens, want);
    } finally { await w.cleanup(); }
  }
});

test("the pages say how much of the input was read from cache, and nothing where that is not known", () => {
  assert.equal(tokensLine({ inputTokens: 1_866_316, outputTokens: 26_204, cachedInputTokens: 1_700_000 }), "1866316 input tokens (1700000 of them read again from cache) and 26204 output tokens");
  assert.equal(tokensLine({ inputTokens: 10, outputTokens: 2 }), "10 input tokens and 2 output tokens");
  assert.match(effortLine({ role: "implementer", step: "IMPLEMENTATION", applied: "low", mode: "auto", status: "applied", rationale: [], via: "program", usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 8, costUsdEstimate: null } } as never), /8 of them read again from cache/);
});

test("N7-1/2: a total that not every report contributed to says so, and a cached count larger than its input is not believed", async () => {
  for (const [reports, cached, partial] of [
    [[[100, 80], [50, undefined]], 80, true],
    [[[50, undefined], [100, 80]], 80, true],
    [[[10, 80], [100, 80]], 80, true],
    [[[10, 80]], undefined, undefined],
  ] as const) {
    const w = await workspace("implementer");
    const c = connection();
    try {
      const events = reports.map(([inputTokens, cachedInputTokens]) => ({ type: "usage" as const, inputTokens, outputTokens: 1, costUsdEstimate: 0, ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }) }));
      const { usage } = await superviseRun({ runId: "RUN-1", connection: c, facts: facts(c), adapter: scripted([started(), ...events, completed()]), session: w.session, record: sink().record, prompt: "x", timeoutMs: 5_000 });
      assert.deepEqual([usage.cachedInputTokens, usage.cachedPartial], [cached, partial], JSON.stringify(reports));
    } finally { await w.cleanup(); }
  }
  assert.match(tokensLine({ inputTokens: 100, outputTokens: 1, cachedInputTokens: 80, cachedPartial: true }), /at least 80 .*not every report said/);
});
