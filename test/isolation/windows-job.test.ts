// R15 (NEXUS-07): what the job backend calls verified. Each guarantee is tried against a hostile little program when the
// backend is prepared, and the helper looks at every program it starts before that program runs. A helper that does not
// do what it should is refused: shown here with copies of the helper that have one thing taken out.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProcessSupervisor, baseEnv, type ProcessResult, type ProcessSpec } from "../../src/execution/process.ts";
import { HELPER_SOURCE, buildJobhost, jobSpec, readJobReport, type JobSettings } from "../../src/isolation/jobhost.ts";
import { windowsJobBackend } from "../../src/isolation/windows-job.ts";
import { tempDir } from "../../testkit/tmp.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };

const supervisor = new ProcessSupervisor();
const work = tempDir("job-selftest-");
after(async () => { await supervisor.terminateAll(); work.cleanup(); });

/** A copy of the helper's source with each `from` replaced, which must be there exactly once. */
function altered(name: string, ...changes: Array<[string, string]>): string {
  let text = readFileSync(HELPER_SOURCE, "utf8");
  for (const [from, to] of changes) {
    assert.equal(text.split(from).length, 2, `the helper's source holds ${JSON.stringify(from)} once`);
    text = text.replace(from, to);
  }
  const path = join(work.dir, `${name}.cs`);
  writeFileSync(path, text);
  return path;
}
const NO_MEMORY_CAP: [string, string] = ["limit.Basic.LimitFlags = 0x2000 | 0x200 | 0x8 | 0x400;", "limit.Basic.LimitFlags = 0x2000 | 0x8 | 0x400;"];
const NO_PROCESS_CAP: [string, string] = ["limit.Basic.LimitFlags = 0x2000 | 0x200 | 0x8 | 0x400;", "limit.Basic.LimitFlags = 0x2000 | 0x200 | 0x400;"];
const KEEPS_PRIVILEGES: [string, string] = ["CreateRestrictedToken(own, 1 /* DISABLE_MAX_PRIVILEGE */", "CreateRestrictedToken(own, 0"];
const NO_LOOK: [string, string] = ["      Verify(job, pi.hProcess, asked);\n", ""];
const NOTIFICATIONS_LOST: [string, string] = ["if (hit != null && !hits.Contains(hit)) hits.Add(hit);", ""];

async function prepared(name: string, source?: string) {
  const backend = windowsJobBackend({ dir: join(work.dir, name), ...(source ? { source } : {}) });
  await backend.prepare();
  return backend.report();
}

test("preparing tries each guarantee against a program, and says which it tried", { skip, timeout: 120_000 }, async () => {
  const report = await prepared("real");
  assert.equal(report.state, "ready", report.detail);
  assert.equal(report.verified, true);
  assert.deepEqual(report.checks?.map((c) => [c.name, c.passed]), [
    ["writes inside its folder, and nowhere else", true],
    ["the helper's report is out of its reach", true],
    ["memory cap", true],
    ["process cap", true],
    ["nothing it started outlives it", true],
  ]);
});

// A-F2 (NEXUS-07 review): every program runs as the same user at low integrity, so the report has to say what that leaves
// within reach of a program that has got past the in-program rules. Saying it is all this does: it is not prevented.
test("the report says that one project's program can reach another's running program", { skip, timeout: 120_000 }, async () => {
  const report = await prepared("real");
  assert.match(report.detail, /past those in-program rules, one project's program can open another project's running program, run code in it and end it/);
  // Review A recheck: the reach is wider than NEXUS's own programs, and a write refused directly can go through one.
  assert.match(report.detail, /any other program of yours that runs at low integrity and does not protect itself/);
});

// Low integrity refuses writes to what is not labelled low. Windows labels some places of the user's so itself, so "your own
// files" would say too much.
test("the report says which writes Windows refuses, and that some places of the user's are not among them", { skip, timeout: 120_000 }, async () => {
  const report = await prepared("real");
  assert.match(report.detail, /writes to anything not labelled for low-integrity programs/);
  assert.match(report.detail, /AppData\\LocalLow/);
  assert.doesNotMatch(report.detail, /writes to your own files/);
});

async function refused(name: string, change: [string, string], why: RegExp): Promise<void> {
  const report = await prepared(name, altered(name, change));
  assert.equal(report.state, "unavailable", `${name}: ${report.detail}`);
  assert.equal(report.verified, false, name);
  assert.match(report.detail, why, name);
}

test("a helper that sets no memory cap, or no process cap, is not offered", { skip, timeout: 240_000 }, async () => {
  await refused("memory", NO_MEMORY_CAP, /limits/);
  await refused("processes", NO_PROCESS_CAP, /limits/);
});

// NEXUS-08: started without administrator rights, this process holds only traversal, so a helper cannot leave a program
// any other privilege and there is nothing for the trial to find. That is reported as not tried, not as passed.
test("a helper that leaves the privileges is not offered", { skip, timeout: 240_000 }, async (t) => {
  const held = spawnSync(join(process.env.SystemRoot!, "System32", "whoami.exe"), ["/priv", "/fo", "csv", "/nh"], { encoding: "utf8" });
  assert.equal(held.status, 0, held.stderr);
  if (!/"Se(?!ChangeNotifyPrivilege")\w+Privilege"/.test(held.stdout)) return t.skip("this process holds no privilege that a helper could leave behind");
  await refused("privileges", KEEPS_PRIVILEGES, /privilege/);
});

test("if the helper did not look, the trial itself finds the missing cap", { skip, timeout: 240_000 }, async () => {
  for (const [name, change, failed] of [["memory-unseen", NO_MEMORY_CAP, "memory cap"], ["processes-unseen", NO_PROCESS_CAP, "process cap"]] as const) {
    const report = await prepared(name, altered(name, change, NO_LOOK));
    assert.equal(report.state, "unavailable", `${name}: ${report.detail}`);
    assert.equal(report.checks?.find((c) => c.name === failed)?.passed, false, `${name}: ${JSON.stringify(report.checks)}`);
  }
});

const NO_UI_LIMITS: [string, string] = ['if (ui != 0) Check(SetInformationJobObject(job, 4, Struct(new UI_RESTRICTIONS { Classes = ui }), 4), "user-interface limits");', ""];
const AS_IF_IN_A_JOB: [string, string] = ['Check(IsProcessInJob(pi.hProcess, IntPtr.Zero, out outer), "job");', "outer = true;"];

test("a helper that leaves out the user-interface limits is not offered", { skip, timeout: 120_000 }, async () => {
  const report = await prepared("no-ui", altered("no-ui", NO_UI_LIMITS));
  assert.equal(report.state, "unavailable", report.detail);
  assert.match(report.detail, /limits/);
});

test("the report says whether agent programs' jobs have the user-interface limits", { skip, timeout: 240_000 }, async () => {
  const held = await prepared("real");
  assert.match(held.detail, /user-interface limits/);
  assert.deepEqual(held.warnings?.filter((w) => /user-interface/.test(w)), []);
  const refused = await prepared("in-a-job", altered("in-a-job", AS_IF_IN_A_JOB));
  assert.equal(refused.state, "ready", refused.detail);
  assert.doesNotMatch(refused.detail, /user-interface limits/);
  assert.match(refused.warnings?.join(" ") ?? "", /user-interface limits.*inside another Windows job/);
});

// Windows does not promise to deliver a job's notifications of a limit reached: the trials look at what the programs could do.
test("a lost notification does not take the backend away", { skip, timeout: 120_000 }, async () => {
  const report = await prepared("no-notifications", altered("no-notifications", NOTIFICATIONS_LOST));
  assert.equal(report.state, "ready", report.detail);
});

test("every program is looked at before it runs, and the report names what was seen", { skip, timeout: 60_000 }, async () => {
  const built = await buildJobhost(supervisor, { dir: join(work.dir, "look") });
  assert.ok(built.ok);
  const dir = join(work.dir, "look-run");
  const inside = join(dir, "inside");
  mkdirSync(inside, { recursive: true });
  for (const [token, checked] of [
    ["restricted-low", ["in-job", "limits", "integrity", "administrators", "privileges"]],
    ["inherited", ["in-job", "limits"]],
  ] as const) {
    const report = join(dir, `${token}.json`);
    const inner: ProcessSpec = { executable: process.execPath, args: ["-e", ""], cwd: inside, env: baseEnv(inside), owner, kind: "command", timeoutMs: 30_000 };
    const settings: JobSettings = { memoryMb: 512, cpuPercent: 50, processes: 4, durationMs: 30_000, token, writable: [], reportPath: report };
    const result: ProcessResult = await supervisor.start(jobSpec(built.exe, inner, settings)).done;
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(readJobReport(report)?.checked, checked);
  }
});

// A-F3 (NEXUS-07 review): at recovery the self-test of this start may have failed, or there may be no helper at all. What an
// earlier NEXUS labelled must not stay writable without a word.
test("a backend that is not ready still takes the labels off", { skip, timeout: 240_000 }, async () => {
  const built = await buildJobhost(supervisor, { dir: join(work.dir, "left-helper") });
  assert.ok(built.ok);
  const dir = join(work.dir, "left");
  const inside = join(dir, "inside"), home = join(dir, "home");
  for (const d of [inside, home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(inside, "kept.txt"), "x");
  // Without the permission model: only Windows stands between the program and the file.
  const append = async (folder: string) => {
    const inner: ProcessSpec = { executable: process.execPath, args: ["-e", "require('node:fs').appendFileSync(process.argv[1], 'x')", join(inside, "kept.txt")], cwd: folder, env: baseEnv(folder), owner, kind: "command", timeoutMs: 30_000 };
    const settings: JobSettings = { memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 30_000, token: "restricted-low", writable: [folder], reportPath: join(dir, "report.json") };
    return (await supervisor.start(jobSpec(built.exe, inner, settings)).done).exitCode;
  };
  assert.equal(await append(inside), 0, "labelled and written, as by an earlier run");
  assert.equal(await append(home), 0, "and still labelled for a program given another folder");
  const unready = windowsJobBackend({ dir: join(work.dir, "unready"), source: altered("unready", NO_MEMORY_CAP) });
  await unready.prepare();
  assert.equal(unready.report().state, "unavailable");
  await unready.release!([inside], owner);
  assert.notEqual(await append(home), 0, "the label is gone");
  assert.equal(readFileSync(join(inside, "kept.txt"), "utf8"), "xxx");
});

test("a backend with no job host says that no label was removed", { skip, timeout: 60_000 }, async () => {
  const none = windowsJobBackend({ dir: join(work.dir, "none"), compiler: join(work.dir, "no-compiler.exe") });
  await none.prepare();
  await assert.rejects(none.release!([work.dir], owner), { code: "ISOLATION_UNAVAILABLE", message: /no low label .* was removed: .*compiler/ });
});
