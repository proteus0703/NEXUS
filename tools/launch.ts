/**
 * How NEXUS's npm scripts start it (NEXUS-08, D2 and D3): on NEXUS's own Node.js when one is installed, and, for the
 * product's starts, without administrator rights.
 *
 *   node --disable-sigusr1 tools/launch.ts [--rights standard|inherit] [--stop-channel] -- <arguments for node>
 *
 *   --rights standard   start through native/launch.cs, which takes the administrator rights away, and require that the
 *                       started NEXUS has none. It is never continued with them: if that launcher cannot be built or the
 *                       program would still hold them, nothing is run.
 *   --stop-channel      the program takes stop requests on standard input (src/host/stop-channel.ts), so Ctrl+C can stop
 *                       it cleanly; without this, Ctrl+C ends it. Only matters with --rights standard.
 *
 * The owner's variables: NEXUS_RUNTIME=system (the computer's Node.js, the way back), NEXUS_RUNTIME_DIR (where NEXUS's own
 * is), NEXUS_RIGHTS=inherit|standard (overrides the script). Nothing outside this process and its children is changed:
 * no PATH, no setting of the computer. It runs on whatever Node.js npm found. It has --disable-sigusr1, a second barrier
 * beside Windows' integrity levels against what it starts opening a debugger in it.
 *
 * What this does not give: the started program is the same user. The runtime, this file and the rest of NEXUS's folder
 * stay writable to it, and this launcher runs them with whatever rights the window it was started from has.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { baseEnv, ProcessSupervisor } from "../src/execution/process.ts";
import { STOP_LINE } from "../src/host/stop-channel.ts";
import { LaunchRefused, chooseRuntime, rightsWanted, runtimeDir } from "./runtime.ts";
import { RUNTIME_PIN } from "./runtime-pin.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = join(REPO, "native", "launch.cs");
const BUILD = join(REPO, "var", "launch");
const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

/** The launcher built from the source as it is now; built if it is not there or differs from what was built. */
async function launcherExe(): Promise<string> {
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const source = readFileSync(SOURCE, "utf8");
  const folder = join(BUILD, sha256(source).slice(0, 16));
  const exe = join(folder, "nexus-launch.exe");
  const sum = `${exe}.sha256`;
  const intact = (): boolean => { try { return readFileSync(sum, "utf8") === sha256(readFileSync(exe)); } catch { return false; } };
  if (intact()) return exe;
  if (!existsSync(compiler)) throw new LaunchRefused("The .NET Framework C# compiler, needed to build NEXUS's launcher, was not found.");
  mkdirSync(folder, { recursive: true });
  const tag = randomBytes(4).toString("hex");
  const copy = join(folder, `launch-${tag}.cs`);
  const built = join(folder, `launch-${tag}.exe`);
  try {
    writeFileSync(copy, source); // what is compiled is exactly what was hashed
    const r = await new ProcessSupervisor().start({
      executable: compiler, args: ["/nologo", "/optimize+", "/platform:x64", "/target:exe", "/warnaserror+", `/out:${built}`, copy],
      cwd: folder, env: baseEnv(folder), owner: { projectId: "nexus-host", assignmentId: "none", runId: "none", role: "implementer" }, kind: "tool", timeoutMs: 120_000,
    }).done;
    if (r.outcome !== "exited" || r.exitCode !== 0) throw new LaunchRefused(`NEXUS's launcher could not be built: ${(r.stdout || r.stderr || r.reason || "").trim().slice(0, 600)}`);
    const digest = sha256(readFileSync(built));
    try { renameSync(built, exe); }
    catch { if (!intact()) throw new LaunchRefused("The built launcher could not be put in place."); return exe; }
    writeFileSync(sum, digest);
    return exe;
  } finally {
    // Not fs.rmSync: see removeTree in tools/desktop.ts.
    for (const file of [copy, built]) { try { unlinkSync(file); } catch { /* not there, or already in place */ } }
  }
}

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf("--");
  const own = at < 0 ? [] : argv.slice(0, at);
  const target = at < 0 ? [] : argv.slice(at + 1);
  let rightsOption: string | undefined;
  let stopChannel = false;
  for (let i = 0; i < own.length; i++) {
    if (own[i] === "--rights" && own[i + 1] !== undefined) rightsOption = own[++i];
    else if (own[i] === "--stop-channel") stopChannel = true;
    else throw new LaunchRefused(`unknown launcher argument ${own[i]}`);
  }
  if (target.length === 0) throw new LaunchRefused("usage: node tools/launch.ts [--rights standard|inherit] [--stop-channel] -- <arguments for node>");

  const rights = rightsWanted(rightsOption, process.env.NEXUS_RIGHTS);
  const runtime = chooseRuntime({ pin: RUNTIME_PIN, dir: runtimeDir(REPO, process.env), wanted: process.env.NEXUS_RUNTIME, systemNode: process.execPath });
  if (runtime.which === "system" && !/as asked/.test(runtime.note)) console.error(`NEXUS launcher: ${runtime.note}. Running on Node.js ${process.versions.node}.`);

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NEXUS_STOP_CHANNEL; // only the restricted launcher's pipe is one
  let executable = runtime.node;
  let args = target;
  if (rights === "standard") {
    env.NEXUS_REQUIRE_STANDARD_RIGHTS = "1";
    if (process.platform === "win32") {
      // Through the restricted launcher whatever this process holds: from a token without them it changes nothing.
      executable = await launcherExe();
      if (stopChannel) env.NEXUS_STOP_CHANNEL = "stdin";
      args = [...(stopChannel ? ["--stop-line", STOP_LINE] : []), "--", runtime.node, ...target];
    } else if (process.getuid?.() === 0) {
      throw new LaunchRefused("NEXUS is not started as the root user: run it as an ordinary user.");
    }
  }

  // The same console: the started program (or the restricted launcher) gets Ctrl+C itself, so this one only waits.
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) process.on(signal, () => undefined);
  // Started by the desktop icon there is no console to share, and a program started without one would open a window of its own.
  const child = spawn(executable, args, { stdio: "inherit", env, shell: false, windowsHide: env.NEXUS_BACKGROUND === "1" });
  return await new Promise<number>((ended, failed) => {
    child.once("error", failed);
    child.once("exit", (code, signal) => ended(code ?? 128 + (constants.signals[signal!] ?? 0)));
  });
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(`NEXUS launcher: not started. ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
}
