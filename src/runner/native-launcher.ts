/**
 * Starts the vendor's UNMODIFIED program for a Standard Mode run (NEXUS-14), through the one module of NEXUS that starts processes
 * (execution/process.ts, the supervisor): as the owner's own Windows account at its ordinary rights, with exactly the environment the adapter
 * built, the task on standard input, no shell, a time limit, a bound on its output, and an owner and kind like every other process, so that the
 * owner's stop, the emergency halt and a normal shutdown of NEXUS can end it.
 *
 * Supervised ending, while NEXUS is running: the supervisor ends the program's process tree, and `settle` then looks for what is left. A program
 * that detached itself can be missed, so no ending here guarantees that every descendant is gone.
 * Abrupt termination of NEXUS (it is killed or crashes): none of that code runs, and the program and what it started may keep
 * running. It adds no isolation and claims none.
 */
import type { Local } from "../host/local-files.ts";
import { closeSync, existsSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { ANSWER_SCHEMA_FILE, type NativeLauncher, type NativeProcess } from "../adapters/claude-code/native-adapter.ts";
import { NexusError } from "../errors.ts";
import { MARKER_FILE } from "../execution/owned.ts";
import { baseEnv, systemTool, TREE_NOT_ENDED, answers, type ProcessResult, type ProcessSupervisor } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";
import { lines } from "./process-adapter.ts";
import { providerStorage } from "./storage.ts";

/** All a run's output may come to; the stream reader has its own, smaller limits. Past it the program is ended. */
const OUTPUT_LIMIT = 64 * 1024 * 1024;
/** The vendors' programs NEXUS starts, by the name they are installed under. */
export type ProgramName = "claude" | "codex";
const fileOf = (name: ProgramName): string => (process.platform === "win32" ? `${name}.exe` : name);
/** What a Windows install through a package manager leaves: scripts a shell would have to run. NEXUS never uses a shell, so these are named, not run. */
const shimsOf = (name: ProgramName): string[] => [`${name}.cmd`, `${name}.bat`, `${name}.ps1`];

const real = (p: string): string => { try { return realpathSync.native(p); } catch { return resolvePath(p); } };
/** Outside is the parent as a whole path component, or another drive. A name that merely begins with two dots ("..schemas") is a child (DB-F1). */
const within = (folder: string, file: string): boolean => { const r = relative(real(folder), real(file)); return r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
/** A Windows program starts with the two letters MZ; a script, a text file or an empty file does not. */
const isProgram = (file: string): boolean => {
  if (process.platform !== "win32") return true;
  try { const fd = openSync(file, "r"); try { const b = Buffer.alloc(2); readSync(fd, b, 0, 2, 0); return b.toString("latin1") === "MZ"; } finally { closeSync(fd); } } catch { return false; }
};

/** Where each vendor's own installer puts its program, in the owner's profile. The "current" folder of Codex's survives its updates. */
export function installFolders(env: Readonly<Record<string, string>>, program: ProgramName): string[] {
  const named = (key: string): string => Object.entries(env).find(([k]) => k.toLowerCase() === key)?.[1] ?? "";
  const home = named("userprofile") || named("home");
  const local = named("localappdata");
  const found = program === "codex"
    ? [local && join(local, "Programs", "OpenAI", "Codex", "bin"), home && join(home, ".codex", "packages", "standalone", "current", "bin")]
    : [home && join(home, ".local", "bin")];
  return found.filter((d): d is string => !!d && isAbsolute(d));
}

/**
 * A path that means the same file whatever the current drive and folder are. Windows calls \dir\file absolute though the drive is the current one, and
 * C:file depends on the current folder of that drive: neither will do. A drive letter with its root, or a network share, will.
 */
const fullyQualified = (path: string): boolean => (process.platform === "win32" ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/]+[\\/])/.test(path) : isAbsolute(path));

/** Why a location the owner named is not the vendor's program file; null when it can be used. */
export function locationProblem(path: string, program: ProgramName): string | null {
  if (!fullyQualified(path)) return "give the full path of the program file, with its drive (C:\\...) or network share";
  if (basename(path).toLowerCase() !== fileOf(program).toLowerCase()) return `the file is to be the vendor's program, ${fileOf(program)}`;
  if (!existsSync(path) || !statSync(path).isFile()) return "there is no such file";
  return isProgram(path) ? null : "it is not a Windows program file";
}

/**
 * The program by full path, from the PATH it will be given. Never a bare name (Windows looks in the working folder first), never a relative folder, and
 * never a file that is, or resolves through a link into, the project folder: a project must not supply the program that runs as the owner.
 *
 * What this is, and is not (the trusted-personal-computer model): it takes the owner's own PATH and the first `claude.exe` on it that is a real program
 * file outside the project. It does NOT check who wrote the file or the folder, its signature or its version, and it does not stop another program
 * of the owner's from replacing it: the owner's account and its folders are trusted. Installing the vendor's own native build (claude.exe) is the
 * supported way; a batch shim from a package manager is reported and not run, because running it would need a shell.
 */
export function findProgram(env: Readonly<Record<string, string>>, workspace: string, program: ProgramName = "claude", explicit: string | null = null, local: Local = () => true): string {
  const NAME = fileOf(program);
  // A location the owner named is the only one looked at: when it is wrong, that is said, and no other program stands in for it.
  if (explicit !== null) {
    const problem = locationProblem(explicit, program) ?? (within(workspace, explicit) ? "it is inside the project folder" : null);
    if (problem !== null) throw new NexusError("PROVIDER_NOT_FOUND", `the location set for ${program} (${explicit}) cannot be used: ${problem}. Correct it or clear it under Providers.`);
    return explicit;
  }
  const SHIMS = shimsOf(program);
  const path = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  // The PATH first, then where the vendor's own installer puts it: a NEXUS started from a window opened before the installer ran has an old PATH.
  const dirs = [...path.split(delimiter).filter((d) => d !== "" && isAbsolute(d)), ...installFolders(env, program)];
  let shim: string | undefined;
  let skipped: string | undefined;
  let away = 0;
  for (const dir of dirs) {
    const file = join(dir, NAME);
    if (!local(file)) { away++; continue; }
    if (existsSync(file) && statSync(file).isFile()) {
      if (within(workspace, file)) { skipped ??= `a ${program} program inside the project folder was ignored`; continue; }
      if (!isProgram(file)) { skipped ??= `${file} is not a Windows program file`; continue; }
      return file;
    }
    if (process.platform === "win32") shim ??= SHIMS.map((n) => join(dir, n)).find((p) => local(p) && existsSync(p));
  }
  if (shim !== undefined) {
    throw new NexusError("PROVIDER_UNSUPPORTED_INSTALL", `only a batch or script shim of the vendor's program was found (${shim}). NEXUS does not run programs through a shell, so it cannot start it. Install the vendor's native build, which provides ${NAME}, and make sure its folder is on the PATH.`);
  }
  throw new NexusError("PROVIDER_NOT_FOUND", `the vendor's program (${NAME}) was not found in the folders of the PATH it would be given${skipped ? ` (${skipped})` : ""}${away ? `. ${away} folder(s) on a network share or mapped drive were not looked in: if it is there, set its location under Providers` : ""}`);
}

export interface SupervisorLauncherOptions {
  supervisor: ProcessSupervisor;
  owner: Owner;
  /** Where the program is found. Default: the PATH of the environment it is given. */
  program?: (env: Readonly<Record<string, string>>, cwd: string, name?: ProgramName) => string;
}

/** What is known, once the program has ended, of whatever it started. */
export interface Cleanup { state: "confirmed" | "uncertain"; note: string }

const POWERSHELL = (): string => join(systemTool("WindowsPowerShell"), "v1.0", "powershell.exe");
/**
 * The processes that descend from `root` (by the parent id each records, so also the children of a program that has already ended) and began after
 * `since`: the program's own tree, which a program that ended on its own can leave behind. Windows' own CIM query; it only reads.
 */
async function descendants(sup: ProcessSupervisor, owner: Owner, root: number, since: string): Promise<number[]> {
  const script = "$ErrorActionPreference='Stop';$s=[DateTime]::Parse('" + since + "').ToUniversalTime().AddSeconds(-2);" +
    "$all=@(Get-CimInstance Win32_Process|Select-Object ProcessId,ParentProcessId,CreationDate);$k=@(" + root + ");$f=@();" +
    "do{$n=@($all|Where-Object{($k -contains $_.ParentProcessId) -and $_.ProcessId -ne " + root + " -and $_.CreationDate.ToUniversalTime() -ge $s}|ForEach-Object{$_.ProcessId}|Where-Object{$f -notcontains $_});$f+=$n;$k=$n}while($n.Count -gt 0);" +
    "'PIDS:'+($f -join ',')";
  const tool = POWERSHELL();
  const r = await sup.start({ internal: true, executable: tool, args: ["-NoProfile", "-NonInteractive", "-Command", script], cwd: dirname(tool), env: baseEnv(dirname(tool)), owner, kind: "tool", timeoutMs: 20_000 }).done;
  const m = /PIDS:([0-9,]*)/.exec(r.stdout);
  if (r.outcome !== "exited" || r.exitCode !== 0 || !m) throw new Error("the list of running programs could not be read");
  return (m[1] ?? "").split(",").filter(Boolean).map(Number);
}

/**
 * After the program has ended, by whatever way: looks for what it started that is still running and ends it. "confirmed" only when none was
 * left, or each one found was ended and then seen gone. Anything else is "uncertain" and is reported as such: it is never rounded up.
 * Limits (the trusted-personal-computer model): descendants are found by the parent each recorded, so a program that was re-parented, or whose
 * parent id was reused, is not found; a program started by the owner's other software, not by this one, is not touched.
 */
export async function settle(sup: ProcessSupervisor, owner: Owner, r: ProcessResult, pid: number, since: string, look: typeof descendants = descendants, running: (pid: number) => boolean = answers): Promise<Cleanup> {
  if (process.platform !== "win32") return r.cleanup === "confirmed" || r.cleanup === "none-needed" ? { state: "uncertain", note: "descendants are not searched for on this system" } : { state: "uncertain", note: r.cleanupNote ?? "not shown" };
  try {
    // The search below only finds what the program STARTED. When the supervisor could not show the program itself ended, that is not settled by an empty
    // search: it is settled only if the program is also seen gone, and otherwise stays uncertain, with the supervisor's own reason.
    const programNotSeenEnded = r.cleanup === "uncertain" && r.cleanupNote === TREE_NOT_ENDED;
    const rootStillThere = (): Cleanup | null => (programNotSeenEnded && running(pid) ? { state: "uncertain", note: TREE_NOT_ENDED } : null);
    const found = await look(sup, owner, pid, since);
    if (found.length === 0) return rootStillThere() ?? { state: "confirmed", note: "no program it started was found running" };
    for (const p of found) await sup.start({ internal: true, executable: systemTool("taskkill.exe"), args: ["/PID", String(p), "/T", "/F"], cwd: process.cwd(), env: baseEnv(process.cwd()), owner, kind: "tool", timeoutMs: 10_000 }).done;
    const left = await look(sup, owner, pid, since);
    if (left.length === 0 && rootStillThere()) return rootStillThere()!;
    return left.length === 0 ? { state: "confirmed", note: `${found.length} program(s) it left running were ended` } : { state: "uncertain", note: `${left.length} program(s) it started could not be ended` };
  } catch (e) {
    return { state: "uncertain", note: `what the program started could not be looked for (${(e as Error).message.slice(0, 100)})` };
  }
}

export function supervisorLauncher(o: SupervisorLauncherOptions): NativeLauncher {
  return {
    launch(spec): NativeProcess {
      const executable = (o.program ?? findProgram)(spec.env, spec.cwd, spec.executable);
      // The schema of the answer, for a program that reads it from a file: in a folder of its own outside the project, for this run only.
      let dir: string | undefined;
      if (spec.answerSchema !== undefined) {
        const temp = Object.entries(spec.env).find(([k]) => ["temp", "tmpdir"].includes(k.toLowerCase()))?.[1];
        // Outside the work, or in the project's own storage folder, which is no part of it.
        if (!temp || !isAbsolute(temp) || (within(spec.cwd, temp) && !existsSync(join(spec.cwd, relative(spec.cwd, temp).split(sep)[0]!, MARKER_FILE)))) throw new NexusError("PROVIDER_NOT_FOUND", "there is no temporary folder outside the project for the schema of the answer");
        dir = mkdtempSync(join(temp, "nexus-answer-schema-"));
      }
      const drop = (): void => { if (dir !== undefined) try { rmSync(dir, { recursive: true, force: true }); } catch { /* a leftover in the temporary folder holds no secret */ } };
      let handle: ReturnType<ProcessSupervisor["start"]>;
      try {
        let args = spec.args;
        if (dir !== undefined) {
          const file = join(dir, "schema.json");
          writeFileSync(file, spec.answerSchema!);
          args = args.map((a) => (a === ANSWER_SCHEMA_FILE ? file : a));
        }
        handle = o.supervisor.start({
          executable, args, cwd: spec.cwd, env: spec.env, owner: o.owner, kind: "tool", timeoutMs: spec.timeoutMs, signal: spec.signal,
          input: spec.input, maxOutputBytes: OUTPUT_LIMIT, outputLimitBytes: OUTPUT_LIMIT,
        });
      } catch (e) { drop(); throw e; }
      // Once, after the program has ended: what it left behind, ended and seen gone, or reported as uncertain.
      const cleaned = handle.done.then(async (r) => { drop(); return { r, c: await settle(o.supervisor, o.owner, r, handle.pid, handle.startedAt) }; });
      return {
        lines: lines(handle),
        // A program that did not simply exit (timeout, stop, limit, could not start) has no exit code: the outcome is said in `signal`.
        exited: cleaned.then(({ r, c }) => ({
          code: r.outcome === "exited" ? r.exitCode : null, errors: r.stderr, cleanup: c.state, cleanupNote: c.note,
          signal: r.outcome === "exited" ? null : `${r.outcome}${r.reason ? `: ${r.reason}` : ""}`.slice(0, 160),
        })),
        // Rejects when the program or something found to descend from it may still be running: the run is then reported as not confirmed.
        kill: async () => {
          await handle.terminate("the run is over");
          const { c } = await cleaned;
          if (c.state === "uncertain") throw new Error(c.note);
        },
      };
    },
  };
}

/**
 * Asks a vendor's program something about itself (its version, how it is signed in): started like a run's program, by full path and without a
 * shell, with nothing on its standard input and a short time to answer. It calls no model.
 */
export async function askProgram(o: SupervisorLauncherOptions, name: ProgramName, args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number | null; out: string }> {
  const executable = (o.program ?? findProgram)(env, cwd, name);
  const r = await o.supervisor.start({ internal: true, executable, args, cwd: dirname(executable), env, owner: o.owner, kind: "tool", timeoutMs: 15_000 }).done;
  return { code: r.outcome === "exited" ? r.exitCode : null, out: `${r.stdout}\n${r.stderr}`.slice(0, 4_000) };
}

/** A launcher whose programs keep their temporary files in the project. A run's temporary folder goes once its programs are seen gone. */
export function launchInProject(launcher: NativeLauncher, prepare: () => string, runId: string): NativeLauncher {
  return {
    launch(spec) {
      const storage = providerStorage(prepare(), runId);
      const set = new Set(Object.keys(storage.env).map((name) => name.toLowerCase()));
      const env = { ...Object.fromEntries(Object.entries(spec.env).filter(([name]) => !set.has(name.toLowerCase()))), ...storage.env };
      const running = launcher.launch({ ...spec, env });
      void running.exited.then((r) => { if (r.cleanup !== "uncertain") storage.drop(); }, () => undefined);
      return running;
    },
  };
}
