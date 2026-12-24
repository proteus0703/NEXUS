// The AppContainer backend (NEXUS-07) on a SYNTHETIC host: activation, readiness, an identity per program, grants,
// refusals, clean-up and recovery. No profile is created and no access list is changed; what Windows would enforce is
// not shown here and stays unverified until the owner activates the real host.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isWithin } from "../../src/execution/paths.ts";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import type { Owner } from "../../src/execution/types.ts";
import { ACTIVATION_STATEMENT, activationDemand, readActivation, type Activation } from "../../src/isolation/activation.ts";
import { appContainerBackend, type AppContainerBackend } from "../../src/isolation/appcontainer.ts";
import type { Workload } from "../../src/isolation/backend.ts";
import { DEFAULT_LIMITS } from "../../src/isolation/limits.ts";
import { Isolation } from "../../src/isolation/manager.ts";
import { defaultPolicy } from "../../src/isolation/policy.ts";
import { conflicting, type Grant } from "../../src/isolation/sandbox-plan.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { fakeBackend } from "./fake-backend.ts";
import { syntheticHost, type SyntheticHost } from "./synthetic-host.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const supervisor = new ProcessSupervisor({ maxPerProject: 50, maxTotal: 50 });
const work = tempDir("box-");
const open: AppContainerBackend[] = [];
after(async () => {
  for (const b of open) await b.close();
  await supervisor.terminateAll();
  work.cleanup();
});

const INSTALLATION = "0badc0de";
const ON: Activation = { mode: "available", installation: INSTALLATION };

let n = 0;
/** An execution root of its own, laid out as the execution layer lays one out. */
function place() {
  const dir = join(work.dir, `t${++n}`);
  const root = join(dir, "execution");
  for (const d of [dir, root, join(root, "workspaces", "P1"), join(root, "workspaces", "P2")]) mkdirSync(d, { recursive: true });
  return { dir, root, data: dir, records: join(dir, "sandbox") };
}
type Place = ReturnType<typeof place>;

/** One copy of Node for all the tests of this file: it is large. */
const NODE_DIR = join(work.dir, "node");

function backend(p: Place, host: SyntheticHost, activation: Activation = ON, nodeProgram?: string): AppContainerBackend {
  const b = appContainerBackend({ host, activation, dir: p.records, dataDir: p.data, platform: "win32", nodeDir: NODE_DIR, nodeProgram });
  open.push(b);
  return b;
}
async function ready(p: Place, host = syntheticHost()) {
  const b = backend(p, host);
  await b.prepare();
  assert.equal(b.report().state, "ready", b.report().detail);
  host.operations.length = 0;
  return { b, host };
}

function workload(p: Place, role: "implementer" | "reviewer", run: string, project = "P1", extra: Partial<Workload> = {}): Workload {
  const runDir = join(p.root, "runs", run);
  const home = join(runDir, "home");
  const cwd = role === "reviewer" ? join(runDir, "snapshot") : join(p.root, "workspaces", project);
  for (const d of [home, join(runDir, "control"), cwd]) mkdirSync(d, { recursive: true });
  writeFileSync(join(cwd, "hello.js"), `console.log("hello from " + process.cwd());`);
  const owner: Owner = { projectId: project, assignmentId: "A-1", runId: run, role };
  return {
    args: [join(cwd, "hello.js")], cwd, env: baseEnv(home), folders: { read: [cwd, home], write: role === "reviewer" ? [home] : [home, cwd] },
    network: { connect: [], deny: [4780] }, limits: DEFAULT_LIMITS, owner, kind: "command", timeoutMs: 30_000,
    reportPath: join(runDir, "control", `EXR-${++n}.json`), ...extra,
  };
}
const launched = (host: SyntheticHost): string[] => host.operations.filter((o) => o.startsWith("launch ")).map((o) => o.slice(7));
const removed = (host: SyntheticHost): string[] => host.operations.filter((o) => o.startsWith("remove ")).map((o) => o.slice(7));

// ---- activation -----------------------------------------------------------------------------------------------------

test("activation needs the owner's record and switch; anything half done is refused, and 'required' is never dropped", () => {
  const p = place();
  const path = join(p.dir, "activation.json");
  const record = (value: unknown) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  const good = { statement: ACTIVATION_STATEMENT, installation: INSTALLATION };
  record(good);
  assert.deepEqual(readActivation({}, path), { mode: "off" }, "the record alone switches nothing on");
  assert.deepEqual(readActivation({ NEXUS_APPCONTAINER: "available" }, path), { mode: "available", installation: INSTALLATION });
  assert.deepEqual(readActivation({ NEXUS_APPCONTAINER: "required" }, path), { mode: "required", installation: INSTALLATION });
  // Never activated under the test runner, whatever stands around it; and what was demanded is refused, not dropped. A
  // process started under `node --test` inherits the variable, even an empty one, and need not be a test.
  for (const context of ["child-v8", ""]) {
    for (const [wanted, demanded] of [["required", true], ["available", false]] as const) {
      const under = readActivation({ NEXUS_APPCONTAINER: wanted, NODE_TEST_CONTEXT: context }, path);
      assert.equal(under.mode, "refused", "never under the test runner");
      assert.equal(under.mode === "refused" && under.required, demanded);
      assert.match(under.mode === "refused" ? under.why : "", /NODE_TEST_CONTEXT/);
      assert.deepEqual(activationDemand(under), demanded ? { filesystem: "os", network: "os" } : {});
    }
  }
  assert.deepEqual(readActivation({ NODE_TEST_CONTEXT: "child-v8" }, path), { mode: "off" }, "nothing asked for, nothing refused");
  const bad = readActivation({ NEXUS_APPCONTAINER: "requierd" }, path);
  assert.equal(bad.mode, "refused");
  assert.equal(bad.mode === "refused" && bad.required, true, "a misspelt switch does not fall back to weaker isolation");
  for (const [value, switched] of [["not json", "required"], [{ ...good, statement: "yes" }, "available"], [{ ...good, installation: "XYZ" }, "required"], [null, "available"]] as const) {
    record(value);
    const a = readActivation({ NEXUS_APPCONTAINER: switched }, path);
    assert.equal(a.mode, "refused", JSON.stringify(value));
    assert.equal(a.mode === "refused" && a.required, switched === "required");
  }
  assert.equal(readActivation({ NEXUS_APPCONTAINER: "required" }, join(p.dir, "missing.json")).mode, "refused");
  assert.deepEqual(activationDemand({ mode: "off" }), {});
  assert.deepEqual(activationDemand(ON), {});
  assert.deepEqual(activationDemand({ mode: "required", installation: INSTALLATION }), { filesystem: "os", network: "os" });
  assert.deepEqual(activationDemand({ mode: "refused", why: "x", required: true }), { filesystem: "os", network: "os" });
  assert.deepEqual(readActivation(), { mode: "off" }, "this test process is not activated");
});

test("without activation nothing is done on the computer: the backend waits for the owner", { skip }, async () => {
  const p = place();
  const host = syntheticHost();
  const b = backend(p, host, { mode: "off" });
  await b.prepare();
  const report = b.report();
  assert.equal(report.state, "approval-required");
  assert.equal(report.verified, false);
  assert.ok(Object.values(report.enforces).every((e) => e === "none"), "nothing is claimed while it runs nothing");
  assert.equal(report.planned?.filesystem, "os");
  assert.deepEqual(host.operations, []);
  assert.equal(existsSync(p.records), false, "no record is opened either");
  assert.throws(() => b.confine(workload(p, "implementer", "R1")), { code: "ISOLATION_UNAVAILABLE" });
  const refused = backend(p, syntheticHost(), { mode: "refused", why: "the record is not the owner's statement", required: true });
  await refused.prepare();
  assert.equal(refused.report().state, "unavailable");
  assert.match(refused.report().detail, /the record is not the owner's statement/);
});

test("a host of one's own is the only way to stand in for the activation", () => {
  assert.throws(() => appContainerBackend({ activation: ON }), /host/);
});

// ---- readiness ------------------------------------------------------------------------------------------------------

test("on the synthetic host it becomes ready only after its trials, says it is simulated, and is never verified", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const host = syntheticHost();
  const b = backend(p, host);
  await b.prepare();
  const report = b.report();
  assert.equal(report.state, "ready", report.detail);
  assert.equal(report.simulated, true);
  assert.equal(report.verified, false);
  assert.match(report.detail, /SIMULATED/);
  assert.deepEqual(report.declares, { capabilities: [], workloads: ["command", "server"], network: "none" });
  assert.deepEqual(report.checks?.filter((c) => !c.passed), []);
  assert.deepEqual(report.checks?.map((c) => c.name), [
    "NEXUS has a copy of Node to give a sandbox", "NEXUS's data folder grants sandboxes nothing",
    "an agent program runs inside it", "it was looked at before it ran",
    "writes its own folder", "reads its own snapshot", "cannot write its own snapshot", "cannot read outside its grants", "cannot write outside its grants",
    "cannot read another sandbox's folder", "cannot read another sandbox's workspace", "cannot write another sandbox's workspace", "cannot write its job report",
    "cannot write its profile folder", "cannot connect to NEXUS over loopback",
    "a server inside it is served through NEXUS",
    "leaves no identity and no access behind",
  ]);
  assert.equal(host.profiles.size, 0, "the trials' identities are gone");
});

test("any guarantee the trials do not find refuses the whole backend", { skip, timeout: 240_000 }, async () => {
  const faults = ["cannot read outside its grants", "cannot read another sandbox's folder", "cannot connect to NEXUS over loopback", "writes its own folder", "cannot write its profile folder", "a server inside it is served through NEXUS"];
  for (const fault of faults) {
    const p = place();
    const host = syntheticHost();
    host.faults.add(fault);
    const b = backend(p, host);
    await b.prepare();
    assert.equal(b.report().state, "unavailable", fault);
    assert.equal(b.report().checks?.find((c) => c.name === fault)?.passed, false, fault);
    assert.equal(host.profiles.size, 0, `${fault}: nothing is left behind`);
    assert.throws(() => b.confine(workload(p, "implementer", "R1")), { code: "ISOLATION_UNAVAILABLE" });
  }
  for (const [name, spoil, program] of [
    ["NEXUS has a copy of Node to give a sandbox", () => undefined, join(work.dir, "no-node.exe")],
    ["NEXUS's data folder grants sandboxes nothing", (p: Place, h: SyntheticHost) => h.entries.set(p.data, [{ sid: "S-1-15-2-1", allow: true, read: true, write: false, execute: true, inheritOnly: false }]), undefined],
  ] as const) {
    const p = place();
    const host = syntheticHost();
    spoil(p, host);
    const b = backend(p, host, ON, program);
    await b.prepare();
    assert.equal(b.report().state, "unavailable", name);
    assert.equal(b.report().checks?.find((c) => c.name === name)?.passed, false, name);
    assert.deepEqual(launched(host), [], `${name}: no identity is made at all`);
  }
});

test("an identity still registered after the trials is found, however Windows spells it", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const host = syntheticHost();
  host.faults.add("a removal leaves the identity registered");
  const b = backend(p, host);
  await b.prepare();
  const left = b.report().checks?.find((c) => c.name === "leaves no identity and no access behind");
  assert.equal(left?.passed, false, "Windows lists a name in lower case; the trials must still see it");
  assert.match(left?.detail ?? "", /is still registered/);
  assert.equal(b.report().state, "unavailable");
});

test("a host that may not make identities is refused, and what is left is still taken back", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const host = syntheticHost();
  const { b } = await ready(p, host);
  b.confine(workload(p, "implementer", "R1"));
  const [left] = launched(host);
  await b.close(); // as if it had died
  host.operations.length = 0;
  host.refusal = async () => "no identity is made for a NEXUS that has administrator rights";
  const next = backend(p, host);
  await next.prepare();
  assert.equal(next.report().state, "unavailable");
  assert.match(next.report().detail, /administrator rights/);
  assert.ok(removed(host).includes(left!), "removal only takes access away, so it is done all the same");
  assert.deepEqual(launched(host), [], "no identity is made, not even for a trial");
  assert.throws(() => next.confine(workload(p, "implementer", "R2")), { code: "ISOLATION_UNAVAILABLE", message: /administrator rights/ });
});

// ---- running --------------------------------------------------------------------------------------------------------

test("a sandboxed program's job is given the disk watch, as one outside a sandbox is", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const host = syntheticHost();
  const { b } = await ready(p, host);
  const disk = { holds: 1, ceiling: 2, writes: 3 };
  const confined = b.confine({ ...workload(p, "implementer", "R1"), disk });
  assert.deepEqual(host.jobs.at(-1)?.disk, disk);
  assert.equal(confined.diskWatch, true);
});

test("each program gets an identity of its own with its run's folders only, and gives both back", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const { b, host } = await ready(p);
  const isolation = new Isolation(supervisor, [b]);
  await isolation.prepare();
  const granted: Grant[][] = [];
  for (const [role, run] of [["implementer", "R1"], ["implementer", "R1"], ["reviewer", "R2"]] as const) {
    const w = workload(p, role, run);
    const started = isolation.start(w, { filesystem: "os", network: "os" });
    granted.push(host.profiles.get(launched(host).at(-1)!)!);
    const { result, usage, notStarted } = await started.done;
    assert.equal(notStarted, undefined);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /hello from/, "the program ran, with its guards read from the run's own folder");
    assert.equal(usage.backend, "windows-appcontainer");
    await b.settled();
  }
  const names = launched(host);
  assert.equal(new Set(names).size, 3, "no identity is used twice, not even by one run");
  assert.deepEqual(removed(host), names);
  assert.equal(host.profiles.size, 0);
  const runDir = join(p.root, "runs", "R1");
  const copy = granted[0]!.at(-1)!.path;
  assert.ok(isWithin(NODE_DIR, copy), "the Node a sandbox runs is NEXUS's own copy, which it may only read");
  assert.deepEqual(readFileSync(join(copy, "node.exe")), readFileSync(process.execPath));
  assert.deepEqual(granted[0]!.map((g) => [g.path, g.access]), [[join(p.root, "workspaces", "P1"), "write"], [join(runDir, "home"), "write"], [join(runDir, "runtime"), "read"], [copy, "read"]]);
  assert.equal(granted[2]!.find((g) => g.path.endsWith("snapshot"))?.access, "read");
  assert.equal(readFileSync(join(runDir, "runtime", "sandbox-guard.mts"), "utf8"), readFileSync(join(import.meta.dirname, "..", "..", "src", "execution", "sandbox-guard.mts"), "utf8"));
});

test("programs of two projects, two assignments and a reviewer share no identity and no writable folder", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const { b, host } = await ready(p);
  const running = [
    b.confine(workload(p, "implementer", "R1", "P1")),
    b.confine(workload(p, "implementer", "R2", "P2", { owner: { projectId: "P2", assignmentId: "A-2", runId: "R2", role: "implementer" } })),
    b.confine(workload(p, "reviewer", "R3", "P1")),
    b.confine(workload(p, "implementer", "R1", "P1")), // a second program of the first run, beside it
  ];
  const names = launched(host);
  assert.equal(new Set(names).size, 4);
  const grants = names.map((name) => host.profiles.get(name)!);
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) assert.equal(conflicting(grants[i]!, grants[j]!), false, `${i} and ${j}`);
  // Two programs of one run do share its folders, under two identities.
  assert.deepEqual(grants[3], grants[0]);
  for (const c of running) c.measure({ outcome: "exited", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputBytes: 0 });
  await b.settled();
  assert.equal(host.profiles.size, 0);
});

test("a second run is not given a workspace another run's program may write, until that program has ended", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const { b, host } = await ready(p);
  const first = b.confine(workload(p, "implementer", "R1"));
  assert.throws(() => b.confine(workload(p, "implementer", "R2")), { code: "ISOLATION_UNAVAILABLE", message: /another run/ });
  assert.equal(launched(host).length, 1);
  first.measure({ outcome: "exited", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputBytes: 0 });
  await b.settled();
  b.confine(workload(p, "implementer", "R2")).measure({ outcome: "exited", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputBytes: 0 });
  await b.settled();
  assert.equal(host.profiles.size, 0);
});

test("what an AppContainer cannot give is refused, not weakened: servers without NEXUS's gateway and loopback ports", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const { b, host } = await ready(p);
  const before = host.operations.length;
  assert.throws(() => b.confine(workload(p, "implementer", "R1", "P1", { kind: "server" })), { code: "ISOLATION_UNAVAILABLE", message: /server/ });
  assert.throws(() => b.confine(workload(p, "implementer", "R1", "P1", { network: { connect: [5000] } })), { code: "ISOLATION_UNAVAILABLE", message: /loopback/ });
  assert.throws(() => b.confine(workload(p, "implementer", "R1", "P1", { kind: "server", network: { gateway: true, connect: [5000] } })), { code: "ISOLATION_UNAVAILABLE", message: /loopback/ });
  assert.equal(host.operations.length, before, "nothing was launched for a refused one");
  // With the gateway a server is started, with the two pipes, and no network of its own (SIMULATED: nothing is confined).
  const confined = b.confine(workload(p, "implementer", "R1", "P1", { kind: "server", network: { gateway: true } }));
  assert.equal(confined.spec.pipes, true);
  assert.equal(host.operations.at(-1)!.startsWith("launch "), true);
  confined.measure({ outcome: "exited", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputBytes: 0 });
  await b.settled();
  assert.equal(host.profiles.size, 0);
});

// ---- clean-up and recovery ------------------------------------------------------------------------------------------

test("identities left by a NEXUS that died are removed at the next start, and so are unrecorded ones of this installation", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const host = syntheticHost();
  const { b } = await ready(p, host);
  b.confine(workload(p, "implementer", "R1"));
  b.confine(workload(p, "reviewer", "R2"));
  const left = launched(host);
  await b.close(); // as if it had died: its record stays, its lock does not
  const unrecorded = `NEXUS.${INSTALLATION}.i.000000000000000000000000`;
  const foreign = "NEXUS.11111111.i.000000000000000000000000";
  host.profiles.set(unrecorded, []);
  host.profiles.set(foreign, []);
  host.operations.length = 0;
  const next = backend(p, host);
  await next.prepare();
  assert.equal(next.report().state, "ready", next.report().detail);
  for (const name of [...left, unrecorded]) assert.ok(removed(host).includes(name), name);
  // With no record of what it was granted, it is still taken off what every identity is granted: NEXUS's copy of Node.
  const copies = readdirSync(NODE_DIR).map((folder) => join(NODE_DIR, folder));
  assert.deepEqual(host.removedFrom.get(unrecorded), copies);
  assert.ok(copies.length > 0);
  assert.ok(host.profiles.has(foreign), "another installation's identity is not NEXUS's to remove");
});

test("a removal that fails is remembered, reported, and tried again", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const host = syntheticHost();
  const { b } = await ready(p, host);
  const confined = b.confine(workload(p, "implementer", "R1"));
  const [name] = launched(host);
  host.failRemovals = 1;
  confined.measure({ outcome: "exited", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputBytes: 0 });
  await b.settled();
  assert.ok(host.profiles.has(name!));
  assert.match(b.report().warnings?.join(" ") ?? "", /could not be removed/);
  await b.release([join(p.root, "workspaces", "P1")], { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" });
  assert.equal(host.profiles.has(name!), false, "tried again when the workspace is closed");
});

test("closing a workspace takes back what a program that never ran was about to be given", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const { b, host } = await ready(p);
  b.confine(workload(p, "implementer", "R1")); // started by nobody: measure() never comes
  await b.release([join(p.root, "workspaces", "P1")], { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" });
  assert.equal(host.profiles.size, 0);
  b.confine(workload(p, "implementer", "R2"));
});

test("a program NEXUS could not start gives back at once what it was about to be given", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const { b, host } = await ready(p);
  const full = new Isolation(new ProcessSupervisor({ maxTotal: 0 }), [b]);
  await full.prepare();
  assert.throws(() => full.start(workload(p, "implementer", "R1"), { filesystem: "os", network: "os" }), { code: "LIMIT_REACHED" });
  await b.settled();
  assert.equal(host.profiles.size, 0, "no identity is left");
  b.confine(workload(p, "implementer", "R2")); // the workspace is not held for a program that never was
});

// ---- selection ------------------------------------------------------------------------------------------------------

test("only a policy that demands the operating system for files and network selects it; nothing weaker stands in", { skip, timeout: 120_000 }, async () => {
  const p = place();
  const { b } = await ready(p);
  const job = fakeBackend({ id: "windows-job", enforces: { filesystem: "application", network: "application" } });
  const isolation = new Isolation(supervisor, [job, b]);
  await isolation.prepare();
  assert.equal(isolation.select(defaultPolicy("win32", {})).id, "windows-job");
  const demanded = defaultPolicy("win32", activationDemand({ mode: "required", installation: INSTALLATION }));
  assert.equal(isolation.select(demanded).id, "windows-appcontainer");
  const without = new Isolation(supervisor, [job]);
  await without.prepare();
  assert.throws(() => without.select(demanded), { code: "ISOLATION_UNAVAILABLE", message: /does not give filesystem, network/ });
});
