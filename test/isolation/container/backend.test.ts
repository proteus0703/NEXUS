// The WSL container backend through the real isolation manager and process supervisor, against a SYNTHETIC engine
// (fake-wslc.ts). What this shows is NEXUS's side: the commands it gives, the transfer, the readiness checks and the
// clean-up. It shows nothing about wslc, which was never run.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ProcessSupervisor, baseEnv } from "../../../src/execution/process.ts";
import type { Workload } from "../../../src/isolation/backend.ts";
import { containerBackend, hostProblem, type ContainerBackendOptions } from "../../../src/isolation/container/backend.ts";
import { ACTIVATION_SETTING, parseConfig } from "../../../src/isolation/container/config.ts";
import { DEFAULT_LIMITS } from "../../../src/isolation/limits.ts";
import { Isolation } from "../../../src/isolation/manager.ts";
import { defaultPolicy, unmet } from "../../../src/isolation/policy.ts";
import type { IsolationPolicy } from "../../../src/isolation/types.ts";
import { tempDir } from "../../../testkit/tmp.ts";
import { isAlive, until } from "../../execution/helpers.ts";
import { standInDriver } from "./stand-in.ts";

const t = tempDir("ctr-backend-");
const supervisor = new ProcessSupervisor();
after(async () => { await supervisor.terminateAll(); t.cleanup(); });
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };
const IMAGE = `docker.io/library/node@sha256:${"a".repeat(64)}`;
/** What the backend claims today is enough for this policy and for no stricter one. */
const POLICY: IsolationPolicy = { duration: "application", output: "application", cleanup: "application" };
const SETTINGS = "session:\n  cpuCount: 4\n  memorySize: 4GB\n  maxStorageSize: 20GB\n  defaultBindingAddress: 127.0.0.1\n  hostLoopback: none\n";

let count = 0;
interface Rig {
  root: string; home: string; control: string; state: string;
  options: ContainerBackendOptions;
  workload(args: string[], extra?: Partial<Workload>): Workload;
}
function rig(files: Record<string, string> = {}, behaviour: Record<string, unknown> = {}, settings: string | null = SETTINGS): Rig {
  const base = join(t.dir, `r${++count}`);
  const [root, home, control, state] = ["root", "home", "control", "engine"].map((name) => join(base, name)) as [string, string, string, string];
  for (const folder of [root, home, control, state]) mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries({ "package.json": `{"type":"module"}`, ...files })) writeFileSync(join(root, name), content);
  writeFileSync(join(state, "behaviour.json"), JSON.stringify(behaviour));
  const settingsFile = join(base, "settings.yaml");
  if (settings !== null) writeFileSync(settingsFile, settings);
  return {
    root, home, control, state,
    options: { config: parseConfig({ image: IMAGE, nodeVersion: "24.12.0" }), driver: standInDriver(state), runner: join(import.meta.dirname, "stand-in-job.ts"), settingsFile, dir: join(base, "own") },
    workload: (args, extra = {}) => ({
      args, cwd: root, env: baseEnv(home), folders: { read: [root, home], write: [home, root] }, network: {}, limits: DEFAULT_LIMITS, owner,
      kind: "command", timeoutMs: 60_000, reportPath: join(control, "EXEC-1.json"), ...extra,
    }),
  };
}
const containers = (r: Rig): string[] => existsSync(join(r.state, "containers")) ? readdirSync(join(r.state, "containers")) : [];
const log = (r: Rig): string[][] => existsSync(join(r.state, "log.jsonl")) ? readFileSync(join(r.state, "log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : [];
const verbs = (r: Rig): string[] => log(r).map((a) => `${a[0]} ${a[1]}`);

async function ready(r: Rig, extra: ContainerBackendOptions = {}) {
  const backend = containerBackend({ ...r.options, ...extra });
  const isolation = new Isolation(supervisor, [backend]);
  await isolation.prepare();
  assert.equal(backend.report().state, "ready", backend.report().detail);
  return { backend, isolation };
}
async function run(r: Rig, args: string[], extra: Partial<Workload> = {}) {
  const { backend, isolation } = await ready(r);
  const done = await isolation.start(r.workload(args, extra), POLICY).done;
  await backend.settled();
  return { ...done, backend };
}

test("without the activation the backend asks for approval and starts no program", async () => {
  assert.equal(process.env[ACTIVATION_SETTING], undefined);
  const started: string[] = [];
  const watched = new ProcessSupervisor({ onStart: (_info, spec) => started.push(spec.executable) });
  const backend = containerBackend({ env: {}, supervisor: watched });
  await backend.prepare();
  assert.equal(backend.report().state, "approval-required");
  assert.match(backend.report().detail, /NEXUS_CONTAINER_BACKEND/);
  assert.equal(backend.report().verified, false);
  assert.deepEqual(started, []);
  assert.throws(() => backend.confine(rig().workload(["a.js"])), { code: "ISOLATION_UNAVAILABLE" });
});

test("nothing Microsoft has not promised is claimed, so the default policy never chooses this backend", async () => {
  const r = rig();
  const { backend, isolation } = await ready(r);
  const { enforces } = backend.report();
  assert.ok(Object.values(enforces).every((e) => e !== "os"));
  assert.deepEqual(unmet(defaultPolicy("win32"), enforces), ["filesystem", "writes", "privileges", "network", "memory", "cpu", "processes", "disk", "cleanup"]);
  assert.throws(() => isolation.select(defaultPolicy("win32")), { code: "ISOLATION_UNAVAILABLE" });
  assert.equal(backend.report().verified, false);
  assert.ok(backend.report().warnings!.some((w) => /default session/.test(w)), "shared with the user's other use of wslc");
});

test("before it is offered the engine, the image, its Node and the settings are checked, and the check leaves nothing", async () => {
  const good = rig();
  const { backend } = await ready(good);
  assert.match(backend.report().detail, /wslc 3\.0\.5.*Node 24\.12\.0|Node 24\.12\.0.*wslc 3\.0\.5/);
  assert.deepEqual(containers(good), []);
  assert.ok(!verbs(good).some((v) => /pull|build|load|import/.test(v)), "nothing is ever downloaded or added");

  for (const [behaviour, settings, why] of [
    [{ version: "3.0.4.0" }, SETTINGS, /3\.0\.5/],
    [{ noImage: true }, SETTINGS, /image/],
    [{ repoDigests: [`node@sha256:${"b".repeat(64)}`] }, SETTINGS, /digest/],
    [{ os: "windows" }, SETTINGS, /Linux/],
    [{ nodeVersion: "v22.0.0" }, SETTINGS, /v22\.0\.0/],
    [{ inspect: { HostConfig: { NetworkMode: "bridge" } } }, SETTINGS, /network/],
    [{ failStart: true }, SETTINGS, /could not be started/],
    [{}, SETTINGS.replace("hostLoopback: none", "hostLoopback: host.wslc.internal"), /hostLoopback/],
    [{}, null, /settings/],
  ] as const) {
    const r = rig({}, behaviour, settings);
    const unready = containerBackend(r.options);
    await unready.prepare();
    assert.equal(unready.report().state, "unavailable", JSON.stringify(behaviour));
    assert.match(unready.report().detail, why);
    assert.deepEqual(containers(r), [], JSON.stringify(behaviour));
    if (settings !== SETTINGS) assert.deepEqual(log(r), [], "with unsafe settings no engine command is given");
  }
});

test("on the computer itself, a missing wslc.exe or a session store that was never made stops before any command", () => {
  const programs = join(t.dir, "programs");
  const local = join(t.dir, "local");
  mkdirSync(local, { recursive: true });
  const env = { ProgramFiles: programs, LOCALAPPDATA: local };
  const settings = { ok: true as const, cpuCount: 1, memoryMb: 1024, storageMb: 1024 };
  assert.match(hostProblem(env, settings, undefined)!, /wslc\.exe/);
  mkdirSync(join(programs, "WSL"), { recursive: true });
  writeFileSync(join(programs, "WSL", "wslc.exe"), "not a program");
  assert.match(hostProblem(env, settings, undefined)!, /session/);
  assert.equal(hostProblem(env, settings, "nexus-ctr"), null, "a named session is the owner's to open");
  mkdirSync(join(local, "wslc", "sessions"), { recursive: true });
  assert.equal(hostProblem(env, settings, undefined), null);
  assert.match(hostProblem(env, { ...settings, storagePath: join(t.dir, "elsewhere") }, undefined)!, /session/);
});

const EDIT = `
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
const input = readFileSync("in.txt", "utf8");
writeFileSync("in.txt", input + " and changed");
mkdirSync("made");
writeFileSync("made/out.txt", process.argv[2]);
rmSync("old.txt");
console.log("home is " + process.env.HOME.replaceAll("\\\\", "/").split("/").slice(-3).join("/"));
console.log("secret " + process.env.NEXUS_TEST_SECRET);
`;

test("a workload runs in a container of its own: copied in, run, checked, copied back, removed", async () => {
  const r = rig({ "edit.js": EDIT, "in.txt": "sent", "old.txt": "to be removed" });
  process.env.NEXUS_TEST_SECRET = "of the host";
  after(() => { delete process.env.NEXUS_TEST_SECRET; });
  const { result, usage } = await run(r, [join(r.root, "edit.js"), "hello"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^home is tmp\/nexus\/home\nsecret undefined\n$/);
  assert.equal(readFileSync(join(r.root, "in.txt"), "utf8"), "sent and changed");
  assert.equal(readFileSync(join(r.root, "made", "out.txt"), "utf8"), "hello");
  assert.equal(existsSync(join(r.root, "old.txt")), false);
  assert.deepEqual([usage.backend, usage.enforces.network, usage.endedBy], ["container", "none", undefined]);
  assert.deepEqual(containers(r), []);
  assert.deepEqual(readdirSync(r.control).filter((f) => f.endsWith(".stage")), []);
  assert.match(result.stderr, /WSL container.*sha256:aaaa.*2 written back, 1 removed/);

  const report = JSON.parse(readFileSync(join(r.control, "EXEC-1.json"), "utf8"));
  assert.equal(report.provenance.image, IMAGE);
  assert.deepEqual(Object.keys(report.provenance.sent).sort(), ["edit.js", "in.txt", "old.txt", "package.json"]);
  assert.deepEqual(Object.keys(report.provenance.returned).sort(), ["in.txt", "made/out.txt"]);
  assert.match(report.provenance.returned["made/out.txt"], /^[0-9a-f]{64}$/);
  assert.deepEqual(report.provenance.removed, ["old.txt"]);
  assert.deepEqual([report.provenance.node, report.provenance.engine], ["24.12.0", "3.0.5.0"]);

  const create = log(r).filter((a) => a[1] === "create").at(-1)!;
  assert.deepEqual(create.slice(create.indexOf(IMAGE) + 1), ["sh", "/job/nexus/entry.sh", "/tmp/nexus/work/edit.js", "hello"]);
  assert.equal(create[create.indexOf("--network") + 1], "none");
  assert.equal(create[create.indexOf("--memory") + 1], `${DEFAULT_LIMITS.memoryMb}M`);
  assert.equal(create[create.indexOf("--cpus") + 1], "3", "80 percent of the session's 4, rounded down");
  assert.match(create[create.indexOf("--user") + 1]!, /^([2-5]\d{4}):\1$/, "a user of this container alone");
  const passed = create.flatMap((a, i) => create[i - 1] === "--env" && !a.endsWith("=") ? [a.slice(0, a.indexOf("="))] : []);
  assert.deepEqual(passed.sort(), ["HOME", "NEXUS_BACKSTOP_S", "NEXUS_JOB", "NEXUS_TMP", "TMPDIR"], "nothing of this computer's environment is asked into the container");
  assert.ok(!log(r).some((a) => a.includes("-v") || a.includes("--volume") || a.includes("--mount") || a.includes("--privileged")));
});

test("the exit code is the container's, not the engine command's, and a role that may not write changes nothing", async () => {
  const r = rig({ "fail.js": `import { writeFileSync } from "node:fs"; writeFileSync("left.txt", "x"); process.exit(3);` }, { attachExitCode: 0 });
  const { result } = await run(r, [join(r.root, "fail.js")], { folders: { read: [r.root, r.home], write: [r.home] } });
  assert.equal(result.exitCode, 3, result.stderr);
  assert.equal(existsSync(join(r.root, "left.txt")), false);
  assert.match(result.stderr, /not written back/);
});

test("the test runner runs in the container too", async () => {
  const r = rig({ "ok.test.js": `import { test } from "node:test"; test("runs inside", () => {});` });
  const { result } = await run(r, ["--test", "--test-isolation=none", "./ok.test.js"]);
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /runs inside/);
});

test("when the engine reports the container is not as asked, the program is not run", async () => {
  for (const inspect of [{ Mounts: [{ Type: "bind", Source: "C:\\", Destination: "/host" }] }, { HostConfig: { CapAdd: ["SYS_ADMIN"] } }, { Config: { User: "" } }, { HostConfig: { Memory: 0 } }]) {
    const r = rig({ "a.js": `console.log("ran")` });
    const { backend, isolation } = await ready(r);
    writeFileSync(join(r.state, "behaviour.json"), JSON.stringify({ inspect }));
    writeFileSync(join(r.state, "log.jsonl"), "");
    const done = await isolation.start(r.workload([join(r.root, "a.js")]), POLICY).done;
    await backend.settled();
    assert.match(done.notStarted ?? "", /did not apply/, JSON.stringify(inspect));
    assert.equal(done.result.stdout, "");
    assert.ok(!verbs(r).includes("container start"), JSON.stringify(inspect));
    assert.deepEqual(containers(r), []);
  }
});

test("what a hostile engine or program hands back is refused whole, and the run counts as failed", async () => {
  const hostileBundle = JSON.stringify({ version: 1, files: [{ path: "fine.txt", data: "eA==" }, { path: "../escaped.txt", data: "eA==" }], removed: [] });
  for (const behaviour of [{ bundle: hostileBundle }, { tarType: "2" }]) {
    const r = rig({ "a.js": `console.log("ran")` });
    const { backend, isolation } = await ready(r);
    writeFileSync(join(r.state, "behaviour.json"), JSON.stringify(behaviour)); // an engine that lies only once it is in use
    const { result } = await isolation.start(r.workload([join(r.root, "a.js")]), POLICY).done;
    await backend.settled();
    assert.equal(result.exitCode, 125, result.stderr);
    assert.match(result.stderr, /refused/);
    assert.equal(existsSync(join(r.root, "fine.txt")), false);
    assert.equal(existsSync(join(r.root, "..", "escaped.txt")), false);
    assert.deepEqual(containers(r), []);
  }
});

const WAITS = `import { writeFileSync } from "node:fs"; writeFileSync("late.txt", "x"); console.log("pid " + process.pid); setInterval(() => {}, 1000);`;

test("a run that takes too long or is cancelled is ended, its container removed and nothing taken back", { timeout: 120_000, skip: process.platform === "win32" ? false : "the process tree is ended whole on Windows only, where wslc is" }, async () => {
  const slow = rig({ "waits.js": WAITS });
  const first = await run(slow, [join(slow.root, "waits.js")], { timeoutMs: 8000 });
  assert.deepEqual([first.result.outcome, first.usage.endedBy], ["timeout", "duration"]);
  assert.deepEqual(containers(slow), []);
  await until(() => !isAlive(Number(/pid (\d+)/.exec(first.result.stdout)![1])));

  const stopped = rig({ "waits.js": WAITS });
  const controller = new AbortController();
  const { backend, isolation } = await ready(stopped);
  const launched = isolation.start(stopped.workload([join(stopped.root, "waits.js")], { signal: controller.signal }), POLICY);
  launched.handle.onOutput((out) => { if (out.includes("pid ")) controller.abort(); });
  const { result } = await launched.done;
  await backend.release!([stopped.root], owner);
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(containers(stopped), []);
  assert.equal(existsSync(join(stopped.root, "late.txt")), false);
  assert.deepEqual(readdirSync(stopped.control).filter((f) => f.endsWith(".stage")), []);
});

test("output past its limit ends the run and the container is removed", async () => {
  const r = rig({ "loud.js": `setInterval(() => process.stdout.write("x".repeat(4096)), 2);` });
  const { result, usage } = await run(r, [join(r.root, "loud.js")], { limits: { ...DEFAULT_LIMITS, outputBytes: 100_000 } });
  assert.deepEqual([result.outcome, usage.endedBy], ["limit", "output"]);
  assert.deepEqual(containers(r), []);
});

test("containers a dead NEXUS left behind are removed; another's and a living one's are not", async () => {
  const r = rig();
  const first = await ready(r);
  await first.backend.settled();
  const probe = log(r).find((a) => a[1] === "create")!;
  const label = probe.find((a) => a.startsWith("org.nexus.job="))!.slice("org.nexus.job=".length);
  const left = (name: string, labels: Record<string, string>): void => {
    mkdirSync(join(r.state, "containers", name), { recursive: true });
    writeFileSync(join(r.state, "containers", name, "meta.json"), JSON.stringify({ name, labels, env: {}, capDrop: [], network: "none", cpus: 1, memory: 1, state: {} }));
  };
  const dead = (await supervisor.start({ executable: process.execPath, args: ["-e", "0"], cwd: t.dir, env: baseEnv(t.dir), owner, kind: "tool", timeoutMs: 30_000 }));
  await dead.done;
  left("nexus-orphan", { "org.nexus.job": label, "org.nexus.pid": String(dead.pid) });
  left("nexus-living", { "org.nexus.job": label, "org.nexus.pid": String(process.pid) });
  left("nexus-elsewhere", { "org.nexus.job": "another-installation", "org.nexus.pid": String(dead.pid) });
  left("someone-elses", {});
  await containerBackend(r.options).prepare();
  assert.deepEqual(containers(r).sort(), ["nexus-elsewhere", "nexus-living", "someone-elses"]);
});

test("a container that could not be removed is reported, not forgotten", async () => {
  const r = rig({ "a.js": `console.log("ran")` });
  const { backend, isolation } = await ready(r);
  writeFileSync(join(r.state, "behaviour.json"), JSON.stringify({ failRemove: true }));
  const done = await isolation.start(r.workload([join(r.root, "a.js")]), POLICY).done;
  await backend.settled();
  assert.equal(done.result.exitCode, 0, done.result.stderr);
  assert.equal(containers(r).length, 1);
  assert.ok(backend.report().warnings!.some((w) => /could not be removed/.test(w) && w.includes(containers(r)[0]!)));
});

test("a server, another readable folder or a linked workspace is refused before any engine command", async () => {
  const r = rig({ "a.js": "" });
  const { backend, isolation } = await ready(r);
  writeFileSync(join(r.state, "log.jsonl"), "");
  const other = join(t.dir, "another-project");
  mkdirSync(other, { recursive: true });
  const before = supervisor.list().length;
  for (const [extra, why] of [
    [{ kind: "server" as const }, /server/],
    [{ folders: { read: [r.root, r.home, other], write: [r.home] } }, /folder/],
    [{ folders: { read: [r.root, r.home], write: [r.home, other] } }, /folder/],
    [{ env: { ...baseEnv(r.home), DATA: join(r.root, "a.js") } }, /DATA/],
    [{ env: { ...baseEnv(r.home), "BAD NAME": "1" } }, /BAD NAME/],
    [{ env: { ...baseEnv(r.home), ROOT: r.root.replaceAll("\\", "/") } }, /ROOT/],
    [{ args: [`--import=${pathToFileURL(join(r.root, "a.js")).href}`, join(r.root, "a.js")] }, /argument/],
  ] as Array<[Partial<Workload>, RegExp]>) {
    assert.throws(() => isolation.start(r.workload([join(r.root, "a.js")], extra), POLICY), { code: "ISOLATION_UNAVAILABLE", message: why });
  }
  assert.equal(supervisor.list().length, before);
  assert.deepEqual(log(r), []);
  await backend.settled();
});

test("a workspace with a link in it is not copied into a container", async () => {
  const r = rig({ "a.js": "" });
  const outside = join(t.dir, "outside-the-workspace");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "private.txt"), "not for a container");
  symlinkSync(outside, join(r.root, "link"), process.platform === "win32" ? "junction" : "dir");
  const { backend, isolation } = await ready(r);
  writeFileSync(join(r.state, "log.jsonl"), "");
  const done = await isolation.start(r.workload([join(r.root, "a.js")]), POLICY).done;
  await backend.settled();
  assert.match(done.notStarted ?? "", /not copied/);
  assert.deepEqual(log(r), []);
});

test("an engine that stops answering after the program ran is not reported as never having started it", async () => {
  const r = rig({ "a.js": `console.log("ran")` });
  const { backend, isolation } = await ready(r);
  writeFileSync(join(r.state, "behaviour.json"), JSON.stringify({ failInspectAfterStart: true }));
  const done = await isolation.start(r.workload([join(r.root, "a.js")]), POLICY).done;
  await backend.settled();
  assert.equal(done.notStarted, undefined, done.result.stderr);
  assert.equal(done.result.stdout, "ran\n");
  assert.equal(done.result.exitCode, 125);
  assert.match(done.result.stderr, /nothing taken back/);
  assert.deepEqual(containers(r), []);
});

test("readiness goes the whole way once: files copied in, a program run and its result taken back", async () => {
  for (const [behaviour, why] of [[{ tarType: "2" }, /ordinary file/], [{ failCopyIn: true }, /cp failed/], [{ bundle: "{}" }, /version/], [{ failRemove: true }, /removed/], [{ mute: true }, /output/]] as const) {
    const r = rig({}, behaviour);
    const backend = containerBackend(r.options);
    await backend.prepare();
    assert.equal(backend.report().state, "unavailable", JSON.stringify(behaviour));
    assert.match(backend.report().detail, why);
  }
});

test("a job program that never started leaves no container to remove, and nothing is reported", async () => {
  const r = rig({ "edit.js": EDIT, "in.txt": "sent", "old.txt": "to be removed" });
  const { backend } = await ready(r);
  const confined = backend.confine(r.workload(["edit.js"]));
  const before = verbs(r).length;
  confined.measure({ outcome: "spawn-failed", exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: 0, outputBytes: 0 });
  await backend.settled();
  assert.deepEqual(verbs(r).slice(before), []);
  assert.ok(!backend.report().warnings?.some((w) => /could not be removed/.test(w)));
});
