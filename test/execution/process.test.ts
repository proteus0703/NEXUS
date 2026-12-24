// The process supervisor, against real local processes (small Node one-liners). Nothing here leaves this machine.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_INPUT_BYTES, ProcessSupervisor, baseEnv, type ProcessSpec } from "../../src/execution/process.ts";
import { tempDir } from "../../testkit/tmp.ts";

const owner = (projectId = "P1", runId = "R1") => ({ projectId, assignmentId: "A-1", runId, role: "implementer" as const });
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

function setup(limits: { maxPerProject?: number; maxTotal?: number } = {}) {
  const t = tempDir("proc-");
  const sup = new ProcessSupervisor(limits);
  const spec = (code: string, extra: Partial<ProcessSpec> = {}): ProcessSpec => ({
    executable: process.execPath, args: ["-e", code], cwd: t.dir, env: baseEnv(t.dir), owner: owner(), kind: "command", timeoutMs: 20_000, ...extra,
  });
  return { sup, spec, dir: t.dir, cleanup: () => runAll(() => sup.terminateAll(), t.cleanup) };
}
const FOREVER = "setInterval(() => {}, 1000)";

test("a finished command reports its exit code and both output streams", async () => {
  const s = setup();
  const r = await s.sup.start(s.spec("console.log('out'); console.error('err'); process.exit(3)")).done;
  assert.equal(r.outcome, "exited");
  assert.equal(r.exitCode, 3);
  assert.equal(r.stdout.trim(), "out");
  assert.equal(r.stderr.trim(), "err");
  assert.equal(s.sup.list().length, 0, "nothing stays registered");
  await s.cleanup();
});

test("the child gets only the environment it is given", async () => {
  process.env.NEXUS_TEST_PARENT_ONLY = "parent-value";
  const s = setup();
  const r = await s.sup.start(s.spec("console.log(String(process.env.NEXUS_TEST_PARENT_ONLY), String(process.env.APPDATA))")).done;
  delete process.env.NEXUS_TEST_PARENT_ONLY;
  const [inherited, appData] = r.stdout.trim().split(" ");
  assert.equal(inherited, "undefined");
  assert.ok(appData === "undefined" || appData?.startsWith(s.dir), `user profile folders are redirected, got ${appData}`);
  await s.cleanup();
});

test("output beyond the cap is dropped and marked, keeping the end", async () => {
  const s = setup();
  const r = await s.sup.start(s.spec("process.stdout.write('a'.repeat(5000) + 'THE-END')", { maxOutputBytes: 100 })).done;
  assert.equal(r.truncated, true);
  assert.ok(r.stdout.length <= 100);
  assert.ok(r.stdout.endsWith("THE-END"));
  await s.cleanup();
});

test("a process that runs too long is killed and reported as a timeout", async () => {
  const s = setup();
  const h = s.sup.start(s.spec(FOREVER, { timeoutMs: 300 }));
  const pid = h.pid;
  const r = await h.done;
  assert.equal(r.outcome, "timeout");
  assert.equal(isAlive(pid), false);
  await s.cleanup();
});

test("aborting the signal kills the process; an already aborted signal starts nothing", async () => {
  const s = setup();
  const c = new AbortController();
  const h = s.sup.start(s.spec(FOREVER, { signal: c.signal }));
  c.abort();
  assert.equal((await h.done).outcome, "cancelled");
  assert.equal(isAlive(h.pid), false);
  assert.throws(() => s.sup.start(s.spec(FOREVER, { signal: c.signal })), { code: "EXECUTION_CANCELLED" });
  await s.cleanup();
});

test("terminate() ends one project's processes and leaves the other project running", async () => {
  const s = setup();
  const a = s.sup.start(s.spec(FOREVER, { owner: owner("P1", "R1"), timeoutMs: null }));
  const b = s.sup.start(s.spec(FOREVER, { owner: owner("P2", "R2"), timeoutMs: null }));
  assert.equal(await s.sup.terminate({ projectId: "P1" }), 1);
  assert.equal((await a.done).outcome, "terminated");
  assert.equal(isAlive(b.pid), true);
  assert.deepEqual(s.sup.list().map((p) => p.owner.projectId), ["P2"]);
  assert.equal(await s.sup.terminateAll(), 1);
  assert.equal(isAlive(b.pid), false);
  await s.cleanup();
});

test("terminating a process also ends the children it started", async () => {
  const s = setup();
  const parent = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(FOREVER)}], { stdio: "ignore", detached: true }); console.log(c.pid); ${FOREVER}`;
  const h = s.sup.start(s.spec(parent, { timeoutMs: null }));
  let pid = 0;
  for (let i = 0; i < 200 && !pid; i++) { pid = Number(h.output().stdout.trim()) || 0; if (!pid) await new Promise((r) => setTimeout(r, 25)); }
  assert.ok(pid > 0 && isAlive(pid), "the grandchild is running");
  await h.terminate("test");
  for (let i = 0; i < 100 && isAlive(pid); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(isAlive(pid), false);
  await s.cleanup();
});

test("limits are per project and overall, and a refused start leaves no process", async () => {
  const s = setup({ maxPerProject: 1, maxTotal: 2 });
  s.sup.start(s.spec(FOREVER, { owner: owner("P1") }));
  assert.throws(() => s.sup.start(s.spec(FOREVER, { owner: owner("P1") })), { code: "LIMIT_REACHED" });
  s.sup.start(s.spec(FOREVER, { owner: owner("P2") }));
  assert.throws(() => s.sup.start(s.spec(FOREVER, { owner: owner("P3") })), { code: "LIMIT_REACHED" });
  assert.equal(s.sup.list().length, 2);
  await s.cleanup();
});

test("an executable that does not exist is reported, not thrown later", async () => {
  const s = setup();
  const r = await s.sup.start(s.spec("", { executable: `${s.dir}/no-such-program.exe` })).done;
  assert.equal(r.outcome, "spawn-failed");
  assert.equal(s.sup.list().length, 0);
  await s.cleanup();
});

test("extra pipes carry data both ways", async () => {
  const s = setup();
  const echo = `const fs = require("node:fs"); const i = fs.createReadStream(null, { fd: 3 }); const o = fs.createWriteStream(null, { fd: 4 }); i.once("data", (d) => { o.end("echo:" + d, () => process.exit(0)); });`;
  const h = s.sup.start(s.spec(echo, { pipes: true }));
  let got = "";
  h.fromChild!.on("data", (d) => { got += String(d); });
  h.toChild!.write("ping");
  h.toChild!.end();
  const r = await h.done;
  assert.equal(r.outcome, "exited", "the child ended by itself, not by the time limit");
  assert.equal(got, "echo:ping");
  await s.cleanup();
});

test("observers see every start and end, with the outcome", async () => {
  const t = tempDir("proc-");
  const seen: string[] = [];
  const sup = new ProcessSupervisor({ onStart: (p) => seen.push(`start ${p.kind} ${p.owner.projectId}`), onEnd: (p, r) => seen.push(`end ${p.kind} ${r.outcome}`) });
  await sup.start({ executable: process.execPath, args: ["-e", ""], cwd: t.dir, env: baseEnv(t.dir), owner: owner(), kind: "tool", timeoutMs: 20_000 }).done;
  assert.deepEqual(seen, ["start tool P1", "end tool exited"]);
  t.cleanup();
});

test("an end-of-process observer that fails does not leave the caller waiting", { timeout: 30_000 }, async () => {
  const t = tempDir("proc-");
  const sup = new ProcessSupervisor({ onEnd: () => { throw new Error("the record is closed"); } });
  const handle = sup.start({ executable: process.execPath, args: ["-e", FOREVER], cwd: t.dir, env: baseEnv(t.dir), owner: owner(), kind: "tool", timeoutMs: 20_000 });
  assert.equal((await handle.terminate("over")).outcome, "terminated");
  assert.deepEqual(sup.list(), []);
  t.cleanup();
});

// NEXUS-08: a program can be given its work on standard input, so that none of it is on a command line.
const READ_ALL = "let n = 0, last = ''; process.stdin.setEncoding('utf8').on('data', (d) => { n += d.length; last = (last + d).slice(-8); }); process.stdin.on('end', () => { console.log(`${n} ${last}`); });";

test("a program is given its input on standard input, which is then closed", async () => {
  const s = setup();
  const handle = s.sup.start(s.spec(READ_ALL, { input: "the whole task, ENDMARK!" }));
  const r = await handle.done;
  assert.deepEqual([r.outcome, r.exitCode, r.stdout.trim()], ["exited", 0, "24 ENDMARK!"]);
  await s.cleanup();
});

test("without input a program's standard input is empty and already ended", async () => {
  const s = setup();
  const r = await s.sup.start(s.spec(READ_ALL)).done;
  assert.deepEqual([r.outcome, r.exitCode, r.stdout.trim()], ["exited", 0, "0"]);
  await s.cleanup();
});

test("an input far larger than a pipe's buffer arrives whole", async () => {
  const s = setup();
  const r = await s.sup.start(s.spec(READ_ALL, { input: `${"a".repeat(3 * 1024 * 1024)}ENDMARK!` })).done;
  assert.equal(r.stdout.trim(), `${3 * 1024 * 1024 + 8} ENDMARK!`);
  await s.cleanup();
});

test("a program that ends without reading its input disturbs nothing", async () => {
  const s = setup();
  const failures: Error[] = [];
  const seen = (e: Error): void => { failures.push(e); };
  process.on("uncaughtException", seen);
  try {
    const r = await s.sup.start(s.spec("process.exit(0)", { input: "a".repeat(4 * 1024 * 1024) })).done;
    assert.deepEqual([r.outcome, r.exitCode], ["exited", 0]);
    const stopped = s.sup.start(s.spec(FOREVER, { input: "a".repeat(4 * 1024 * 1024) }));
    assert.equal((await stopped.terminate("not wanted")).outcome, "terminated");
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.deepEqual(failures, []);
  } finally { process.removeListener("uncaughtException", seen); }
  await s.cleanup();
});

test("an input past the bound is refused, and nothing is started", async () => {
  const s = setup();
  assert.throws(() => s.sup.start(s.spec(READ_ALL, { input: "a".repeat(MAX_INPUT_BYTES + 1) })), (e: unknown) => (e as { code?: string }).code === "LIMIT_REACHED");
  assert.equal(s.sup.list().length, 0);
  await s.cleanup();
});

// NEXUS-08 review C (RC-2): a program that fills a pipe as fast as NEXUS empties it cannot keep NEXUS's other work waiting.
test("NEXUS's other work has a turn between one piece of a program's output and the next", async () => {
  const s = setup();
  const handle = s.sup.start(s.spec(`const block = "x".repeat(65536); const go = () => { while (process.stdout.write(block)) {} process.stdout.once("drain", go); }; go(); setInterval(() => {}, 1000);`));
  let turns = 0, on = true;
  const count = (): void => { turns++; if (on) setImmediate(count); };
  setImmediate(count);
  let pieces = 0, without = 0, last = -1;
  handle.onOutput(() => {
    pieces++;
    if (turns === last) without++;
    last = turns;
    for (const until = performance.now() + 2; performance.now() < until;) { /* NEXUS is busy with this piece; the program writes on */ }
    // Ended from here and not by a timer: without turns there are none.
    if (pieces === 200) void handle.terminate("seen enough");
  });
  await handle.done;
  on = false;
  assert.ok(pieces >= 200, `${pieces} pieces`);
  assert.equal(without, 0, `${without} of ${pieces} pieces came with no turn since the one before`);
  await s.cleanup();
});
