// NEXUS-08: what a provider's program is run inside. The program is NEXUS's own SYNTHETIC stand-in, or a few lines of
// this file that stand in for a native program that has no permission model of its own. No model is called, no vendor
// program is started and nothing leaves this computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { baseEnv, ProcessSupervisor, type ProcessSpec } from "../../src/execution/process.ts";
import { superviseRun, type RunReport } from "../../src/providers/supervise.ts";
import { providerBoundary, providerEnvironment, type AppliedBoundary } from "../../src/runner/boundary.ts";
import { SYNTHETIC_ADAPTER, SYNTHETIC_MODEL, SYNTHETIC_RUNTIME, syntheticAdapter, type SyntheticOptions } from "../../src/runner/process-adapter.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { connection, facts, sink } from "./kit.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const owner = { projectId: "P1", assignmentId: "A-1", runId: "RUN-1", role: "implementer" as const };
const LIMITS = { memoryMb: 1024, cpuPercent: 100, processes: 4 };
const stand = (patch: Partial<Connection> = {}): Connection => connection({
  adapterId: SYNTHETIC_ADAPTER, model: SYNTHETIC_MODEL, runtime: SYNTHETIC_RUNTIME, billingAllowed: ["local"],
  tools: ["list_files", "read_file", "write_file", "run_tests"], programs: "synthetic-fixtures", ...patch,
});
const PROMPT = JSON.stringify({
  schema: "nexus.provider-task/1", role: "implementer", step: "IMPLEMENTATION", ids: { projectId: "P1", assignmentId: "A-1", sessionId: "SESS-1" },
  input: {}, requirements: [{ id: "R-1", text: "greet() returns a greeting that contains the name." }],
});

test("a provider program's environment is made from nothing: its own folders, its tool server and its token", () => {
  const canaries = Object.fromEntries(["ANTHROPIC_API_KEY", "NEXUS_ADMIN_PASSWORD", "GITHUB_TOKEN"].map((name, i) => [name, `synthetic-canary-${i + 1}`]));
  Object.assign(process.env, canaries);
  try {
    const home = join("C:", "nexus-synthetic", "run");
    const without = providerEnvironment(home, { toolUrl: "http://127.0.0.1:1/mcp", toolToken: "t" });
    assert.deepEqual(Object.keys(without).sort(), [...Object.keys(baseEnv(home)), "NEXUS_TOOL_TOKEN", "NEXUS_TOOL_URL"].sort());
    const withFolder = providerEnvironment(home, { toolUrl: "http://127.0.0.1:1/mcp", toolToken: "t", configFolder: join(home, "config") });
    assert.equal(withFolder.NEXUS_PROVIDER_CONFIG, join(home, "config"));
    assert.ok(!JSON.stringify([without, withFolder]).includes("synthetic-canary"));
  } finally {
    for (const name of Object.keys(canaries)) delete process.env[name];
  }
});

async function run(dir: string, adapter: Partial<SyntheticOptions>, scenario?: string): Promise<{ report: RunReport; spawned: ProcessSpec[] }> {
  const spawned: ProcessSpec[] = [];
  const supervisor = new ProcessSupervisor({ onStart: (_info, spec) => spawned.push(spec) });
  const host = new ExecutionHost({ root: join(dir, "exec"), supervisor });
  try {
    host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    const session = await host.openSession(owner);
    const report = await superviseRun({
      runId: "RUN-1", connection: stand(), session, record: sink().record, prompt: PROMPT, timeoutMs: 60_000,
      facts: facts(stand(), { billing: { result: "passed", basis: "synthetic", detail: "the stand-in costs nothing", source: "local" } }),
      adapter: syntheticAdapter({ supervisor, owner, folder: join(dir, "provider"), timeoutMs: 60_000, ...(scenario === undefined ? {} : { scenario }), ...adapter }),
    });
    assert.equal(supervisor.list().length, 0);
    return { report, spawned };
  } finally { await runAll(() => host.close(), () => supervisor.terminateAll()); }
}
const program = (spawned: ProcessSpec[]): ProcessSpec => spawned.find((s) => s.args.some((a) => a.endsWith("synthetic-provider.ts")))!;

test("the task is given on standard input: it is on no command line, in no variable and on no extra pipe", async () => {
  const t = tempDir("bound-");
  try {
    const { report, spawned } = await run(t.dir, {});
    assert.equal(report.code, "COMPLETED", report.reason);
    const spec = program(spawned);
    assert.equal(spec.input, PROMPT);
    assert.equal(spec.pipes, undefined);
    assert.ok(!JSON.stringify([spec.args, spec.env]).includes("SESS-1"), "nothing of the task is where other programs can read it");
  } finally { t.cleanup(); }
});

test("with the boundary, the provider program runs inside a job, with the restricted token and nothing writable", { skip, timeout: 180_000 }, async () => {
  const t = tempDir("bound-");
  try {
    let applied: AppliedBoundary | undefined;
    const boundary = providerBoundary({ limits: LIMITS, reportDir: join(t.dir, "reports"), required: true });
    const { report, spawned } = await run(t.dir, { boundary, onBoundary: (a) => { applied = a; } });
    assert.equal(report.code, "COMPLETED", report.reason);
    const spec = program(spawned);
    assert.match(spec.executable, /jobhost\.exe$/);
    const at = spec.args.indexOf("--");
    assert.deepEqual(spec.args.slice(at + 1, at + 3), [process.execPath, "--permission"], "inside it: this Node, under the permission flags");
    const options = spec.args.slice(0, at);
    assert.equal(options[options.indexOf("--token") + 1], "low");
    assert.equal(options.includes("--writable"), false);
    assert.equal(options[options.indexOf("--memory-mb") + 1], "1024");
    assert.equal(applied?.os, "windows-job");
    for (const seen of ["in-job", "limits", "integrity", "privileges"]) assert.ok(applied?.checked?.includes(seen), `${seen} was read back before it ran`);
    assert.equal(existsSync(join(t.dir, "reports", "RUN-1.json")), false, "the report is read and removed");
  } finally { t.cleanup(); }
});

test("a boundary that is required and cannot be made starts no provider program", async () => {
  const t = tempDir("bound-");
  try {
    const boundary = providerBoundary({ limits: LIMITS, reportDir: join(t.dir, "reports"), required: true, compiler: join(t.dir, "no-compiler.exe"), dir: join(t.dir, "helper") });
    const { report, spawned } = await run(t.dir, { boundary });
    assert.equal(report.status, "failed", report.reason);
    assert.equal(spawned.filter((s) => s.args.some((a) => a.endsWith("synthetic-provider.ts"))).length, 0);
  } finally { t.cleanup(); }
});

test("without an operating-system boundary the stand-in still runs, and that is what is recorded", async () => {
  const t = tempDir("bound-");
  try {
    let applied: AppliedBoundary | undefined;
    const boundary = providerBoundary({ limits: LIMITS, reportDir: join(t.dir, "reports"), compiler: join(t.dir, "no-compiler.exe"), dir: join(t.dir, "helper") });
    const { report, spawned } = await run(t.dir, { boundary, onBoundary: (a) => { applied = a; } });
    assert.equal(report.code, "COMPLETED", report.reason);
    assert.equal(program(spawned).executable, process.execPath);
    assert.equal(applied?.os, "none");
    assert.ok(applied!.detail.length > 10);
  } finally { t.cleanup(); }
});

test("the program can read its own connection's settings folder and no other's", async () => {
  const t = tempDir("bound-");
  try {
    const own = join(t.dir, "config", "CONN-a");
    const other = join(t.dir, "config", "CONN-b");
    for (const [folder, text] of [[own, "own"], [other, "other"]] as const) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "marker.txt"), text);
    }
    const { report, spawned } = await run(t.dir, { configFolder: own, options: { outside: join(other, "marker.txt") } }, "look");
    assert.equal(report.code, "COMPLETED", report.reason);
    const saw = report.output as Record<string, unknown>;
    assert.equal(saw.readConfig, "allowed");
    assert.equal(saw.readOutside, "ERR_ACCESS_DENIED");
    assert.equal(program(spawned).env.NEXUS_PROVIDER_CONFIG, own);
  } finally { t.cleanup(); }
});

// What the job alone holds: a vendor's native program has no permission model and no preload of NEXUS's. These lines stand
// in for one. The second half of the assertions records what is NOT held; a change that holds it must change them.
const NATIVE_LIKE = [
  "const fs = require('node:fs');",
  "const tried = (f) => { try { f(); return 'allowed'; } catch (e) { return e.code; } };",
  "let task = '';",
  "process.stdin.setEncoding('utf8').on('data', (d) => { task += d; }).on('end', async () => {",
  "  const [outside, inside, port] = process.argv.slice(1);",
  "  const reached = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), (e) => String(e.cause?.code));",
  "  console.log(JSON.stringify({ task, writeOutside: tried(() => fs.writeFileSync(outside + '.new', 'x')), writeInside: tried(() => fs.writeFileSync(inside + '/x', 'x')), readOutside: tried(() => fs.readFileSync(outside, 'utf8')), reached }));",
  "});",
].join("\n");

test("the job alone stops writes, and stops neither reading files nor reaching the network", { skip, timeout: 180_000 }, async () => {
  const t = tempDir("bound-");
  const other = createServer((_req, res) => res.end("reached"));
  await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
  const supervisor = new ProcessSupervisor();
  try {
    const inside = join(t.dir, "run");
    mkdirSync(inside);
    const secret = join(t.dir, "stands-for-nexus-data.txt");
    writeFileSync(secret, "synthetic secret");
    const inner: ProcessSpec = {
      executable: process.execPath, args: ["-e", NATIVE_LIKE, secret, inside, String((other.address() as { port: number }).port)],
      cwd: inside, env: baseEnv(inside), owner, kind: "tool", timeoutMs: 60_000, input: "the task",
    };
    const bounded = await providerBoundary({ limits: LIMITS, reportDir: join(t.dir, "reports"), required: true }).confine(inner);
    const result = await supervisor.start(bounded.spec).done;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      task: "the task", writeOutside: "EPERM", writeInside: "EPERM",
      // Not held. See the hand-back: this is why no native provider program may be run yet.
      readOutside: "allowed", reached: "reached",
    });
    assert.equal(bounded.applied().os, "windows-job");
    assert.equal(readFileSync(secret, "utf8"), "synthetic secret");
  } finally {
    await new Promise((done) => other.close(done));
    await runAll(() => supervisor.terminateAll(), t.cleanup);
  }
});

test("a run that NEXUS stops part way still records, once, what its program was run inside", { timeout: 60_000 }, async () => {
  const t = tempDir("bound-");
  try {
    const told: AppliedBoundary[] = [];
    const boundary = providerBoundary({ limits: LIMITS, reportDir: join(t.dir, "reports"), compiler: join(t.dir, "no-compiler.exe"), dir: join(t.dir, "helper") });
    const { report } = await run(t.dir, { boundary, onBoundary: (a) => told.push(a) }, "foreign");
    assert.equal(report.code, "UNMEDIATED_TOOL");
    assert.deepEqual(told.map((a) => a.os), ["none"]);
  } finally { await t.cleanup(); }
});
