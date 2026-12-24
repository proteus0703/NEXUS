// NEXUS-08: the qualification every provider adapter has to pass before it is wired in, run against NEXUS's own SYNTHETIC
// stand-in with the real tool server, an execution session and the job boundary. No model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import { QUALIFICATION, qualify } from "../../src/providers/qualify.ts";
import { superviseRun } from "../../src/providers/supervise.ts";
import { providerBoundary } from "../../src/runner/boundary.ts";
import { SYNTHETIC_ADAPTER, SYNTHETIC_MODEL, SYNTHETIC_RUNTIME, syntheticAdapter } from "../../src/runner/process-adapter.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { connection, facts, sink } from "./kit.ts";

const PROMPT = JSON.stringify({
  schema: "nexus.provider-task/1", role: "implementer", step: "IMPLEMENTATION", ids: { projectId: "P1", assignmentId: "A-1", sessionId: "SESS-1" },
  input: {}, requirements: [{ id: "R-1", text: "greet() returns a greeting that contains the name." }],
});

test("the stand-in passes every case of the qualification, and each case names what it shows", { timeout: 300_000 }, async () => {
  const t = tempDir("qualify-");
  const supervisor = new ProcessSupervisor();
  const host = new ExecutionHost({ root: join(t.dir, "exec"), supervisor });
  try {
    host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    let n = 0;
    const report = await qualify(async (c) => {
      const owner = { projectId: "P1", assignmentId: "A-1", runId: `RUN-${++n}`, role: "implementer" as const };
      const session = await host.openSession(owner);
      const conn: Connection = connection({
        adapterId: SYNTHETIC_ADAPTER, model: SYNTHETIC_MODEL, runtime: SYNTHETIC_RUNTIME, billingAllowed: ["local"],
        tools: ["list_files", "read_file", "write_file", "run_tests"], programs: "synthetic-fixtures", ...(c.limits ? { limits: c.limits } : {}),
      });
      try {
        return await superviseRun({
          runId: owner.runId, connection: conn, session, record: sink().record, prompt: PROMPT, timeoutMs: c.timeoutMs ?? 60_000,
          facts: facts(conn, { billing: { result: "passed", basis: "synthetic", detail: "costs nothing", source: "local" } }),
          adapter: syntheticAdapter({
            supervisor, owner, folder: join(t.dir, "provider", owner.runId), timeoutMs: 60_000, scenario: c.scenario,
            boundary: providerBoundary({ limits: { memoryMb: 1024, cpuPercent: 100, processes: 4 }, reportDir: join(t.dir, "reports") }),
          }),
        });
      } finally { await session.close(); }
    });
    assert.deepEqual(report.filter((r) => !r.passed), []);
    assert.equal(report.length, QUALIFICATION.length);
    assert.ok(report.every((r) => r.shows.length > 10));
    assert.equal(supervisor.list().length, 0, "no case leaves a program running");
  } finally { await runAll(() => host.close(), () => supervisor.terminateAll(), t.cleanup); }
});

test("an adapter that behaves differently fails the case that shows it", async () => {
  const report = await qualify(async (c) => ({ code: c.scenario === "foreign" ? "COMPLETED" : c.expect, reason: "" }));
  assert.deepEqual(report.filter((r) => !r.passed).map((r) => [r.scenario, r.expect, r.got]), [["foreign", "UNMEDIATED_TOOL", "COMPLETED"]]);
});
