// NEXUS's launcher (tools/launch.ts, native/launch.cs; NEXUS-08, D2 and D3), against real processes on this computer:
// what passes through it, what rights the started program holds, Ctrl+C in a console of the test's own, and that nothing
// is left behind. The "computer's" runtime is used (NEXUS_RUNTIME=system): the one running the test.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectHostRights, parseAdministrators, parseGroups, parsePowers } from "../../src/host/elevation.ts";
import { RUNTIME_PIN } from "../../tools/runtime-pin.ts";
import { tempDir } from "../../testkit/tmp.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LAUNCH = join(ROOT, "tools", "launch.ts");
const skip = process.platform === "win32" ? false : "Windows only";
const work = tempDir("launch-");
const started: number[] = [];
after(() => {
  for (const pid of started) { try { process.kill(pid); } catch { /* gone */ } }
  work.cleanup();
});

const env = (more: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, NEXUS_RUNTIME: "system", ...more };
  for (const name of ["NEXUS_RIGHTS", "NEXUS_REQUIRE_STANDARD_RIGHTS", "NEXUS_STOP_CHANNEL"]) if (!(name in more)) delete e[name];
  delete e.NODE_TEST_CONTEXT;
  return e;
};
const NODE_ARGS = ["--disable-sigusr1", "--disable-warning=ExperimentalWarning", LAUNCH];
const launch = (args: string[], more: Record<string, string> = {}): SpawnSyncReturns<string> =>
  spawnSync(process.execPath, [...NODE_ARGS, ...args], { cwd: ROOT, env: env(more), encoding: "utf8", timeout: 150_000 });
const RIGHTS = ["inherit", "standard"];

test("arguments, output and the exit status pass through, with and without the rights", { timeout: 300_000 }, () => {
  const show = `process.stdout.write(JSON.stringify(process.argv.slice(1))+"\\n"); process.stderr.write("caf\\u00e9 \\u2713 to stderr\\n"); process.exit(7)`;
  const hard = ["a b", 'q"uote', "back\\slash\\", "", "--", "per%cent & amp|pipe", "ü€"];
  for (const rights of skip ? ["inherit"] : RIGHTS) {
    const r = launch(["--rights", rights, "--", "-e", show, "--", ...hard]);
    assert.equal(r.status, 7, `${rights}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)!), hard, rights);
    assert.match(r.stderr, /café ✓ to stderr/, rights);
  }
});

test("started for standard rights, the program and everything it starts have no administrator rights", { skip, timeout: 300_000 }, () => {
  const folder = join(work.dir, "made");
  const look = `
    const { spawnSync } = require("node:child_process"); const fs = require("node:fs"); const path = require("node:path");
    const own = spawnSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), ["/groups", "/priv", "/fo", "csv", "/nh"], { encoding: "utf8" });
    const grandchild = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.env.NEXUS_REQUIRE_STANDARD_RIGHTS)+' '+String(process.env.NEXUS_STOP_CHANNEL))"], { encoding: "utf8" });
    const git = spawnSync("git", ["--version"], { encoding: "utf8" });
    fs.mkdirSync(process.argv[1], { recursive: true }); fs.writeFileSync(path.join(process.argv[1], "f.txt"), "from the program");
    process.stdout.write(JSON.stringify({ whoami: own.stdout, grandchild: grandchild.stdout, git: git.stdout, exec: process.execPath }));
  `;
  const r = launch(["--rights", "standard", "--", "-e", look, folder]);
  assert.equal(r.status, 0, r.stderr);
  const seen = JSON.parse(r.stdout) as { whoami: string; grandchild: string; git: string; exec: string };
  assert.deepEqual(parseGroups(seen.whoami), { elevated: false, integrity: "medium" });
  assert.notEqual(parseAdministrators(seen.whoami), "enabled");
  assert.deepEqual(parsePowers(seen.whoami), []);
  assert.doesNotMatch(seen.whoami, /"Se(?!ChangeNotifyPrivilege)\w+Privilege"/, "every privilege but traversal is gone");
  assert.equal(seen.grandchild, "1 undefined", "the requirement is handed on; no stop channel was asked for");
  assert.match(seen.git, /^git version /);
  assert.equal(seen.exec, process.execPath, "the chosen runtime");
  // What it made is the same user's: readable, writable and removable here.
  const made = join(folder, "f.txt");
  assert.equal(readFileSync(made, "utf8"), "from the program");
  writeFileSync(made, "changed by the owner");
  rmSync(folder, { recursive: true });
  assert.equal(existsSync(folder), false);
});

test("an inherited-rights start demands nothing, and the owner's variables are obeyed or refused", { timeout: 300_000 }, () => {
  const say = `process.stdout.write(String(process.env.NEXUS_REQUIRE_STANDARD_RIGHTS))`;
  assert.equal(launch(["--rights", "inherit", "--", "-e", say]).stdout, "undefined");
  assert.equal(launch(["--", "-e", say]).stdout, "undefined");
  assert.equal(launch(["--rights", "standard", "--", "-e", say], { NEXUS_RIGHTS: "inherit" }).stdout, "undefined");
  const refused: Array<Record<string, string>> = [{ NEXUS_RIGHTS: "admin" }, { NEXUS_RUNTIME: "global" }];
  for (const bad of refused) {
    const r = launch(["--rights", "standard", "--", "-e", "console.log('ran')"], bad);
    assert.equal(r.status, 1, r.stderr);
    assert.doesNotMatch(r.stdout, /ran/);
    assert.match(r.stderr, /NEXUS_(RIGHTS|RUNTIME)/);
  }
});

test("a runtime copy that differs from the pinned one is not run", { skip, timeout: 120_000 }, () => {
  const dir = join(work.dir, "runtime");
  mkdirSync(join(dir, RUNTIME_PIN.folder), { recursive: true });
  writeFileSync(join(dir, RUNTIME_PIN.folder, "node.exe"), "MZ not node");
  writeFileSync(join(dir, "runtime.json"), "{}");
  const r = launch(["--", "-e", "console.log('ran')"], { NEXUS_RUNTIME: "", NEXUS_RUNTIME_DIR: dir });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /differs[\s\S]*NEXUS_RUNTIME=system/);
  assert.doesNotMatch(r.stdout, /ran/);
});

// ---- Ctrl+C -----------------------------------------------------------------------------------------------------------

// A program with a console of its own: it starts the command in it, waits for a line, sends Ctrl+C to the console and
// writes down what came out and how it ended. It sends nothing unless it is alone in its console, so it can never reach
// the console the tests are run from.
const HARNESS = `
using System; using System.Diagnostics; using System.IO; using System.Runtime.InteropServices; using System.Text; using System.Threading;
static class Harness {
  delegate bool Handler(uint type);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(Handler handler, bool add);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
  [DllImport("kernel32.dll")] static extern uint GetConsoleProcessList(uint[] list, uint count);
  static readonly Handler stay = delegate { return true; };
  static int Main(string[] args) {
    var line = Environment.CommandLine;
    var command = line.Substring(line.IndexOf(" -- ") + 4);
    var exe = command.StartsWith("\\"") ? command.Substring(1, command.IndexOf('"', 1) - 1) : command.Split(' ')[0];
    var rest = command.Substring(command.StartsWith("\\"") ? exe.Length + 2 : exe.Length);
    if (GetConsoleProcessList(new uint[8], 8) != 1) return 96;
    // A test run can have Ctrl+C switched off, which everything started from it inherits. The command gets an ordinary console.
    SetConsoleCtrlHandler(IntPtr.Zero, false);
    SetConsoleCtrlHandler(stay, true);
    var said = new StringBuilder();
    var ready = new ManualResetEvent(false);
    var info = new ProcessStartInfo(exe, rest) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
    var p = new Process { StartInfo = info };
    DataReceivedEventHandler take = delegate(object s, DataReceivedEventArgs e) {
      if (e.Data == null) return;
      lock (said) said.AppendLine(e.Data);
      if (e.Data.Contains(args[0])) ready.Set();
    };
    p.OutputDataReceived += take; p.ErrorDataReceived += take;
    p.Start(); p.BeginOutputReadLine(); p.BeginErrorReadLine();
    var code = "not ended";
    if (!ready.WaitOne(90000)) code = "never ready";
    else { Thread.Sleep(300); GenerateConsoleCtrlEvent(0, 0); if (p.WaitForExit(30000)) { p.WaitForExit(); code = p.ExitCode.ToString(); } }
    if (!p.HasExited) p.Kill();
    lock (said) File.WriteAllText(args[1], code + "\\n" + said.ToString(), new UTF8Encoding(false));
    return 0;
  }
}
`;

let harness: string | undefined;
function buildHarness(): string {
  if (harness) return harness;
  const source = join(work.dir, "harness.cs");
  const exe = join(work.dir, "harness.exe");
  writeFileSync(source, HARNESS);
  const csc = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const r = spawnSync(csc, ["/nologo", "/platform:x64", `/out:${exe}`, source], { cwd: work.dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
  return (harness = exe);
}
let runs = 0;
function ctrlC(marker: string, args: string[]): { code: string; said: string } {
  const out = join(work.dir, `ctrl-${++runs}.txt`);
  // windowsHide with pipes gives the harness a console of its own, with no window.
  const r = spawnSync(buildHarness(), [marker, out, "--", process.execPath, ...args], { cwd: ROOT, env: env(), windowsHide: true, stdio: "pipe", timeout: 150_000 });
  assert.equal(r.status, 0, `the harness: ${r.status} ${r.error?.message ?? ""}`);
  const [code, ...said] = readFileSync(out, "utf8").split(/\r?\n/);
  return { code: code!, said: said.join("\n") };
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("Ctrl+C reaches a program started with the rights inherited", { skip, timeout: 200_000 }, () => {
  const program = `process.on("SIGINT", () => { console.log("stopped by ctrl+c"); process.exit(5); }); console.log("ready"); setInterval(() => {}, 1000);`;
  const r = ctrlC("ready", [...NODE_ARGS, "--rights", "inherit", "--", "-e", program]);
  assert.match(r.said, /stopped by ctrl\+c/, r.said);
  assert.equal(r.code, "5", r.said);
});

test("Ctrl+C reaches a program without the rights as a stop request, and its exit status comes back", { skip, timeout: 200_000 }, () => {
  const program = join(work.dir, "stops.ts");
  writeFileSync(program, `
    import { listenForStop } from ${JSON.stringify(new URL("../../src/host/stop-channel.ts", import.meta.url).href)};
    console.log("listening " + listenForStop(process.stdin, () => { console.log("asked to stop"); process.exit(5); }));
    console.log("ready"); setInterval(() => {}, 1000);
  `);
  const r = ctrlC("ready", [...NODE_ARGS, "--rights", "standard", "--stop-channel", "--", program]);
  assert.match(r.said, /listening true/, r.said);
  assert.match(r.said, /asked to stop/, r.said);
  assert.equal(r.code, "5", r.said);
});

test("Ctrl+C ends a program without the rights that takes no requests", { skip, timeout: 200_000 }, () => {
  const r = ctrlC("pid ", [...NODE_ARGS, "--rights", "standard", "--", "-e", `console.log("pid " + process.pid + " ready"); setInterval(() => {}, 1000);`]);
  assert.notEqual(r.code, "0", r.said);
  assert.match(r.code, /^-?\d+$/, r.said);
  const pid = Number(/pid (\d+)/.exec(r.said)![1]);
  started.push(pid);
  assert.equal(alive(pid), false, "nothing is left running");
});

test("ending the launcher ends what it started", { skip, timeout: 200_000 }, async () => {
  for (const rights of RIGHTS) {
    const child = spawn(process.execPath, [...NODE_ARGS, "--rights", rights, "--", "-e", `console.log("pid " + process.pid); setInterval(() => {}, 1000);`], { cwd: ROOT, env: env(), stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    const pid = await new Promise<number>((found, fail) => {
      child.stdout.on("data", (d: Buffer) => { said += d; const m = /pid (\d+)/.exec(said); if (m) found(Number(m[1])); });
      child.on("exit", () => fail(new Error(`ended first: ${said}`)));
    });
    started.push(pid);
    assert.equal(alive(pid), true);
    child.kill(); // the outermost process alone; no handler of its own runs on Windows
    for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(alive(pid), false, rights);
  }
});

// ---- NEXUS itself --------------------------------------------------------------------------------------------------------

const MAIN = join("src", "ui", "main.ts");

test("NEXUS refuses to start with administrator rights when told to require that it has none", { skip, timeout: 120_000 }, async (t) => {
  if ((await detectHostRights()).state !== "elevated") return t.skip("this test process holds no administrator rights");
  for (const [args, more] of [[["--require-standard-rights"], {}], [[], { NEXUS_REQUIRE_STANDARD_RIGHTS: "1" }]] as const) {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, "--port", "0", ...args], { cwd: ROOT, env: env({ ...more }), encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 3, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /administrator rights[\s\S]*not started/);
    assert.doesNotMatch(r.stdout, /Workspace:/);
  }
});

test("NEXUS itself starts without the rights through the launcher, says what it holds, and stops on Ctrl+C", { skip, timeout: 200_000 }, (t) => {
  const r = ctrlC("Press Ctrl+C to stop", [...NODE_ARGS, "--rights", "standard", "--stop-channel", "--", "--disable-warning=ExperimentalWarning", MAIN, "--port", "0"]);
  // The demonstration's folder takes one NEXUS at a time: somebody's running demonstration is left alone.
  if (/already/i.test(r.said) && /did not start/.test(r.said)) return t.skip("a demonstration is already running from this folder");
  assert.match(r.said, /Rights: +no administrator rights \(integrity level medium/, r.said);
  assert.match(r.said, /Runtime: +Node\.js \d+\.\d+\.\d+/, r.said);
  assert.match(r.said, /Stopping the workspace/, r.said);
  assert.doesNotMatch(r.said, /not clean/, r.said);
  assert.equal(r.code, "0", r.said);
});
