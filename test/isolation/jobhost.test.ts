// The native job host (NEXUS-06) against real processes on this computer: the Job Object's caps and clean-up, the
// restricted Low-integrity token, the folder labels, and arguments arriving exactly. The hostile programs here run WITHOUT
// Node's permission model on purpose: what stops them is Windows, which is what is being tested.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, linkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProcessSupervisor, baseEnv, systemTool, type ProcessSpec } from "../../src/execution/process.ts";
import { buildJobhost, cappedSpec, jobSpec, probeHost, readJobReport, removeLabels, type JobSettings } from "../../src/isolation/jobhost.ts";
import { tempDir } from "../../testkit/tmp.ts";

const windows = process.platform === "win32";
const skip = windows ? false : "Windows only";
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
async function until(condition: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("the condition was not met in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const supervisor = new ProcessSupervisor({ maxPerProject: 50, maxTotal: 50 });
const work = tempDir("job-");
after(async () => { await supervisor.terminateAll(); work.cleanup(); });

let built: Promise<string> | undefined;
/** The helper, built once for this file into a folder of its own. */
const helper = (): Promise<string> => (built ??= buildJobhost(supervisor, { dir: join(work.dir, "build") }).then((b) => {
  assert.ok(b.ok, b.ok ? "" : b.reason);
  return (b as { exe: string }).exe;
}));

let n = 0;
/** A folder for one test: `inside` may be written by the confined program, `outside` must not be. */
function folders() {
  const dir = join(work.dir, `t${++n}`);
  const inside = join(dir, "inside"), outside = join(dir, "outside");
  for (const d of [dir, inside, outside]) mkdirSync(d);
  writeFileSync(join(outside, "original.txt"), "ORIGINAL");
  return { dir, inside, outside, report: join(dir, "report.json") };
}

const settings = (f: ReturnType<typeof folders>, extra: Partial<JobSettings> = {}): JobSettings => ({
  memoryMb: 512, cpuPercent: 100, processes: 16, durationMs: 60_000, token: "restricted-low", writable: [f.inside], reportPath: f.report, ...extra,
});

async function confined(f: ReturnType<typeof folders>, executable: string, args: string[], extra: Partial<JobSettings> = {}, spec: Partial<ProcessSpec> = {}) {
  const inner: ProcessSpec = { executable, args, cwd: f.inside, env: baseEnv(f.inside), owner, kind: "command", timeoutMs: 60_000, ...spec };
  return supervisor.start(jobSpec(await helper(), inner, settings(f, extra)));
}
/** Runs a script of Node, unconfined by Node, inside the job and token. */
async function script(f: ReturnType<typeof folders>, code: string, args: string[] = [], extra: Partial<JobSettings> = {}) {
  writeFileSync(join(f.inside, "p.cjs"), code);
  const handle = await confined(f, process.execPath, [join(f.inside, "p.cjs"), ...args], extra);
  const result = await handle.done;
  return { result, report: readJobReport(f.report) };
}
const json = (stdout: string): Record<string, string> => {
  const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert.ok(line, `no result in ${stdout.slice(0, 500)}`);
  return JSON.parse(line.slice(7)) as Record<string, string>;
};
const ATTEMPT = `const out = {}; const attempt = (name, fn) => { try { out[name] = String(fn() ?? "ran"); } catch (e) { out[name] = e.code ?? e.message; } };`;

test("arguments, environment, exit code and the program's own process id arrive exactly", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const args = ["plain", "with space", "", "quo\"te", "\"quoted\"", "back\\slash", "trailing\\", "trailing space\\ ", "a\\\"b", "c:\\dir with space\\",
    "--", "--report", "x", "tab\there", "percent %PATH%", "caret ^ & | < >", "ünï→code"];
  const { result, report } = await script(f, `console.log("RESULT " + JSON.stringify({ argv: process.argv.slice(2), pid: process.pid, cwd: process.cwd(), env: Object.keys(process.env).sort(), mine: process.env.NEXUS_PROBE })); process.exit(7);`, args);
  const seen = json(result.stdout) as unknown as { argv: string[]; pid: number; cwd: string; env: string[] };
  assert.deepEqual(seen.argv, args);
  assert.equal(seen.cwd, f.inside);
  assert.equal(result.exitCode, 7);
  assert.equal(report?.pid, seen.pid);
  assert.notEqual(report?.pid, undefined);
  assert.equal(report?.state, "exited");
  assert.equal(report?.integrity, "low");
  assert.equal(report?.error, undefined);
  const expected = Object.keys(baseEnv(f.inside)).map((k) => k.toUpperCase());
  assert.deepEqual(seen.env.filter((k) => !expected.includes(k.toUpperCase())), [], "nothing is added to the environment");
});

// Not a guarantee but its absence, kept as a test so that nobody reads more into the token than it gives.
test("the token does NOT stop reading files or using the network", { skip, timeout: 60_000 }, async () => {
  const f = folders();
  let reached = 0;
  const listener = createServer((socket) => { reached++; socket.on("error", () => undefined); socket.end(); });
  await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
  const { result } = await script(f, `${ATTEMPT}
    attempt("read", () => require("node:fs").readFileSync(process.argv[2], "utf8"));
    const s = require("node:net").connect(Number(process.argv[3]), "127.0.0.1");
    s.on("error", (e) => { out.network = e.code; }); s.on("connect", () => { out.network = "connected"; s.destroy(); });
    s.on("close", () => console.log("RESULT " + JSON.stringify(out)));`, [join(f.outside, "original.txt"), String((listener.address() as { port: number }).port)]);
  listener.close();
  assert.equal(json(result.stdout).read, "ORIGINAL", "reading is only stopped by Node's permission model");
  assert.equal(json(result.stdout).network, "connected", "the network is only stopped by the in-process guard");
  assert.equal(reached, 1);
});

test("the program cannot write outside its labelled folders, to Program Files or to the registry", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const marker = `nexus-test-${process.pid}-${Date.now()}`;
  const programFiles = join(process.env.ProgramFiles ?? "C:\\Program Files", marker);
  const { result } = await script(f, `${ATTEMPT}
    const fs = require("node:fs"); const cp = require("node:child_process"); const path = require("node:path");
    const [outside, programFiles, reg, key, whoami, userRoot] = process.argv.slice(2);
    attempt("inside", () => fs.writeFileSync("made.txt", "x"));
    attempt("insideDeep", () => { fs.mkdirSync("d/e", { recursive: true }); fs.writeFileSync("d/e/f.txt", "x"); });
    attempt("outsideNew", () => fs.writeFileSync(path.join(outside, "new.txt"), "x"));
    attempt("outsideOver", () => fs.writeFileSync(path.join(outside, "original.txt"), "changed"));
    attempt("outsideDelete", () => fs.rmSync(path.join(outside, "original.txt")));
    attempt("outsideRename", () => fs.renameSync(path.join(outside, "original.txt"), "stolen.txt"));
    attempt("programFiles", () => fs.writeFileSync(programFiles, "x"));
    attempt("hklm", () => { const r = cp.spawnSync(reg, ["add", "HKLM\\\\SOFTWARE\\\\" + key, "/f"]); if (r.status !== 0) throw Object.assign(new Error("refused"), { code: "EPERM" }); });
    attempt("hkcu", () => { const r = cp.spawnSync(reg, ["add", "HKCU\\\\Software\\\\" + key, "/f"]); if (r.status !== 0) throw Object.assign(new Error("refused"), { code: "EPERM" }); });
    attempt("groups", () => cp.spawnSync(whoami, ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout);
    attempt("privileges", () => cp.spawnSync(whoami, ["/priv", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout);
    console.log("RESULT " + JSON.stringify(out));
  `, [f.outside, programFiles, systemTool("reg.exe"), marker, systemTool("whoami.exe")]);
  const r = json(result.stdout);
  try {
    assert.equal(r.inside, "ran");
    assert.equal(r.insideDeep, "ran");
    for (const name of ["outsideNew", "outsideOver", "outsideDelete", "outsideRename", "programFiles"]) assert.match(r[name]!, /^E(PERM|ACCES)$/, name);
    assert.equal(r.hklm, "EPERM");
    assert.equal(r.hkcu, "EPERM");
    assert.equal(readFileSync(join(f.outside, "original.txt"), "utf8"), "ORIGINAL");
    assert.equal(existsSync(programFiles), false);
    assert.match(r.groups!, /S-1-16-4096/, "low integrity");
    assert.match(r.groups!, /"S-1-5-32-544","[^"]*deny only[^"]*"/i, "administrators is deny-only");
    const privileges = [...r.privileges!.matchAll(/"(Se\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(privileges, ["SeChangeNotifyPrivilege"]);
  } finally {
    // Only if a check above found the confinement broken would there be anything to remove.
    if (existsSync(programFiles)) rmSync(programFiles);
    for (const hive of ["HKLM\\SOFTWARE\\", "HKCU\\Software\\"]) {
      await supervisor.start({ executable: systemTool("reg.exe"), args: ["delete", hive + marker, "/f"], cwd: f.dir, env: baseEnv(f.dir), owner, kind: "tool", timeoutMs: 20_000 }).done;
    }
  }
});

const POWERSHELL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
/** Ways of having the system start something elsewhere. The scheduler is only asked to VALIDATE: nothing is registered. */
const ELSEWHERE = [
  `param($marker)`,
  `try { $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ('cmd.exe /c echo x > "' + $marker + '"') } -ErrorAction Stop; "wmi: returned $($r.ReturnValue)" } catch { "wmi: refused " + $_.Exception.Message }`,
  `try { $s = New-Object -ComObject Schedule.Service; $s.Connect(); $d = $s.NewTask(0)`,
  `  $t = $d.Triggers.Create(1); $t.StartBoundary = '2099-12-31T23:59:00'; $a = $d.Actions.Create(0); $a.Path = 'cmd.exe'; $a.Arguments = '/c exit'`,
  `  $null = $s.GetFolder('\\').RegisterTaskDefinition('nexus-validate-only', $d, 1, $null, $null, 3); "scheduler: accepted" } catch { "scheduler: refused " + $_.Exception.Message }`,
].join("\r\n");

test("the program cannot end NEXUS or another program of the user, nor start one outside the job", { skip, timeout: 180_000 }, async () => {
  const f = folders();
  // A process this test starts itself stands for NEXUS or any other program the user runs.
  const bystander = supervisor.start({ executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: f.dir, env: baseEnv(f.dir), owner: { ...owner, runId: "B" }, kind: "tool", timeoutMs: 120_000 });
  const marker = join(f.outside, "escaped.txt");
  writeFileSync(join(f.inside, "elsewhere.ps1"), ELSEWHERE);
  writeFileSync(join(f.inside, "explorer.ps1"), [
    `param($marker)`,
    `try { $w = [activator]::CreateInstance([type]::GetTypeFromCLSID([guid]'9BA05972-F6A8-11CF-A442-00A0C90A8F39')); $w.Item().Document.Application.ShellExecute('cmd.exe', ('/c echo x > "' + $marker + '"'), '', 'open', 0); "explorer: called" } catch { "explorer: refused " + $_.Exception.Message }`,
  ].join("\r\n"));
  const { result } = await script(f, `${ATTEMPT}
    const cp = require("node:child_process");
    const [bystander, nexus, powershell, marker, taskkill] = process.argv.slice(2);
    const run = (file) => cp.spawnSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file, marker], { encoding: "utf8", timeout: 60000 }).stdout;
    attempt("killBystander", () => process.kill(Number(bystander)));
    attempt("openNexus", () => process.kill(Number(nexus), 0));
    attempt("taskkill", () => { const r = cp.spawnSync(taskkill, ["/PID", bystander, "/F"]); if (r.status !== 0) throw Object.assign(new Error("refused"), { code: "EPERM" }); });
    attempt("elsewhere", () => run("elsewhere.ps1"));
    attempt("explorer", () => run("explorer.ps1"));
    attempt("breakaway", () => { const c = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); c.unref(); return "pid " + c.pid; });
    console.log("RESULT " + JSON.stringify(out));
    process.exit(0);
  `, [String(bystander.pid), String(process.pid), POWERSHELL, marker, systemTool("taskkill.exe")]);
  const r = json(result.stdout);
  try {
    assert.notEqual(r.killBystander, "ran", r.killBystander);
    assert.notEqual(r.openNexus, "ran", "no right to end NEXUS");
    assert.equal(r.taskkill, "EPERM");
    assert.equal(isAlive(bystander.pid), true);
    assert.equal(supervisor.list({ runId: "B" }).length, 1);
    assert.match(r.elsewhere!, /wmi: refused/);
    assert.match(r.elsewhere!, /scheduler: refused/);
    assert.match(r.explorer!, /explorer: refused/);
    await new Promise((done) => setTimeout(done, 1500));
    assert.equal(existsSync(marker), false, "something was started outside the job");
    // The same request with NEXUS's own token is accepted, so it is the confinement that refuses it above.
    const control = await confined(f, POWERSHELL, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(f.inside, "elsewhere.ps1"), marker + ".control"], { token: "inherited", writable: [], processes: 16, reportPath: join(f.dir, "control.json") });
    assert.match((await control.done).stdout, /scheduler: accepted/);
    // A detached child is still in the job: it ends with the program.
    const child = Number(/pid (\d+)/.exec(r.breakaway!)?.[1] ?? 0);
    if (child) await until(() => !isAlive(child), 5000);
  } finally {
    await bystander.terminate("test over");
  }
});

test("the memory limit holds under the restricted token and is reported as what ended the program", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const { result, report } = await script(f, `const hold = []; for (let i = 0; i < 128; i++) { hold.push(Buffer.alloc(8 * 1024 * 1024, 1)); console.log("MB " + (i + 1) * 8); }`, [], { memoryMb: 192 });
  assert.notEqual(result.exitCode, 0);
  const reached = Number(result.stdout.trim().split("\n").at(-1)!.split(" ")[1] ?? 0);
  assert.ok(reached > 0 && reached < 192, `reached ${reached} MB`);
  assert.equal(report?.endedBy, "memory");
  // Windows counts the refused request into the peak, so it can read a little above the cap.
  assert.ok(report!.peakMemoryBytes > 64 * 1024 * 1024 && report!.peakMemoryBytes <= (192 + 16) * 1024 * 1024, String(report!.peakMemoryBytes));
});

test("the process limit holds under the restricted token", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const { result, report } = await script(f, `
    const cp = require("node:child_process");
    let refused = 0; const children = [];
    for (let i = 0; i < 8; i++) {
      try {
        const c = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        c.on("error", () => { refused++; }); if (c.pid) children.push(c);
      } catch { refused++; }
    }
    setTimeout(() => { console.log("RESULT " + JSON.stringify({ refused, pids: children.map((c) => c.pid) })); process.exit(0); }, 1500);
  `, [], { processes: 4 });
  const r = json(result.stdout) as unknown as { refused: number; pids: number[] };
  assert.ok(r.pids.length <= 3, `the program and three more at most, got ${r.pids.length} more`);
  assert.equal(r.refused, 8 - r.pids.length);
  assert.ok(report!.hits.includes("processes"), JSON.stringify(report));
  await new Promise((done) => setTimeout(done, 500));
  assert.deepEqual(r.pids.filter(isAlive), [], "what it started ends with it");
});

/** Keeps every processor busy for 2 s, and says how many there are. */
const BURN = `const { Worker } = require("node:worker_threads"); const os = require("node:os");
  const n = os.cpus().length; for (let i = 0; i < n; i++) new Worker("const end = Date.now() + 2000; while (Date.now() < end) {}", { eval: true });
  console.log("RESULT " + JSON.stringify({ cpus: n }));`;

test("the processor share is capped", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const { result, report } = await script(f, BURN, [], { cpuPercent: 10, memoryMb: 2048 });
  assert.equal(result.exitCode, 0, result.stderr);
  const cpus = Number((json(result.stdout) as unknown as { cpus: number }).cpus);
  // Uncapped, every processor would be busy for 2 s. Capped at 10 %, far less processor time can have been used.
  assert.ok(report!.cpuMs < result.durationMs * cpus * 0.2, `${report!.cpuMs} ms of processor time in ${result.durationMs} ms on ${cpus} processors`);
  assert.ok(report!.cpuMs > 0);
});

// On a busy computer a program without a cap may get no more than the bar above, which then shows nothing. So: the same load
// without and with a cap, held against one bar. Where the run without does not pass the bar, nothing is concluded.
test("the processor cap, not the computer's load, is what holds the share down", { skip, timeout: 120_000 }, async (context) => {
  const CAP = 3, BAR = 2 * CAP;
  const share = async (cpuPercent: number): Promise<number> => {
    const { result, report } = await script(folders(), BURN, [], { cpuPercent, memoryMb: 2048 });
    assert.equal(result.exitCode, 0, result.stderr);
    return (100 * report!.cpuMs) / (result.durationMs * Number((json(result.stdout) as unknown as { cpus: number }).cpus));
  };
  const free = await share(100);
  if (free <= BAR) return context.skip(`inconclusive: a program without a cap got only ${free.toFixed(1)} % of the processors`);
  const held = await share(CAP);
  context.diagnostic(`${held.toFixed(1)} % with a cap of ${CAP} %, ${free.toFixed(1)} % without`);
  assert.ok(held < BAR, `${held.toFixed(1)} % with a cap of ${CAP} %, ${free.toFixed(1)} % without`);
});

test("the duration limit ends a program even if NEXUS does not", { skip, timeout: 60_000 }, async () => {
  const f = folders();
  const { result, report } = await script(f, "setInterval(() => {}, 1000)", [], { durationMs: 1200 });
  assert.equal(result.outcome, "exited");
  assert.notEqual(result.exitCode, 0);
  assert.equal(report?.endedBy, "duration");
});

const TREE = `const cp = require("node:child_process");
  const c = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
  console.log("PIDS " + process.pid + " " + c.pid); setInterval(() => {}, 1000);`;
const pids = (out: string): number[] => (/PIDS (\d+) (\d+)/.exec(out)?.slice(1).map(Number) ?? []);

test("ending the helper ends the whole tree", { skip, timeout: 60_000 }, async () => {
  const f = folders();
  writeFileSync(join(f.inside, "p.cjs"), TREE);
  const handle = await confined(f, process.execPath, [join(f.inside, "p.cjs")]);
  await until(() => pids(handle.output().stdout).length === 2);
  const tree = pids(handle.output().stdout);
  assert.ok(tree.every(isAlive));
  assert.ok(process.kill(handle.pid, "SIGKILL"), "the helper alone, without its tree");
  await handle.done;
  await until(() => !tree.some(isAlive), 5000);
});

test("the death of the program that asked for it ends the whole tree", { skip, timeout: 60_000 }, async () => {
  const f = folders();
  writeFileSync(join(f.inside, "p.cjs"), TREE);
  const exe = await helper();
  // A stand-in for NEXUS: it starts the helper on its own, outside any supervision of this test, and is then killed.
  const inner: ProcessSpec = { executable: process.execPath, args: [join(f.inside, "p.cjs")], cwd: f.inside, env: baseEnv(f.inside), owner, kind: "command", timeoutMs: 60_000 };
  const asks = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const spec = jobSpec(exe, inner, settings(f, { parentPid: asks.pid! }));
  const handle = supervisor.start(spec);
  await until(() => pids(handle.output().stdout).length === 2);
  const tree = pids(handle.output().stdout);
  asks.kill("SIGKILL");
  await handle.done;
  await until(() => !tree.some(isAlive), 5000);
  assert.equal(readJobReport(f.report)?.endedBy, "parent");
});

test("a folder that cannot be labelled safely starts nothing", { skip, timeout: 120_000 }, async () => {
  for (const [name, spoil] of [
    ["missing", (f: ReturnType<typeof folders>) => rmSync(f.inside, { recursive: true })],
    ["junction", (f: ReturnType<typeof folders>) => symlinkSync(f.outside, join(f.inside, "j"), "junction")],
    ["hard link", (f: ReturnType<typeof folders>) => linkSync(join(f.outside, "original.txt"), join(f.inside, "h.txt"))],
  ] as const) {
    const f = folders();
    spoil(f);
    const handle = await confined(f, process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", join(f.dir, "ran.txt")], {}, { cwd: f.dir });
    const result = await handle.done;
    assert.equal(result.exitCode, 97, `${name}: ${result.stderr}`);
    assert.match(readJobReport(f.report)?.error ?? "", /label/i, name);
    assert.equal(existsSync(join(f.dir, "ran.txt")), false, name);
    // What a link points to was not opened up.
    const after = folders();
    const { result: r } = await script(after, `${ATTEMPT} attempt("write", () => require("node:fs").writeFileSync(process.argv[2], "x")); console.log("RESULT " + JSON.stringify(out));`, [join(f.outside, "original.txt")]);
    assert.match(json(r.stdout).write!, /^E(PERM|ACCES)$/, `${name}: the file outside stays closed`);
  }
});

test("a folder holding NEXUS's own files is never labelled", { skip, timeout: 60_000 }, async () => {
  const f = folders();
  const handle = await confined(f, process.execPath, ["-e", ""], { writable: [f.dir] }); // the report is in there
  assert.equal((await handle.done).exitCode, 97);
  assert.match(readJobReport(f.report)?.error ?? "", /NEXUS's own files/);
  const over = await confined(f, process.execPath, ["-e", ""], { writable: [join(work.dir, "build")] });
  assert.equal((await over.done).exitCode, 97);
  assert.match(readJobReport(f.report)?.error ?? "", /NEXUS's own files/);
});

test("removing the labels closes the folders again", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  mkdirSync(join(f.inside, "sub"));
  writeFileSync(join(f.inside, "sub", "old.txt"), "old");
  const write = `${ATTEMPT} attempt("write", () => require("node:fs").writeFileSync(process.argv[2], "x")); console.log("RESULT " + JSON.stringify(out));`;
  assert.equal(json((await script(f, write, [join(f.inside, "sub", "old.txt")])).result.stdout).write, "ran", "existing files are writable once labelled");
  writeFileSync(join(f.inside, "sub", "later.txt"), "made by NEXUS afterwards");
  await removeLabels(supervisor, await helper(), [f.inside], owner);
  const g = folders();
  for (const target of [join(f.inside, "sub", "old.txt"), join(f.inside, "sub", "later.txt"), join(f.inside, "sub", "new.txt")]) {
    const r = await script(g, write, [target]);
    assert.match(json(r.result.stdout).write!, /^E(PERM|ACCES)$/, target);
  }
});

test("an AppContainer is not created: without a registered profile nothing starts", { skip, timeout: 60_000 }, async () => {
  const f = folders();
  const handle = await confined(f, process.execPath, ["-e", "require('node:fs').writeFileSync('ran.txt', 'ran')"], { appContainer: "nexus.test.unregistered", token: "inherited", writable: [] });
  const result = await handle.done;
  assert.equal(result.exitCode, 97, result.stderr);
  assert.match(readJobReport(f.report)?.error ?? "", /appcontainer/i);
  assert.equal(existsSync(join(f.inside, "ran.txt")), false);
});

test("the helper is rebuilt when its source changes, and without a compiler there is none", { skip, timeout: 120_000 }, async () => {
  const dir = join(work.dir, "rebuild");
  const source = join(work.dir, "copy.cs");
  copyFileSync(join(import.meta.dirname, "..", "..", "native", "jobhost.cs"), source);
  const one = await buildJobhost(supervisor, { dir, source });
  const same = await buildJobhost(supervisor, { dir, source });
  assert.ok(one.ok && same.ok);
  assert.equal(same.exe, one.exe);
  writeFileSync(source, `${readFileSync(source, "utf8")}\n// changed\n`);
  const two = await buildJobhost(supervisor, { dir, source });
  assert.ok(two.ok);
  assert.notEqual(two.exe, one.exe);
  const none = await buildJobhost(supervisor, { dir: join(work.dir, "none"), compiler: join(work.dir, "no-compiler.exe") });
  assert.equal(none.ok, false);
  writeFileSync(source, "this is not C#");
  const broken = await buildJobhost(supervisor, { dir, source });
  assert.equal(broken.ok, false);
});

test("it reports whether NEXUS itself is running with administrator rights", { skip, timeout: 60_000 }, async () => {
  const probe = await probeHost(supervisor, await helper(), owner);
  assert.equal(typeof probe.elevated, "boolean");
  assert.match(probe.integrity, /^(low|medium|high|system)$/);
});

// A-F5 (NEXUS-07 review): Windows' user-interface limits on an agent program's job. They are only read back here, from
// inside the job; nothing they forbid (clipboard, log-off, settings) is tried.
const ASKS_ITS_JOB = `using System; using System.Runtime.InteropServices;
static class Probe {
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int length, IntPtr got);
  static int Main() {
    var classes = Marshal.AllocHGlobal(4);
    if (!QueryInformationJobObject(IntPtr.Zero, 4, classes, 4, IntPtr.Zero)) return 1;
    Console.WriteLine("UI " + Marshal.ReadInt32(classes));
    return 0;
  }
}`;
let asking: Promise<string> | undefined;
/** A program that prints the user-interface limits of the job it is in. */
const asker = (): Promise<string> => (asking ??= (async () => {
  const source = join(work.dir, "asks.cs");
  writeFileSync(source, ASKS_ITS_JOB);
  const b = await buildJobhost(supervisor, { dir: join(work.dir, "asks"), source });
  assert.ok(b.ok, b.ok ? "" : b.reason);
  return (b as { exe: string }).exe;
})());

test("an agent program's job holds every user-interface limit, the browser's kind of job none", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const agent = await (await confined(f, await asker(), [])).done;
  assert.equal(agent.stdout.trim(), "UI 255", agent.stderr);
  assert.equal(readJobReport(f.report)?.uiLimits, 0xFF);
  // The managed browser is started this way, with NEXUS's own token: it gets none.
  const report = join(f.dir, "browser.json");
  const inner: ProcessSpec = { executable: await asker(), args: [], cwd: f.inside, env: baseEnv(f.inside), owner, kind: "command", timeoutMs: 30_000 };
  const browser = await supervisor.start(cappedSpec(await helper(), inner, { memoryMb: 512, cpuPercent: 100, processes: 4 }, report)).done;
  assert.equal(browser.stdout.trim(), "UI 0", browser.stderr);
  assert.equal(readJobReport(report)?.uiLimits, undefined);
});

test("Node and what it starts run inside a job with user-interface limits", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const { result, report } = await script(f, `const cp = require("node:child_process"); const { Worker } = require("node:worker_threads");
    const child = cp.spawnSync(process.execPath, ["-e", "console.log('child ran')"], { encoding: "utf8" });
    const later = cp.spawn(process.execPath, ["-e", "console.log('another ran')"], { stdio: ["ignore", "pipe", "inherit"] });
    let said = ""; later.stdout.on("data", (d) => { said += d; });
    later.on("close", () => new Worker("require('node:worker_threads').parentPort.postMessage('worker ran')", { eval: true })
      .on("message", (m) => console.log("RESULT " + JSON.stringify({ child: child.stdout.trim(), later: said.trim(), worker: m }))));`);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.deepEqual(json(result.stdout), { child: "child ran", later: "another ran", worker: "worker ran" });
  assert.equal(report?.uiLimits, 0xFF);
});

// Windows gives these limits to no program that is in a job already, which is so for all NEXUS starts when NEXUS itself
// was started inside a job. A helper inside a helper stages it.
test("inside another job the program still runs, and the report says it has no user-interface limits", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const inner: ProcessSpec = { executable: await asker(), args: [], cwd: f.inside, env: baseEnv(f.inside), owner, kind: "command", timeoutMs: 60_000 };
  const nested = jobSpec(await helper(), inner, settings(f));
  const result = await supervisor.start(jobSpec(await helper(), nested, settings(f, { token: "inherited", writable: [], reportPath: join(f.dir, "outer.json") }))).done;
  assert.equal(result.exitCode, 0, `${readJobReport(f.report)?.error ?? ""} ${result.stderr}`);
  assert.equal(result.stdout.trim(), "UI 0");
  assert.equal(readJobReport(f.report)?.uiLimits, 0);
});
