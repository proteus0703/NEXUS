// A clean stop while a run's program is executing, with local execution (review D, D-3). The programs are real. The
// browser is a stand-in file that is not a program: each run is stopped during the application's tests, before the
// browser would be asked for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { stopWorkspace } from "../../src/ui/shutdown.ts";
import { removeFolder } from "../../src/cleanup.ts";
import { standInBrowser } from "../../testkit/standin-browser.ts";
import { scratchDir } from "./harness.ts";

const ID = "DEMO-LOCAL-1";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function approve(env: DemoEnv): void {
  const req = env.engine.approvals.openRequest(ID, "A-1")!;
  env.engine.approvals.submitDecision(env.credential, { requestId: req.id, projectId: ID, assignmentId: "A-1", requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision, verdict: "approve" });
}

const testing = (env: DemoEnv): boolean => env.execution!.host.records({ kind: "process" }).some((r) => r.outcome === "running");

test("stopping while a run's program executes leaves the step interrupted, and a second stop does not fail it", { timeout: 180_000 }, async () => {
  const browser = standInBrowser(); // without one the run would not be started
  const dir = scratchDir();
  let env = await createDemoEnv({ dir, execution: true, delayMs: 0 });
  try {
    approve(env);
    for (const round of [1, 2]) {
      env.scheduler.kick(ID, "A-1");
      for (const end = Date.now() + 120_000; !testing(env);) {
        assert.ok(Date.now() < end, "no program started");
        await sleep(5);
      }
      await stopWorkspace({ env, server: { close: async () => {} }, instance: { release() {} } });
      env = await createDemoEnv({ dir, execution: true, delayMs: 0 });
      const history = env.engine.history(ID, "A-1")!;
      assert.equal(history.assignment.state, "INTERRUPTED", `after stop ${round}: ${history.assignment.blockReason}`);
      assert.equal(env.engine.approvals.openRequest(ID, "A-1")!.requestedDecision, "resume_interrupted_step");
      const runs = history.runs.filter((r) => r.step === "IMPLEMENTATION");
      assert.deepEqual(runs.map((r) => [r.status, r.output]), Array(round).fill(["interrupted", null]));
      approve(env);
    }
    assert.equal(env.engine.get(ID, "A-1")!.state, "IMPLEMENTATION", "the step can be made again");
  } finally {
    await env.closeExecution();
    env.scheduler.close();
    env.close();
    removeFolder(dir, 50, 200);
    browser.restore();
  }
});
