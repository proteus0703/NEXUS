// NEXUS-08 D10: a start that is refused, or fails, before any provider program has run uses no attempt, ends nothing,
// repeats nothing by itself and says why. SYNTHETIC: the program is NEXUS's own stand-in; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import { superviseRun, type RunReport, type SuperviseOptions } from "../../src/providers/supervise.ts";
import { providerBoundary, type AppliedBoundary, type ProviderBoundary } from "../../src/runner/boundary.ts";
import { SYNTHETIC_ADAPTER, SYNTHETIC_MODEL, SYNTHETIC_RUNTIME, syntheticAdapter, type SyntheticOptions } from "../../src/runner/process-adapter.ts";
import { nexusWorld, P } from "../../testkit/provider/world.ts";
import { answer } from "../../testkit/rig.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, sink, started } from "./kit.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const owner = { projectId: "P1", assignmentId: "A-1", runId: "RUN-1", role: "implementer" as const };
const LIMITS = { memoryMb: 1024, cpuPercent: 100, processes: 4 };
const stand: Connection = connection({
  adapterId: SYNTHETIC_ADAPTER, model: SYNTHETIC_MODEL, runtime: SYNTHETIC_RUNTIME, billingAllowed: ["local"],
  tools: ["list_files", "read_file", "write_file", "run_tests"], programs: "synthetic-fixtures",
});
const PROMPT = JSON.stringify({
  schema: "nexus.provider-task/1", role: "implementer", step: "IMPLEMENTATION", ids: { projectId: "P1", assignmentId: "A-1", sessionId: "SESS-1" },
  input: {}, requirements: [{ id: "R-1", text: "greet() returns a greeting that contains the name." }],
});

/** Holds as many of the project's processes as it may have. */
function fill(supervisor: ProcessSupervisor, cwd: string): void {
  for (let i = 0; i < 8; i++) {
    supervisor.start({ executable: process.execPath, args: ["-e", "setTimeout(() => {}, 60000)"], cwd, env: { SystemRoot: process.env.SystemRoot ?? "" }, owner: { projectId: "P1", assignmentId: "A-x", runId: "RUN-other", role: "implementer" }, kind: "server", timeoutMs: 60_000 });
  }
}

test("NEXUS's own process limit: the step is held, no attempt is used however often it is tried, and it runs once there is room", { timeout: 120_000 }, async () => {
  const w = await nexusWorld();
  try {
    await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    fill(w.supervisor, w.dir);
    const before = w.started();
    for (let attempt = 1; attempt <= 5; attempt++) {
      const r = await w.engine.step(P, a.id);
      assert.deepEqual([r.ran, r.assignment.state, r.assignment.runCount], [true, "BLOCKED", 0], `try ${attempt}`);
      const run = w.engine.history(P, a.id)!.runs.at(-1)!;
      assert.equal(run.status, "blocked");
      assert.match(run.error ?? "", /START_REFUSED: the provider program was not started: LIMIT_REACHED: project P1 already runs 8 processes/);
      assert.equal((await w.engine.step(P, a.id)).ran, false, "nothing is tried again by itself");
      answer(w.engine, P, a.id);
    }
    assert.equal(w.started(), before, "no provider program was started");
    await w.supervisor.terminate({ runId: "RUN-other" });
    const done = await w.engine.step(P, a.id);
    assert.deepEqual([done.assignment.state, done.assignment.runCount], ["REQUIREMENTS_APPROVAL", 1]);
  } finally { await w.cleanup(); }
});

interface Seen { report: RunReport; applied: AppliedBoundary[] }
/** One supervised run of the stand-in; `make` gets the run's folder and the supervisor before the adapter is made. */
async function run(make: (dir: string, supervisor: ProcessSupervisor) => Partial<SyntheticOptions>, over: Partial<SuperviseOptions> = {}, scenario?: string): Promise<Seen> {
  const t = tempDir("refused-");
  const supervisor = new ProcessSupervisor();
  const host = new ExecutionHost({ root: join(t.dir, "exec"), supervisor });
  const applied: AppliedBoundary[] = [];
  try {
    host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    const session = await host.openSession(owner);
    const extra = make(t.dir, supervisor);
    const report = await superviseRun({
      runId: "RUN-1", connection: stand, session, record: sink().record, prompt: PROMPT, timeoutMs: 60_000,
      facts: facts(stand, { billing: { result: "passed", basis: "synthetic", detail: "the stand-in costs nothing", source: "local" } }),
      adapter: syntheticAdapter({ supervisor, owner, folder: join(t.dir, "provider"), timeoutMs: 60_000, onBoundary: (a) => applied.push(a), ...(scenario === undefined ? {} : { scenario }), ...extra }),
      ...over,
    });
    assert.ok(!report.reason.toLowerCase().includes(t.dir.toLowerCase()), `the reason names no folder of this computer: ${report.reason}`);
    return { report, applied };
  } finally { await runAll(() => host.close(), () => supervisor.terminateAll(), t.cleanup); }
}
const refused = (seen: Seen, why: RegExp): void => {
  assert.deepEqual([seen.report.status, seen.report.code, seen.report.started], ["failed", "START_REFUSED", false], seen.report.reason);
  assert.match(seen.report.reason, why);
  assert.deepEqual(seen.applied, [], "nothing is said to have held a program that never ran");
};

test("a required boundary that cannot be made: nothing was started, and the reason says which boundary", async () => {
  refused(await run((dir) => ({ boundary: providerBoundary({ limits: LIMITS, reportDir: join(dir, "reports"), required: true, compiler: join(dir, "no-compiler.exe"), dir: join(dir, "helper") }) })),
    /ISOLATION_UNAVAILABLE: the provider program is not started without an operating-system boundary/);
});

test("a program that cannot be spawned: nothing was started", async () => {
  const missing = (dir: string): ProviderBoundary => ({
    confine: async (inner) => ({ spec: { ...inner, executable: join(dir, "no-such-program.exe") }, applied: () => ({ os: "windows-job", detail: "synthetic" }) }),
  });
  refused(await run((dir) => ({ boundary: missing(dir) })), /the provider program was not started: .*ENOENT/);
});

test("a job helper that could not start the program inside it: nothing was started, and its own reason is given", { skip, timeout: 180_000 }, async () => {
  refused(await run((dir) => {
    const real = providerBoundary({ limits: LIMITS, reportDir: join(dir, "reports"), required: true });
    return { boundary: { confine: (inner) => real.confine({ ...inner, executable: join(dir, "no-such-program.exe") }) } };
  }), /the provider program was not started: start with the restricted token/);
});

test("the process limit at the moment of the start: nothing was started", async () => {
  refused(await run((dir, supervisor) => { fill(supervisor, dir); return {}; }), /LIMIT_REACHED: project P1 already runs 8 processes/);
});

test("a run stopped while NEXUS is still preparing it started nothing", async () => {
  const stop = new AbortController();
  const seen = await run(() => ({ boundary: { confine: async (inner) => { stop.abort("halted"); return { spec: inner, applied: () => ({ os: "none", detail: "synthetic" }) }; } } }), { signal: stop.signal });
  assert.deepEqual([seen.report.status, seen.report.code, seen.report.started], ["cancelled", "CANCELLED", false]);
  assert.deepEqual(seen.applied, []);
});

test("an adapter whose start throws started nothing", async () => {
  const thrown = scripted([started(), completed()]);
  const seen = await run(() => ({}), { adapter: { ...thrown, id: SYNTHETIC_ADAPTER, start: () => { throw new Error(`cannot open ${join(process.cwd(), "somewhere")}`); } } });
  assert.deepEqual([seen.report.status, seen.report.code, seen.report.started], ["failed", "START_REFUSED", false]);
  assert.match(seen.report.reason, /the provider program was not started: cannot open/);
  assert.ok(!seen.report.reason.includes(process.cwd()));
});

test("a program that ran and failed is still an attempt: nothing shows that it did no work", async () => {
  const seen = await run(() => ({}), {}, "crash-at-start");
  assert.deepEqual([seen.report.status, seen.report.code, seen.report.started], ["failed", "PROVIDER_FAILED", true]);
  assert.deepEqual(seen.applied, [], "no boundary was asked for");
});

test("a connection check that NEXUS could not start says why, not that its output could not be read", async () => {
  const w = await nexusWorld();
  try {
    for (let i = 0; i < 8; i++) {
      w.supervisor.start({ executable: process.execPath, args: ["-e", "setTimeout(() => {}, 60000)"], cwd: w.dir, env: { SystemRoot: process.env.SystemRoot ?? "" }, owner: { projectId: "connection-check", assignmentId: "A-x", runId: "RUN-other", role: "architect" }, kind: "server", timeoutMs: 60_000 });
    }
    const found = await w.connections.check(w.connection);
    assert.deepEqual([found.authentication!.result, w.started()], ["failed", 0]);
    assert.match(found.authentication!.detail, /the provider program was not started: LIMIT_REACHED: project connection-check already runs 8 processes/);
  } finally { await w.cleanup(); }
});
