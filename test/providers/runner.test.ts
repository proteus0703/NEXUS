// The supervised run of a SYNTHETIC provider program: a real separate process, NEXUS's real tool server and a real
// execution session in a disposable workspace. No model is called and nothing leaves this computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { baseEnv, ProcessSupervisor, type ProcessSpec } from "../../src/execution/process.ts";
import type { ExecutionSession, Role } from "../../src/execution/types.ts";
import { superviseRun, type RunReport, type SuperviseOptions } from "../../src/providers/supervise.ts";
import { SYNTHETIC_ADAPTER, SYNTHETIC_MODEL, SYNTHETIC_RUNTIME, syntheticAdapter, type SyntheticOptions } from "../../src/runner/process-adapter.ts";
import type { ToolServerEvent } from "../../src/toolserver/server.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { connection, facts, sink } from "./kit.ts";

const REQUIREMENTS = [{ id: "R-1", text: "greet() returns a greeting that contains the name." }];
const task = (role: Role, step: string, input: unknown = {}): string =>
  JSON.stringify({ schema: "nexus.provider-task/1", role, step, ids: { projectId: "P1", assignmentId: "A-1", sessionId: "SESS-1" }, input, requirements: REQUIREMENTS });

const stand = (patch: Partial<Connection> = {}): Connection => connection({
  adapterId: SYNTHETIC_ADAPTER, model: SYNTHETIC_MODEL, runtime: SYNTHETIC_RUNTIME, billingAllowed: ["local"],
  tools: ["list_files", "read_file", "write_file", "run_tests"], programs: "synthetic-fixtures", ...patch,
});

interface Rig {
  folder: string;
  supervisor: ProcessSupervisor;
  spawned: ProcessSpec[];
  events: ToolServerEvent[];
  session: ExecutionSession;
  records: ReturnType<typeof sink>;
  run(over?: Partial<Omit<SuperviseOptions, "adapter" | "connection">> & { scenario?: string; adapter?: Partial<SyntheticOptions>; connection?: Connection }): Promise<RunReport>;
}

async function rig(body: (r: Rig) => Promise<void>, role: Role = "implementer", step = "IMPLEMENTATION"): Promise<void> {
  const t = tempDir("runner-");
  const spawned: ProcessSpec[] = [];
  const supervisor = new ProcessSupervisor({ onStart: (_info, spec) => spawned.push(spec) });
  const host = new ExecutionHost({ root: join(t.dir, "exec"), supervisor });
  try {
    host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    const owner = { projectId: "P1", assignmentId: "A-1", runId: "RUN-1", role };
    const session = await host.openSession(owner);
    const records = sink();
    const events: ToolServerEvent[] = [];
    const r: Rig = {
      folder: join(t.dir, "provider"), supervisor, spawned, events, session, records,
      run: ({ scenario, adapter, connection: c = stand(), ...over } = {}) => superviseRun({
        runId: "RUN-1", connection: c, session, record: records.record, prompt: task(role, step), timeoutMs: 30_000,
        facts: facts(c, { billing: { result: "passed", basis: "synthetic", detail: "the stand-in costs nothing", source: "local" } }),
        adapter: syntheticAdapter({
          supervisor, owner, folder: join(t.dir, "provider"), timeoutMs: 30_000,
          ...(scenario === undefined ? {} : { scenario }), onToolServer: (e) => events.push(e), ...adapter,
        }),
        ...over,
      }),
    };
    await body(r);
    assert.equal(supervisor.list().filter((p) => p.kind === "tool").length, 0, "no provider program is left running");
    if (events.length) assert.ok(events.some((e) => e.type === "revoked"), "no token is left good");
  } finally { await runAll(() => host.close(), () => supervisor.terminateAll(), t.cleanup); }
}

test("a separate program does the step through NEXUS's tool server, and everything is recorded", async () => {
  await rig(async (r) => {
    const report = await r.run();
    assert.equal(report.code, "COMPLETED", report.reason);
    assert.equal((report.output as { schema: string }).schema, "nexus.implementation-report/1");
    assert.match(r.session.readFile("src/greet.js"), /export function greet/);
    assert.deepEqual(r.records.records.filter((x) => x.outcome === "done").map((x) => x.tool), ["write_file", "write_file", "write_file", "run_tests", "run"]);
    assert.equal(report.usage.reports, 1);
    assert.deepEqual(r.events.map((e) => e.type), ["issued", "revoked"]);
    assert.ok(!existsSync(r.folder), "the program's own folder is gone with it");
  });
});

test("the earlier handshake protocol works too", async () => {
  await rig(async (r) => {
    const report = await r.run({ adapter: { protocol: "legacy" } });
    assert.equal(report.code, "COMPLETED", report.reason);
  });
});

test("the program is NEXUS's own stand-in under the permission flags, and its token is in its environment alone", async () => {
  await rig(async (r) => {
    await r.run();
    const spec = r.spawned.find((s) => s.kind === "tool" && s.args.some((a) => a.endsWith("synthetic-provider.ts")))!;
    assert.equal(spec.executable, process.execPath);
    assert.ok(spec.args.includes("--permission"));
    const token = spec.env.NEXUS_TOOL_TOKEN!;
    assert.ok(token.length >= 43);
    assert.ok(!spec.args.some((a) => a.includes(token)), "a command line can be read by other programs");
    assert.ok(!JSON.stringify([r.records.records, r.events]).includes(token), "the token is not recorded");
    assert.deepEqual(Object.keys(spec.env).sort(), [...Object.keys(baseEnv(r.folder)), "NEXUS_TOOL_TOKEN", "NEXUS_TOOL_URL"].sort());
  });
});

test("the program cannot read, write, start or connect beyond what NEXUS gave it", async () => {
  const other = createServer((_req, res) => res.end("reached"));
  await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
  process.env.NEXUS_TEST_CANARY = "must not be inherited";
  try {
    await rig(async (r) => {
      const outside = join(import.meta.dirname, "..", "..", "package.json");
      const report = await r.run({ scenario: "look", adapter: { options: { outside, "other-port": String((other.address() as { port: number }).port) } } });
      assert.equal(report.code, "COMPLETED", report.reason);
      const saw = report.output as Record<string, unknown>;
      assert.ok(!(saw.environment as string[]).includes("NEXUS_TEST_CANARY"));
      assert.equal(saw.readOutside, "ERR_ACCESS_DENIED");
      assert.equal(saw.writeHere, "ERR_ACCESS_DENIED");
      assert.equal(saw.startProgram, "ERR_ACCESS_DENIED");
      assert.equal(saw.reachOtherPort, "EACCES");
      assert.equal(saw.reachOutside, "EACCES");
    });
  } finally {
    delete process.env.NEXUS_TEST_CANARY;
    await new Promise((done) => other.close(done));
  }
});

const failures: Array<[string, string, RegExp?]> = [
  ["garbage", "PROTOCOL"],
  ["foreign", "UNMEDIATED_TOOL"],
  ["unannounced", "UNEXPLAINED_CALL"],
  ["api-billing", "BILLING_SOURCE"],
  ["other-model", "MODEL_MISMATCH"],
  ["bad-token", "PROVIDER_FAILED", /401/],
  ["crash", "PROVIDER_FAILED", /ended unexpectedly.*exit code 3(?!\d)/],
  ["flood", "PROVIDER_FAILED", /limit/],
];
for (const [scenario, code, reason] of failures) {
  test(`the program misbehaves (${scenario}) -> ${code}`, async () => {
    await rig(async (r) => {
      const report = await r.run({ scenario });
      assert.equal(report.code, code, report.reason);
      assert.equal(report.output, undefined);
      if (reason) assert.match(report.reason, reason);
      assert.equal(r.records.records.at(-1)!.code, code);
    });
  });
}

test("a silent program is stopped at the time limit, and is gone", async () => {
  await rig(async (r) => {
    const report = await r.run({ scenario: "hang", timeoutMs: 1_500 });
    assert.equal(report.code, "TIMEOUT", report.reason);
    assert.equal(r.events.at(-1)!.reason, "TIMEOUT");
  });
});

/** Resolves when the provider program is running. */
async function running(supervisor: ProcessSupervisor): Promise<number> {
  for (let i = 0; i < 500; i++) {
    const found = supervisor.list().find((p) => p.kind === "tool");
    if (found) return found.pid;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("the provider program never started");
}

test("a halt revokes the token and ends the program at once", async () => {
  await rig(async (r) => {
    const halt = new AbortController();
    const work = r.run({ scenario: "hang", signal: halt.signal });
    await running(r.supervisor);
    halt.abort("halted");
    assert.deepEqual(r.events.at(-1), { type: "revoked", reason: "halted" }, "revoked before abort() returned");
    const report = await work;
    assert.equal(report.status, "cancelled", report.reason);
  });
});

test("a program that is killed from outside fails the run", async () => {
  await rig(async (r) => {
    const work = r.run({ scenario: "hang" });
    const pid = await running(r.supervisor);
    process.kill(pid); // the process this test's own run started
    const report = await work;
    assert.equal(report.code, "PROVIDER_FAILED", report.reason);
    assert.match(report.reason, /ended unexpectedly/);
  });
});

test("nothing is started for a run that is already cancelled, or a connection that is live", async () => {
  await rig(async (r) => {
    const stopped = new AbortController();
    stopped.abort();
    assert.equal((await r.run({ signal: stopped.signal })).code, "CANCELLED");
    assert.equal((await r.run({ connection: stand({ transport: "live" }) })).code, "LIVE_NOT_AUTHORISED");
    // (Opening the session starts short looks of NEXUS's own; none of them is the provider program.)
    assert.equal(r.spawned.filter((s) => s.args.some((a) => a.endsWith("synthetic-provider.ts"))).length, 0);
    assert.equal(r.events.length, 0);
  });
});

test("the reasoning setting of the approved connection is what the program is given, and nothing when it has none", async () => {
  for (const [effort, given] of [["high", ["--effort", "high"]], [undefined, []]] as const) {
    await rig(async (r) => {
      const report = await r.run({ connection: stand(effort === undefined ? {} : { effort }) });
      assert.equal(report.code, "COMPLETED", report.reason);
      const args = r.spawned.find((s) => s.args.some((a) => a.endsWith("synthetic-provider.ts")))!.args;
      const at = args.indexOf("--effort");
      assert.deepEqual(at < 0 ? [] : args.slice(at, at + 2), [...given]);
    });
  }
});

test("a reasoning setting that is not one word is not put on a command line", async () => {
  await rig(async (r) => {
    const report = await r.run({ connection: stand({ effort: "high --scenario hang" }) });
    assert.equal(report.status, "failed", report.reason);
    assert.match(report.reason, /reasoning setting/);
    assert.equal(r.spawned.filter((s) => s.args.some((a) => a.endsWith("synthetic-provider.ts"))).length, 0);
  });
});

test("the provider program is given no longer than the approval still holds", async () => {
  await rig(async (r) => {
    const f = facts(stand(), { billing: { result: "passed", basis: "synthetic", detail: "the stand-in costs nothing", source: "local" } });
    const soon = { ...f, approval: { ...f.approval!, expiresAt: new Date(Date.parse(f.now) + 1_500).toISOString() } };
    const report = await r.run({ scenario: "hang", facts: soon });
    assert.equal(report.code, "APPROVAL_EXPIRED", report.reason);
    const program = r.spawned.find((s) => s.args.some((a) => a.endsWith("synthetic-provider.ts")))!;
    assert.equal(program.timeoutMs, 1_500);
  });
});

test("what NEXUS decided for a run replaces the connection's setting, and nothing decided as none is given", async () => {
  for (const [effort, given] of [["low", ["--effort", "low"]], [null, []]] as const) {
    await rig(async (r) => {
      const report = await r.run({ connection: stand({ effort: "high" }), effort });
      assert.equal(report.code, "COMPLETED", report.reason);
      const args = r.spawned.find((s) => s.args.some((a) => a.endsWith("synthetic-provider.ts")))!.args;
      const at = args.indexOf("--effort");
      assert.deepEqual(at < 0 ? [] : args.slice(at, at + 2), [...given]);
    });
  }
});
