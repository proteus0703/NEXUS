// Policy, backend selection and layered limits (NEXUS-06): an unavailable mandatory guarantee prevents execution, the
// stricter limit wins, and no backend is credited with more than it claims.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../../src/db.ts";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import type { Workload } from "../../src/isolation/backend.ts";
import { DEFAULT_LIMITS, checkLimits, combineLimits, effectiveLimits, writeLimitSetting } from "../../src/isolation/limits.ts";
import { Isolation, defaultBackends } from "../../src/isolation/manager.ts";
import { NETWORK_SCOPES } from "../../src/isolation/network.ts";
import { defaultPolicy, strictest, unmet } from "../../src/isolation/policy.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { ALL_OS, fakeBackend } from "./fake-backend.ts";

const t = tempDir("policy-");
const supervisor = new ProcessSupervisor();
after(async () => { await supervisor.terminateAll(); t.cleanup(); });
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };

const workload = (extra: Partial<Workload> = {}): Workload => ({
  args: [], cwd: t.dir, env: baseEnv(t.dir), folders: { read: [t.dir], write: [] }, network: {}, limits: DEFAULT_LIMITS, owner,
  kind: "command", timeoutMs: 20_000, reportPath: join(t.dir, "report.json"), ...extra,
});

test("a requirement is met only at its own strength or above, and a missing value is no guarantee", () => {
  assert.deepEqual(unmet({ memory: "os", network: "application" }, { ...ALL_OS, memory: "application", network: "os" }), ["memory"]);
  assert.deepEqual(unmet({ network: "application" }, { ...ALL_OS, network: "advisory" }), ["network"]);
  const { writes: _w, privileges: _p, ...older } = ALL_OS;
  assert.deepEqual(unmet({ writes: "application", privileges: "os" }, older), ["writes", "privileges"]);
  assert.deepEqual(unmet({}, older), []);
  assert.deepEqual(strictest({ memory: "os", disk: "application" }, { memory: "application", disk: "os", cpu: "advisory" }), { memory: "os", disk: "os", cpu: "advisory" });
});

test("on Windows the default demands the operating system for writes, rights, caps and clean-up", () => {
  const windows = defaultPolicy("win32");
  for (const g of ["writes", "privileges", "memory", "cpu", "processes", "cleanup"] as const) assert.equal(windows[g], "os", g);
  assert.equal(windows.network, "application");
  assert.equal(defaultPolicy("linux").memory, undefined);
});

test("the first ready backend that meets the policy is used; one that is not ready never is", async () => {
  const weak = fakeBackend({ id: "node-permission", enforces: { memory: "none" } });
  const waiting = fakeBackend({ id: "windows-appcontainer", state: "approval-required" });
  const designed = fakeBackend({ id: "virtual-machine", state: "designed" });
  const strong = fakeBackend({ id: "windows-job" });
  const isolation = new Isolation(supervisor, [waiting, designed, weak, strong]);
  await isolation.prepare();
  assert.equal(isolation.select({ memory: "os" }).id, "windows-job");
  assert.equal(isolation.select({ network: "application" }).id, "node-permission");
  assert.deepEqual([weak.prepared, strong.prepared], [1, 1]);
});

test("with no backend that meets the policy nothing is started, and the reason is given", async () => {
  const weak = fakeBackend({ id: "node-permission", enforces: { memory: "none" } });
  const waiting = fakeBackend({ id: "windows-appcontainer", state: "approval-required" });
  const isolation = new Isolation(supervisor, [waiting, weak]);
  await isolation.prepare();
  assert.throws(() => isolation.start(workload(), { memory: "os" }), { code: "ISOLATION_UNAVAILABLE", message: /does not give memory/ });
  assert.equal(weak.workloads.length + waiting.workloads.length, 0, "neither was asked to run anything");
  assert.equal(supervisor.list().length, 0);
});

test("what a run used is recorded with the backend, the guarantees and the limits it ran under", async () => {
  const fake = fakeBackend({ id: "windows-job", measured: { peakMemoryMb: 12, cpuMs: 34 } });
  const isolation = new Isolation(supervisor, [fake]);
  await isolation.prepare();
  const launched = isolation.start(workload(), { memory: "os" });
  const { result, usage } = await launched.done;
  assert.equal(result.exitCode, 0);
  assert.equal(await launched.worker, launched.handle.pid);
  assert.equal(usage.backend, "windows-job");
  assert.equal(usage.enforces.memory, "os");
  assert.deepEqual(usage.limits, DEFAULT_LIMITS);
  assert.deepEqual([usage.peakMemoryMb, usage.cpuMs, usage.outputBytes, usage.diskMb, usage.endedBy], [12, 34, "stand-in\n".length, 0, undefined]);
  assert.ok(usage.wallMs > 0);
});

test("output and disk past their limits end the program and are named as the reason", async () => {
  const out = fakeBackend({ script: "setInterval(() => process.stdout.write('x'.repeat(1000)), 5)" });
  const loud = new Isolation(supervisor, [out]);
  await loud.prepare();
  const a = await loud.start(workload({ limits: { ...DEFAULT_LIMITS, outputBytes: 4096 } }), {}).done;
  assert.equal(a.result.outcome, "limit");
  assert.equal(a.usage.endedBy, "output");

  const folder = join(t.dir, "written");
  mkdirSync(folder);
  writeFileSync(join(folder, "already.bin"), Buffer.alloc(3 * 1048576));
  const writes = fakeBackend({ script: `const fs = require("node:fs"); let i = 0; setInterval(() => fs.writeFileSync(${JSON.stringify(folder)} + "/f" + i++, Buffer.alloc(262144)), 20)` });
  const full = new Isolation(supervisor, [writes]);
  await full.prepare();
  const b = await full.start(workload({ folders: { read: [t.dir], write: [folder] }, limits: { ...DEFAULT_LIMITS, diskMb: 2 } }), {}).done;
  assert.equal(b.result.outcome, "limit");
  assert.equal(b.usage.endedBy, "disk");
  assert.ok(b.usage.diskMb! > 2 && b.usage.diskMb! < 20, `only what the program added counts: ${b.usage.diskMb}`);
});

test("a folder is closed again only when nobody holds it", async () => {
  const fake = fakeBackend();
  const isolation = new Isolation(supervisor, [fake]);
  isolation.hold("w");
  isolation.hold("w");
  await isolation.release("w", owner);
  assert.deepEqual(fake.released, []);
  await isolation.release("w", owner);
  assert.deepEqual(fake.released, [["w"]]);
});

test("the backends of this computer: nothing that needs approval or is only designed claims to be ready or verified", async () => {
  const isolation = new Isolation(supervisor, defaultBackends());
  await isolation.prepare();
  const reports = isolation.reports();
  assert.deepEqual(reports.map((r) => r.id), ["windows-job", "windows-appcontainer", "wsl2-distro", "container", "virtual-machine", "node-permission"]);
  for (const r of reports.filter((x) => ["windows-appcontainer", "wsl2-distro", "container", "virtual-machine"].includes(x.id))) {
    assert.notEqual(r.state, "ready", r.id);
    assert.equal(r.verified, false, r.id);
  }
  const node = reports.find((r) => r.id === "node-permission")!;
  assert.ok(Object.values(node.enforces).every((e) => e !== "os"), "nothing of the old model is the operating system's");
  const job = reports.find((r) => r.id === "windows-job")!;
  if (process.platform === "win32") {
    assert.equal(job.state, "ready", job.detail);
    assert.equal(job.verified, true);
    assert.equal(job.enforces.network, "application");
    assert.equal(job.enforces.filesystem, "application", "reads are not restricted by the operating system");
    assert.equal(isolation.select(defaultPolicy()).id, "windows-job");
  } else assert.throws(() => isolation.select(defaultPolicy("win32")), { code: "ISOLATION_UNAVAILABLE" });
});

test("without a compiler the job backend is unavailable and the default policy lets nothing run on Windows", async () => {
  const { windowsJobBackend } = await import("../../src/isolation/windows-job.ts");
  const { nodePermissionBackend } = await import("../../src/isolation/node-backend.ts");
  const isolation = new Isolation(supervisor, [windowsJobBackend({ dir: join(t.dir, "none"), compiler: join(t.dir, "no-compiler.exe") }), nodePermissionBackend()]);
  await isolation.prepare();
  assert.equal(isolation.reports()[0]!.state, "unavailable");
  assert.throws(() => isolation.select(defaultPolicy("win32")), { code: "ISOLATION_UNAVAILABLE" });
});

test("limits: the installation may raise a default, a project and an assignment can only lower", () => {
  assert.deepEqual(combineLimits({}), DEFAULT_LIMITS);
  const out = combineLimits({ memoryMb: 4096 }, { memoryMb: 512, processes: 500 }, { memoryMb: 2048, diskMb: 10 });
  assert.deepEqual([out.memoryMb, out.processes, out.diskMb], [512, DEFAULT_LIMITS.processes, 10]);
  for (const bad of [{ memoryMb: 1 }, { memoryMb: 1.5 }, { memoryMb: "512" }, { nothing: 1 }, { cpuPercent: 101 }, [], null]) {
    assert.throws(() => checkLimits(bad), { code: "INVALID_INPUT" }, JSON.stringify(bad));
  }
  const db = openDb(join(t.dir, "limits.db"));
  writeLimitSetting(db, {}, { memoryMb: 2048, concurrentAgents: 6 });
  writeLimitSetting(db, { projectId: "P1" }, { memoryMb: 1024, concurrentAgents: 12 });
  writeLimitSetting(db, { projectId: "P1", assignmentId: "A-1" }, { durationMs: 5000 });
  const a = effectiveLimits(db, { projectId: "P1", assignmentId: "A-1" });
  assert.deepEqual([a.memoryMb, a.concurrentAgents, a.durationMs], [1024, 6, 5000]);
  assert.equal(effectiveLimits(db, { projectId: "P2" }).memoryMb, 2048);
  assert.throws(() => writeLimitSetting(db, { assignmentId: "A-1" }, {}), { code: "INVALID_INPUT" });
  db.close();
});

test("every network scope is stated, and none is claimed as the operating system's", () => {
  assert.deepEqual(NETWORK_SCOPES.map((s) => s.scope), ["control-plane", "provider", "agent-program", "dev-server", "browser", "package-retrieval"]);
  assert.ok(NETWORK_SCOPES.every((s) => s.enforcement === "application"));
});

test("folders that already hold more than can be counted get no program: the disk limit could not be kept", async () => {
  const fake = fakeBackend({});
  const isolation = new Isolation(supervisor, [fake]);
  await isolation.prepare();
  const running = supervisor.list().length;
  assert.throws(() => isolation.start(workload({ diskBaseline: Number.MAX_SAFE_INTEGER }), {}), { code: "LIMIT_REACHED", message: /could not be kept/ });
  assert.equal(supervisor.list().length, running);
});
