// The isolation layer as the execution path uses it (NEXUS-06): real sessions, real programs under the job backend, the
// usage kept with each record, limits, fail-closed refusal, the folder labels after the run, and nothing left behind.
import { spawn } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import type { BrowserLauncher, BrowserSession } from "../../src/execution/types.ts";
import { DEFAULT_LIMITS, combineLimits, writeLimitSetting } from "../../src/isolation/limits.ts";
import { buildJobhost, jobSpec, readJobReport } from "../../src/isolation/jobhost.ts";
import { nodePermissionBackend } from "../../src/isolation/node-backend.ts";
import type { ResourcePolicy } from "../../src/isolation/types.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { runHooks } from "../../src/workspace/limits.ts";
import { answer } from "../../testkit/rig.ts";
import { SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { AGENTS } from "../../testkit/world.ts";
import { isAlive, owner, setup, until } from "../execution/helpers.ts";

const skip = process.platform === "win32" ? false : "Windows only";

const FILES = {
  "package.json": `{"type":"module"}`,
  "hello.js": `console.log("pid " + process.pid);`,
  "hog.js": `const hold = []; for (let i = 0; i < 128; i++) hold.push(Buffer.alloc(8 * 1024 * 1024, 1)); console.log("held it all");`,
  "forever.js": `console.log("pid " + process.pid); setInterval(() => {}, 1000);`,
  "loud.js": `setInterval(() => process.stdout.write("x".repeat(4096)), 2);`,
  "fill.js": `import { writeFileSync } from "node:fs"; let i = 0; setInterval(() => writeFileSync("fill" + i++, Buffer.alloc(524288)), 20);`,
  "write.js": `import { writeFileSync } from "node:fs"; writeFileSync("made-by-program.txt", "x"); console.log("written");`,
  "server.js": `import { createServer } from "node:http"; const s = createServer((q, r) => r.end("pid " + process.pid)); s.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + s.address().port + "/"));`,
  "call.js": `try { console.log(await (await fetch(process.argv[2])).text()); } catch (e) { console.log("refused " + e.cause.code); }`,
  "ok.test.js": `import { test } from "node:test"; test("runs", () => {});`,
};

function project(options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  return { ...s, ws: s.host.createWorkspace("P1", FILES) };
}
const limited = (extra: Partial<ResourcePolicy>) => () => combineLimits(extra);
const processRecords = (s: ReturnType<typeof project>) => s.host.records({ kind: "process" });

test("programs of a session run under the job backend, and each record keeps what was used and enforced", { skip, timeout: 120_000 }, async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "hello.js" });
  assert.equal(result.outcome, "succeeded", result.stderr);
  const record = processRecords(s)[0]!;
  assert.equal(record.pid, Number(result.stdout.trim().slice(4)), "the record holds the program's id, not the helper's");
  assert.equal(record.usage?.backend, "windows-job");
  assert.equal(record.usage?.enforces.memory, "os");
  assert.equal(record.usage?.enforces.network, "application");
  assert.equal(record.usage?.limits.memoryMb, DEFAULT_LIMITS.memoryMb);
  assert.ok(record.usage!.peakMemoryMb! > 1 && record.usage!.cpuMs! >= 0 && record.usage!.wallMs > 0 && record.usage!.outputBytes > 0);
  const tests = await session.run({ tool: "node-test", files: ["ok.test.js"] });
  assert.equal(tests.outcome, "succeeded", tests.stdout + tests.stderr);
  await s.cleanup();
});

test("each limit ends a real program and is recorded as what ended it", { skip, timeout: 180_000 }, async () => {
  for (const [script, extra, endedBy, outcome] of [
    ["hog.js", { memoryMb: 192 }, "memory", "failed"],
    ["loud.js", { outputBytes: 100_000 }, "output", "failed"],
    ["fill.js", { diskMb: 3 }, "disk", "failed"],
    ["forever.js", { durationMs: 1500 }, "duration", "timeout"],
  ] as const) {
    const s = project({ limits: limited(extra) });
    const session = await s.host.openSession(owner());
    const result = await session.run({ tool: "node-script", script });
    assert.equal(result.outcome, outcome, `${script}: ${result.stderr.slice(0, 300)}`);
    const record = processRecords(s)[0]!;
    assert.equal(record.usage?.endedBy, endedBy, script);
    await until(() => !isAlive(record.pid!), 5000);
    await s.cleanup();
  }
});

test("limits are taken per owner: the assignment's stricter value applies", { skip, timeout: 60_000 }, async () => {
  const s = project({ limits: (o) => combineLimits({}, o.assignmentId === "A-1" ? { durationMs: 700 } : {}) });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "forever.js" });
  assert.equal(result.outcome, "timeout");
  assert.ok(result.durationMs < 5000);
  await s.cleanup();
});

test("a run's own server can be called by its later programs; another run's server and NEXUS cannot", { skip, timeout: 120_000 }, async () => {
  let reserved: number[] = [];
  const s = project({ reservedPorts: () => reserved });
  s.host.createWorkspace("P2", FILES);
  const mine = await s.host.openSession(owner());
  const theirs = await s.host.openSession(owner("P2"));
  const own = await mine.startServer({ script: "server.js" });
  const other = await theirs.startServer({ script: "server.js" });
  const call = async (url: string): Promise<string> => (await mine.run({ tool: "node-script", script: "call.js", args: [url] })).stdout.trim();
  const serverRecord = s.host.records({ kind: "process", projectId: "P1" })[0]!;
  assert.equal(await call(own.origin), `pid ${serverRecord.pid}`, "the recorded id is the server's own");
  assert.equal(await call(other.origin), "refused EACCES");
  reserved = [Number(new URL(own.origin).port)];
  assert.equal(await call(own.origin), "refused EACCES", "a reserved port stays refused");
  await s.cleanup();
});

test("when the operating system cannot give what the policy demands, nothing runs", { skip, timeout: 60_000 }, async () => {
  const s = project({ backends: [nodePermissionBackend()] });
  const session = await s.host.openSession(owner());
  await assert.rejects(session.run({ tool: "node-script", script: "write.js" }), { code: "ISOLATION_UNAVAILABLE" });
  await assert.rejects(session.startServer({ script: "server.js" }), { code: "ISOLATION_UNAVAILABLE" });
  assert.equal(session.listFiles().includes("made-by-program.txt"), false);
  assert.equal(s.host.records({ kind: "refusal" }).filter((r) => r.outcome === "ISOLATION_UNAVAILABLE").length, 2);
  assert.equal(processRecords(s).filter((r) => r.outcome === "running").length, 0);
  await s.cleanup();
});

/** Whether a low-integrity program that no permission model holds back can write into `folder`. */
async function lowCanWrite(dir: string, target: string): Promise<boolean> {
  const sup = new ProcessSupervisor();
  const built = await buildJobhost(sup);
  assert.ok(built.ok);
  const report = join(dir, "low.json");
  const inner = { executable: process.execPath, args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'x')", target], cwd: dir, env: baseEnv(dir), owner: owner(), kind: "tool" as const, timeoutMs: 30_000 };
  const result = await sup.start(jobSpec(built.exe, inner, { memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 30_000, token: "restricted-low", writable: [], reportPath: report })).done;
  assert.equal(readJobReport(report)?.integrity, "low");
  return result.exitCode === 0;
}

test("the workspace is open to low-integrity programs only while a session is writing with it", { skip, timeout: 120_000 }, async () => {
  const s = project();
  const probe = join(s.ws, "probe.txt");
  assert.equal(await lowCanWrite(s.dir, probe), false, "before any run");
  const one = await s.host.openSession(owner());
  const two = await s.host.openSession(owner("P1", "implementer", "RUN-second"));
  for (const session of [one, two]) assert.equal((await session.run({ tool: "node-script", script: "write.js" })).outcome, "succeeded");
  assert.equal(await lowCanWrite(s.dir, probe), true, "while the sessions are open");
  await one.close();
  assert.equal(await lowCanWrite(s.dir, probe), true, "one session still writes");
  await two.close();
  assert.equal(await lowCanWrite(s.dir, probe), false, "after the last one");
  assert.equal(await lowCanWrite(s.dir, join(s.ws, "made-by-program.txt")), false, "what the program made is closed too");
  const review = await s.host.openSession(owner("P1", "reviewer"));
  await review.run({ tool: "node-test", files: ["ok.test.js"] });
  assert.equal(await lowCanWrite(s.dir, join(review.root, "probe.txt")), false, "a reviewer's copy is never opened");
  assert.equal(await lowCanWrite(s.dir, probe), false, "nor the workspace for a reviewer");
  await s.cleanup();
});

test("a session closed while a program runs leaves no process of the program or the helper", { skip, timeout: 60_000 }, async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const command = session.run({ tool: "node-script", script: "forever.js" });
  const server = await session.startServer({ script: "server.js" });
  await until(() => processRecords(s).length === 2 && processRecords(s).every((r) => r.pid !== null));
  await new Promise((r) => setTimeout(r, 300));
  const pids = processRecords(s).map((r) => r.pid!);
  await session.close();
  assert.equal((await command).outcome, "cancelled");
  assert.deepEqual(pids.filter(isAlive), []);
  await assert.rejects(fetch(server.origin));
  await s.cleanup();
});

test("after NEXUS is killed the program is gone, the record says under what it ran, and recovery closes the workspace", { skip, timeout: 120_000 }, async () => {
  const s = project();
  const probe = join(s.ws, "probe.txt");
  await s.host.close();
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "crash-host.ts"), s.root], { stdio: ["ignore", "pipe", "inherit"] });
  let said = "";
  child.stdout.on("data", (d) => { said += String(d); });
  try { await until(() => /PROGRAM \d+\n/.test(said), 30_000); }
  catch (e) { child.kill("SIGKILL"); throw e; }
  const pid = Number(/PROGRAM (\d+)/.exec(said)![1]);
  assert.equal(isAlive(pid), true);
  const gone = new Promise((done) => child.once("exit", done));
  child.kill("SIGKILL"); // the process this test started, and nothing else
  await gone;
  await until(() => !isAlive(pid));
  assert.equal(await lowCanWrite(s.dir, probe), true, "the dead NEXUS could not close its workspace");

  const revived = s.open();
  // The helper usually dies with NEXUS, having reported the program's id only. Under load it can see NEXUS die first and
  // report what it measured: what recovery records has to be that report, and nothing when it holds no figures.
  await new Promise((done) => setTimeout(done, 500));
  const seen = readJobReport(join(s.root, "runs", "RUN-crash", "control", `${revived.records({ kind: "process" })[0]!.id}.json`))!;
  const report = revived.recover();
  assert.ok(report.interrupted.length >= 2);
  const record = revived.records({ kind: "process" })[0]!;
  assert.equal(record.outcome, "interrupted");
  assert.equal(record.pid, pid);
  assert.equal(record.usage?.backend, "windows-job");
  assert.equal(record.usage?.peakMemoryMb, seen.peakMemoryBytes > 0 ? Math.round(seen.peakMemoryBytes / 1048576) : undefined, "what was not measured is not reported as nothing");
  await revived.close();
  assert.equal(await lowCanWrite(s.dir, probe), false, "recovery closed it");
  await s.cleanup();
});

test("sessions and projects at once, and browsers across sessions, are limited", { timeout: 60_000 }, async () => {
  const launchBrowser: BrowserLauncher = async () => ({ version: "fake", close: async () => undefined }) as unknown as BrowserSession;
  const s = setup({ limits: limited({ concurrentProjects: 1, concurrentAgents: 2, browserInstances: 1 }), launchBrowser });
  s.host.createWorkspace("P1", FILES);
  s.host.createWorkspace("P2", FILES);
  const one = await s.host.openSession(owner());
  await assert.rejects(s.host.openSession(owner("P2")), { code: "LIMIT_REACHED", message: /projects/ });
  const two = await s.host.openSession(owner("P1", "reviewer"));
  await assert.rejects(s.host.openSession(owner("P1", "architect")), { code: "LIMIT_REACHED", message: /agents/ });
  await one.openBrowser();
  await assert.rejects(two.openBrowser(), { code: "LIMIT_REACHED", message: /browser/ });
  await one.close();
  await two.openBrowser();
  await s.cleanup();
});

test("the engine's admission applies the turn and correction limits, stricter than the project's own", async () => {
  const t = tempDir("admit-");
  const db = openDb(join(t.dir, "nexus.db"));
  const engine = new Engine({
    db, authenticator: new SyntheticAuthenticator(), hooks: runHooks(db),
    agents: [new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), new SimulatedReviewer(AGENTS.reviewer)],
  });
  const project = (id: string) => {
    engine.registerProject({ id, name: id, workspaceRoot: `C:/synthetic/${id}` });
    engine.freezeRequirements(id, [{ id: "R-1", text: "It works." }]);
    const assignment = engine.createAssignment(id, { title: "x", agents: AGENTS }).id;
    engine.start(id, assignment);
    return assignment;
  };
  writeLimitSetting(db, { projectId: "P1" }, { agentTurns: 1 });
  const a = project("P1");
  assert.equal((await engine.step("P1", a)).ran, true);
  answer(engine, "P1", a);
  const refused = await engine.step("P1", a);
  assert.equal(refused.ran, false);
  assert.match(refused.deferred!.reason, /turn limit/);
  assert.equal(refused.deferred!.retryable, false);

  writeLimitSetting(db, { projectId: "P2" }, { correctionCycles: 0 });
  const hooks = runHooks(db);
  const b = project("P2");
  db.prepare("UPDATE assignments SET correction_cycle=1 WHERE project_id='P2' AND id=?").run(b);
  const admission = hooks.admit!({ projectId: "P2", assignmentId: b, role: "implementer", step: "CORRECTION" });
  assert.deepEqual([admission.ok, !admission.ok && /correction/.test(admission.reason)], [false, true]);
  assert.equal(hooks.admit!({ projectId: "P2", assignmentId: b, role: "architect", step: "ARCHITECTURE_ASSESSMENT" }).ok, true);
  db.close();
  t.cleanup();
});
