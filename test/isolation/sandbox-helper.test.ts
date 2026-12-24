// The native sandbox helper (NEXUS-07), as far as it may be tried without the owner's approval: it builds, its looks
// change nothing, the plain job host holds none of it, and the real host refuses every change. NOTHING here makes or
// removes a profile or changes an access list; its launch and remove are never run, and stay unverified.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProcessSupervisor, baseEnv, type ProcessResult, type ProcessSpec } from "../../src/execution/process.ts";
import { detectHostRights, type HostRights } from "../../src/host/elevation.ts";
import type { FolderAccess } from "../../src/host/folder-access.ts";
import { readActivation } from "../../src/isolation/activation.ts";
import { buildJobhost, jobSpec, readJobReport, type JobSettings } from "../../src/isolation/jobhost.ts";
import { SANDBOX_SOURCE, windowsSandboxHost } from "../../src/isolation/sandbox-host.ts";
import { tempDir } from "../../testkit/tmp.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };
const supervisor = new ProcessSupervisor();
const work = tempDir("box-helper-");
after(async () => { await supervisor.terminateAll(); work.cleanup(); });

let plainBuild: Promise<string> | undefined;
const plain = (): Promise<string> => (plainBuild ??= buildJobhost(supervisor, { dir: join(work.dir, "plain") }).then((b) => {
  assert.ok(b.ok, b.ok ? "" : b.reason);
  return (b as { exe: string }).exe;
}));

let n = 0;
async function underJob(exe: string, script: string, extra: Partial<JobSettings>): Promise<{ result: ProcessResult; report: string }> {
  const dir = join(work.dir, `t${++n}`);
  mkdirSync(dir);
  const report = join(dir, "report.json");
  const inner: ProcessSpec = { executable: process.execPath, args: ["-e", script], cwd: dir, env: baseEnv(dir), owner, kind: "command", timeoutMs: 30_000 };
  const settings: JobSettings = { memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 30_000, token: "inherited", writable: [], reportPath: report, ...extra };
  return { result: await supervisor.start(jobSpec(exe, inner, settings)).done, report };
}

test("a trial says whether the program reached the helper's loopback listener", { skip, timeout: 120_000 }, async () => {
  const connects = `const net = require("node:net"); const s = net.connect(Number(process.env.NEXUS_PROBE_PORT), "127.0.0.1", () => { console.log("connected"); s.destroy(); });`;
  const reached = await underJob(await plain(), connects, { trial: true });
  assert.equal(reached.result.exitCode, 0, reached.result.stderr);
  assert.match(reached.result.stdout, /connected/);
  assert.equal(readJobReport(reached.report)?.loopbackReached, true);
  const left = await underJob(await plain(), `console.log(Number(process.env.NEXUS_PROBE_PORT) > 0 ? "told" : "not told")`, { trial: true });
  assert.match(left.result.stdout, /^told/);
  assert.equal(readJobReport(left.report)?.loopbackReached, false);
  const ordinary = await underJob(await plain(), `console.log(process.env.NEXUS_PROBE_PORT ?? "nothing")`, {});
  assert.match(ordinary.result.stdout, /^nothing/);
  assert.equal(readJobReport(ordinary.report)?.loopbackReached, undefined);
});

test("the plain job host makes no sandbox: asked to, it starts nothing", { skip, timeout: 120_000 }, async () => {
  const { result, report } = await underJob(await plain(), "console.log('ran')", { helperArgs: ["--sandbox", "launch", "--grant-read", work.dir], appContainer: "NEXUS.ffffffff.i.000000000000000000000000" });
  assert.equal(result.exitCode, 97, result.stderr);
  assert.match(readJobReport(report)?.error ?? "", /makes no sandbox/);
  assert.doesNotMatch(result.stdout, /ran/);
});

test("the sandbox helper builds, and its looks change nothing", { skip, timeout: 120_000 }, async () => {
  const built = await buildJobhost(supervisor, { dir: join(work.dir, "sandbox"), also: [SANDBOX_SOURCE] });
  assert.ok(built.ok, built.ok ? "" : built.reason);
  const look = async (...args: string[]): Promise<ProcessResult> =>
    supervisor.start({ executable: built.exe, args: ["--sandbox", ...args], cwd: dirname(built.exe), env: baseEnv(dirname(built.exe)), owner, kind: "tool", timeoutMs: 30_000 }).done;

  const one = await look("sid", "--name", "NEXUS.ffffffff.i.000000000000000000000000");
  const two = await look("sid", "--name", "NEXUS.ffffffff.i.000000000000000000000001");
  assert.equal(one.exitCode, 0, one.stderr);
  assert.match(one.stdout.trim(), /^S-1-15-2(-\d+){7}$/);
  assert.notEqual(one.stdout, two.stdout);
  // Windows gives one identity to every spelling of a name, so one read back in another case is still the same one.
  const spelled = async (name: string): Promise<string> => (await look("sid", "--name", name)).stdout.trim();
  assert.equal(await spelled("NEXUS.ffffffff.i.00000000000000000000000A".replace(/A$/, "a")), await spelled("NEXUS.ffffffff.i.00000000000000000000000a"));

  const registered = await look("registered", "--prefix", "NEXUS.ffffffff.");
  assert.equal(registered.exitCode, 0, registered.stderr);
  assert.deepEqual(JSON.parse(registered.stdout), [], "asking who is registered registers nobody");

  const system = await look("access", "--path", join(process.env.SystemRoot ?? "C:\\Windows", "System32", "kernel32.dll"));
  assert.equal(system.exitCode, 0, system.stderr);
  const entries = JSON.parse(system.stdout) as Array<{ sid: string; allow: boolean; read: boolean; write: boolean; execute: boolean; inheritOnly: boolean }>;
  const packages = entries.find((e) => e.sid === "S-1-15-2-1" && !e.inheritOnly);
  assert.deepEqual([packages?.allow, packages?.read, packages?.write, packages?.execute], [true, true, false, true]);
  const missing = await look("access", "--path", join(work.dir, "not-there"));
  assert.equal(missing.exitCode, 97);
});

test("the owner's verification script, without activation, says so and changes nothing", { skip, timeout: 120_000 }, async () => {
  const script = join(import.meta.dirname, "..", "..", "native", "sandbox-verify.mjs");
  const r = await supervisor.start({ executable: process.execPath, args: ["--disable-warning=ExperimentalWarning", script], cwd: work.dir, env: baseEnv(work.dir), owner, kind: "tool", timeoutMs: 60_000 }).done;
  assert.equal(r.exitCode, 1, r.stderr);
  assert.match(r.stdout, /^Windows AppContainer: approval-required \(verified: false\)/);
  assert.match(r.stdout, /Nothing on this computer has been changed/);
});

test("the real host lets no identity be made with administrator rights, or where others can change NEXUS's files", { skip, timeout: 120_000 }, async () => {
  const ordinary: HostRights = { state: "not-elevated", integrity: "medium" };
  const owned: FolderAccess = { state: "private", others: [] };
  const why = async (rights: HostRights, access: FolderAccess): Promise<string | null> =>
    windowsSandboxHost({ dir: join(work.dir, "gate"), rights: async () => rights, folderAccess: async () => access }).refusal!();
  assert.equal(await why(ordinary, owned), null);
  assert.match((await why({ state: "elevated", integrity: "high" }, owned)) ?? "", /administrator rights/);
  assert.match((await why({ state: "unknown", integrity: null, reason: "the check could not be run" }, owned)) ?? "", /administrator rights/);
  assert.match((await why(ordinary, { state: "shared", others: ["SOMEONE"] })) ?? "", /SOMEONE/);
  assert.match((await why(ordinary, { state: "unknown", others: [], reason: "the permissions could not be read" })) ?? "", /could not be read/);
  // Asked of this computer itself: this process's own rights decide, and nothing is made either way.
  const real = await windowsSandboxHost({ dir: join(work.dir, "gate"), folderAccess: async () => owned }).refusal!();
  assert.equal(real === null, (await detectHostRights()).state === "not-elevated");
});

// A sandboxed program's folders are labelled for nobody, so the helper has them as grants, not as --writable.
test("the job host's disk watch counts the folders a sandbox is granted to write", { skip, timeout: 120_000 }, async () => {
  const plain = await buildJobhost(supervisor, { dir: join(work.dir, "watch") });
  assert.ok(plain.ok);
  const inside = join(work.dir, "watched");
  mkdirSync(inside, { recursive: true });
  const report = join(work.dir, "watched-report.json");
  // Grows one file to at most 256 MB, so nothing can fill the disk whatever the watch does.
  const grow = `const fs = require("node:fs"); const chunk = Buffer.alloc(1 << 20, 1); const fd = fs.openSync("big", "w"); const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3); for (let i = 0; i < 256; i++) { fs.writeSync(fd, chunk); pause(); } console.log("wrote all of it");`;
  const inner: ProcessSpec = { executable: process.execPath, args: ["-e", grow], cwd: inside, env: baseEnv(inside), owner, kind: "command", timeoutMs: 60_000 };
  const result = await supervisor.start(jobSpec(plain.exe, inner, { memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 60_000, token: "inherited", writable: [], reportPath: report, helperArgs: ["--grant-write", inside], disk: { holds: 0, ceiling: 32 * 1048576, writes: 1024 * 1048576 } })).done;
  assert.equal(readJobReport(report)?.diskStop, "growth", result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout, /wrote all of it/);
});

test("the real host changes nothing without the owner's activation", { skip, timeout: 120_000 }, async () => {
  assert.equal(readActivation().mode, "off", "a test run is never activated");
  const host = windowsSandboxHost({ dir: join(work.dir, "host") });
  assert.equal(host.simulated, false);
  assert.equal(await host.prepare(), null);
  const name = "NEXUS.ffffffff.i.000000000000000000000000";
  const dir = join(work.dir, "never");
  const plan = { name, grants: [{ path: dir, access: "write" as const }], capabilities: [], home: dir, runtime: dir };
  const inner: ProcessSpec = { executable: process.execPath, args: ["-e", ""], cwd: work.dir, env: baseEnv(work.dir), owner, kind: "command", timeoutMs: 30_000 };
  const settings: JobSettings = { memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 30_000, token: "restricted-low", writable: [], reportPath: join(work.dir, "no.json") };
  assert.throws(() => host.launch(plan, inner, settings), { code: "ISOLATION_UNAVAILABLE", message: /not activated/ });
  await assert.rejects(host.remove(name, plan.grants), { code: "ISOLATION_UNAVAILABLE", message: /not activated/ });
  assert.deepEqual(await host.registered("NEXUS.ffffffff."), []);
});
