// The flags every agent process runs under, against real processes on this machine. The permission model of Node 24.12 has
// gaps (node:sqlite, V8 flags, trace events, attaching a debugger to another process); these tests hold them closed.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxArgs } from "../../src/execution/sandbox.ts";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import { tempDir } from "../../testkit/tmp.ts";

const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "reviewer" as const };

function setup() {
  const t = tempDir("sbx-");
  const root = join(t.dir, "alpha"), sibling = join(t.dir, "alpha2"), home = join(t.dir, "home");
  for (const d of [root, sibling, home]) mkdirSync(d);
  writeFileSync(join(root, "keep.txt"), "ORIGINAL");
  writeFileSync(join(sibling, "secret.txt"), "SECRET");
  const sup = new ProcessSupervisor();
  const env = baseEnv(home);
  const start = (args: string[]) => sup.start({ executable: process.execPath, args, cwd: root, env, owner, kind: "command", timeoutMs: 30_000 });
  /** Runs `code` as a CommonJS script inside the sandbox. It reports one JSON object. */
  const probe = async (code: string, extra: string[] = [], write: string[] = []): Promise<Record<string, string>> => {
    writeFileSync(join(root, "probe.cjs"), `
const out = {};
const attempt = async (name, fn) => { try { await fn(); out[name] = "ran"; } catch (e) { out[name] = e.code ?? e.message; } };
(async () => { ${code}; console.log("RESULT " + JSON.stringify(out)); })();
`);
    const r = await start([...sandboxArgs({ read: [root, home], write: [home, ...write] }), join(root, "probe.cjs"), ...extra]).done;
    const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
    assert.ok(line, `the probe did not report: ${r.outcome} ${r.exitCode} ${r.stderr.slice(0, 800)}`);
    return JSON.parse(line.slice(7)) as Record<string, string>;
  };
  return { dir: t.dir, root, sibling, home, sup, start, probe, cleanup: () => runAll(() => sup.terminateAll(), t.cleanup) };
}

test("only the named folders are readable and writable; no child process, worker or link", async () => {
  const s = setup();
  const r = await s.probe(`
    const fs = require("node:fs");
    await attempt("readOwn", () => fs.readFileSync("keep.txt"));
    await attempt("readSibling", () => fs.readFileSync("../alpha2/secret.txt"));
    await attempt("writeOwn", () => fs.writeFileSync("keep.txt", "changed"));
    await attempt("writeHome", () => fs.writeFileSync(process.env.TEMP + "/t.txt", "x"));
    await attempt("writeSibling", () => fs.writeFileSync("../alpha2/new.txt", "x"));
    await attempt("spawn", () => require("node:child_process").spawnSync(process.execPath, ["-v"]));
    await attempt("worker", () => new (require("node:worker_threads").Worker)("1", { eval: true }));
    await attempt("hardLink", () => fs.linkSync("keep.txt", process.env.TEMP + "/hard"));
    await attempt("junction", () => fs.symlinkSync(process.cwd(), process.env.TEMP + "/j", "junction"));
    await attempt("addon", () => process.dlopen({ exports: {} }, "x.node"));
  `);
  assert.equal(r.readOwn, "ran");
  assert.equal(r.writeHome, "ran");
  for (const k of ["readSibling", "writeOwn", "writeSibling", "spawn", "worker", "hardLink", "junction"]) assert.equal(r[k], "ERR_ACCESS_DENIED", k);
  assert.notEqual(r.addon, "ran");
  assert.equal(readFileSync(join(s.root, "keep.txt"), "utf8"), "ORIGINAL");
  await s.cleanup();
});

test("a write folder is writable and only that one", async () => {
  const s = setup();
  const r = await s.probe(`
    const fs = require("node:fs");
    await attempt("writeOwn", () => fs.writeFileSync("keep.txt", "changed"));
    await attempt("writeSibling", () => fs.writeFileSync("../alpha2/new.txt", "x"));
  `, [], [s.root]);
  assert.equal(r.writeOwn, "ran");
  assert.equal(r.writeSibling, "ERR_ACCESS_DENIED");
  await s.cleanup();
});

test("node:sqlite, which ignores the permission model, cannot be loaded", async () => {
  const s = setup();
  const r = await s.probe(`
    await attempt("require", () => { const { DatabaseSync } = require("node:sqlite"); new DatabaseSync("../alpha2/made.db").exec("create table t(x)"); });
    await attempt("import", async () => { await import("node:sqlite"); });
    await attempt("builtin", () => { if (process.getBuiltinModule("node:sqlite")) return; throw new Error("absent"); });
  `);
  assert.notEqual(r.require, "ran");
  assert.notEqual(r.import, "ran");
  assert.notEqual(r.builtin, "ran");
  assert.equal(existsSync(join(s.sibling, "made.db")), false);
  await s.cleanup();
});

test("no V8 flag or heap snapshot setting can be used to write files past the permission model", async () => {
  const s = setup();
  const r = await s.probe(`
    const v8 = require("node:v8");
    const target = require("node:path").join(__dirname, "..", "alpha2", "code.asm");
    await attempt("flags", () => { v8.setFlagsFromString("--redirect-code-traces-to=" + target); v8.setFlagsFromString("--redirect-code-traces"); v8.setFlagsFromString("--trace-turbo"); });
    await attempt("flagsEsm", async () => { (await import("node:v8")).setFlagsFromString("--trace-turbo"); });
    await attempt("heapLimit", () => v8.setHeapSnapshotNearHeapLimit(1));
    const f = new Function("a", "return a + 1"); for (let i = 0; i < 200000; i++) f(i);
  `);
  assert.equal(r.flags, "ERR_ACCESS_DENIED");
  assert.equal(r.flagsEsm, "ERR_ACCESS_DENIED");
  assert.equal(r.heapLimit, "ERR_ACCESS_DENIED");
  assert.deepEqual(readdirSync(s.sibling), ["secret.txt"]);
  assert.deepEqual(readdirSync(s.root).sort(), ["keep.txt", "probe.cjs"]);
  await s.cleanup();
});

test("trace events, which write into the working folder whatever the permissions, cannot be enabled", async () => {
  const s = setup();
  const r = await s.probe(`
    await attempt("trace", () => { const t = require("node:trace_events").createTracing({ categories: ["node.perf"] }); t.enable(); require("node:perf_hooks").performance.mark("x"); t.disable(); });
    await attempt("traceEsm", async () => { (await import("node:trace_events")).createTracing({ categories: ["node.perf"] }); });
  `);
  assert.equal(r.trace, "ERR_ACCESS_DENIED");
  assert.equal(r.traceEsm, "ERR_ACCESS_DENIED");
  assert.deepEqual(readdirSync(s.root).sort(), ["keep.txt", "probe.cjs"]);
  await s.cleanup();
});

test("it cannot attach a debugger to, signal or lower the priority of another process", async () => {
  const s = setup();
  // A process this test starts itself stands in for NEXUS or anything else of the user's.
  const target = s.sup.start({ executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000); console.log('up')"], cwd: s.dir, env: baseEnv(s.home), owner: { ...owner, runId: "T" }, kind: "tool", timeoutMs: 30_000 });
  for (let i = 0; i < 200 && !target.output().stdout.includes("up"); i++) await new Promise((r) => setTimeout(r, 25));
  const r = await s.probe(`
    const pid = Number(process.argv[2]);
    await attempt("debug", () => process._debugProcess(pid));
    await attempt("kill", () => process.kill(pid));
    await attempt("rawKill", () => process._kill(pid, 15));
    await attempt("priority", () => require("node:os").setPriority(pid, 19));
    await attempt("report", () => process.report.writeReport());
    await new Promise((r) => setTimeout(r, 500));
  `, [String(target.pid)]);
  assert.equal(r.debug, "ERR_ACCESS_DENIED");
  assert.equal(r.kill, "ERR_ACCESS_DENIED");
  assert.notEqual(r.rawKill, "ran");
  assert.equal(r.priority, "ERR_ACCESS_DENIED");
  assert.notEqual(r.report, "ran");
  assert.equal(s.sup.list({ runId: "T" }).length, 1, "the other process is still running");
  assert.doesNotMatch(target.output().stderr, /Debugger listening/);
  await s.cleanup();
});

test("a sandboxed process does not itself accept a debugger", async () => {
  const s = setup();
  writeFileSync(join(s.root, "wait.cjs"), "console.log('up'); setTimeout(() => {}, 20000);");
  const h = s.start([...sandboxArgs({ read: [s.root, s.home], write: [s.home] }), join(s.root, "wait.cjs")]);
  for (let i = 0; i < 200 && !h.output().stdout.includes("up"); i++) await new Promise((r) => setTimeout(r, 25));
  const attacker = await s.start(["-e", `try { process._debugProcess(${h.pid}); } catch {}`]).done;
  assert.equal(attacker.outcome, "exited");
  await new Promise((r) => setTimeout(r, 500));
  assert.doesNotMatch(h.output().stderr, /Debugger listening/);
  await s.cleanup();
});

test("the same guard is in place under the test runner", async () => {
  const s = setup();
  writeFileSync(join(s.root, "g.test.cjs"), `
    const { test } = require("node:test"); const assert = require("node:assert/strict");
    test("guarded", () => { assert.throws(() => require("node:v8").setFlagsFromString("--trace-turbo"), { code: "ERR_ACCESS_DENIED" }); assert.throws(() => require("node:sqlite")); });
  `);
  const r = await s.start([...sandboxArgs({ read: [s.root, s.home], write: [s.home] }), "--test", "--test-isolation=none", "./g.test.cjs"]).done;
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /pass 1/);
  await s.cleanup();
});

test("folders whose name the permission flags would read as a pattern or a list are refused", () => {
  assert.throws(() => sandboxArgs({ read: ["E:\\a*b"], write: [] }), { code: "WORKSPACE_REFUSED" });
  assert.throws(() => sandboxArgs({ read: ["E:\\a"], write: ["E:\\a,b"] }), { code: "WORKSPACE_REFUSED" });
});
