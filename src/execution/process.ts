/**
 * The ONLY module of NEXUS that starts a process (test/boundaries.test.ts enforces this).
 *
 * No shell is ever used. A child gets exactly the environment it is given. Every process has an owner, is counted
 * against that owner's project, and can be ended by owner, by abort signal, by timeout or all at once. Ending a process
 * ends its whole process tree. Direct children also die if NEXUS itself is killed (Windows job object held by the runtime).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { NexusError } from "../errors.ts";
import type { Owner } from "./types.ts";

export type ProcessKind = "command" | "server" | "browser" | "tool";
/** `limit`: ended because a resource limit that NEXUS itself measures was passed. */
export type ProcessOutcome = "exited" | "timeout" | "cancelled" | "terminated" | "limit" | "spawn-failed";

export interface ProcessSpec {
  /** A short look of NEXUS's own (who listens, which streams exist): neither refused by the process limits nor counted. */
  internal?: boolean;
  executable: string;
  args: string[];
  cwd: string;
  /** The complete environment. Nothing is inherited; see baseEnv(). */
  env: Record<string, string>;
  owner: Owner;
  kind: ProcessKind;
  /** null: no time limit (a server or browser), still owned and terminable. */
  timeoutMs: number | null;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  /** All the output a process may produce; past it the process is ended. Unlike maxOutputBytes, which only trims. */
  outputLimitBytes?: number;
  /**
   * When the process started is only a host for another (a sandbox helper): the id of the one that does the work, once
   * known. The host is not reported as ended while that one is still there.
   */
  workerPid?: () => number | undefined;
  /** Adds a pipe on fd 3 (to the child) and one on fd 4 (from the child). */
  pipes?: boolean;
  /**
   * What the program is given on its standard input, which is then closed; at most MAX_INPUT_BYTES. Without it the
   * program has no standard input. For what must not be on a command line, which other programs can read.
   */
  input?: string;
}
export interface ProcessResult {
  outcome: ProcessOutcome; exitCode: number | null; stdout: string; stderr: string; truncated: boolean; durationMs: number; reason?: string;
  /** Everything written to stdout and stderr, kept or not. */
  outputBytes: number;
  /**
   * What is known of what the program started (NEXUS-14). "confirmed": NEXUS ended the program's whole tree and saw it gone. "none-needed": it ended
   * itself and released its output, and nothing was found still holding it. "uncertain": NEXUS could not show that everything it started has ended
   * (the tree could not be ended, something still holds its output, or it had ended before NEXUS could look). Never "confirmed" without that sight.
   */
  cleanup?: "confirmed" | "none-needed" | "uncertain";
  /** Why the cleanup is uncertain. */
  cleanupNote?: string;
}
export interface PipeWriter { write(data: string | Uint8Array, done?: (error?: Error | null) => void): boolean; end(): void; on(event: "error", listener: (e: Error) => void): unknown; readonly writableLength?: number }
export interface Pausable { pause?(): unknown; resume?(): unknown }
export interface PipeReader extends Pausable { on(event: "data", listener: (chunk: Buffer) => void): unknown; on(event: "error", listener: (e: Error) => void): unknown }
export interface ProcessInfo { id: string; pid: number; owner: Owner; kind: ProcessKind; startedAt: string }
export interface ProcessHandle extends ProcessInfo {
  /** The process doing the work: `pid` itself unless that is only a host for it. */
  workerPid(): number;
  done: Promise<ProcessResult>;
  terminate(reason: string): Promise<ProcessResult>;
  /** Ends it because a limit NEXUS measures was passed: the outcome is `limit`. */
  exceed(reason: string): Promise<ProcessResult>;
  output(): { stdout: string; stderr: string };
  /** The bytes of stdout and stderr read from it so far, kept or not. */
  outputBytes(): number;
  onOutput(listener: (stdout: string) => void): void;
  toChild?: PipeWriter;
  fromChild?: PipeReader;
}
export interface SupervisorOptions {
  maxPerProject?: number;
  maxTotal?: number;
  onStart?: (info: ProcessInfo, spec: ProcessSpec) => void;
  onEnd?: (info: ProcessInfo, result: ProcessResult) => void;
}
export interface ProcessFilter { projectId?: string; assignmentId?: string; runId?: string }

/** The most a program can be given on its standard input. */
export const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_OUTPUT = 256 * 1024;
const SYSTEM_ROOT = process.env.SystemRoot ?? "C:\\Windows";

/**
 * The environment every child starts with. The user's profile folders are redirected into `home`, so a child cannot pick
 * up the user's configuration by the usual variables. Variables the Windows runtime would otherwise copy from the parent
 * are all given explicitly.
 */
export function baseEnv(home: string): Record<string, string> {
  if (process.platform !== "win32") return { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home };
  return {
    SystemRoot: SYSTEM_ROOT, windir: SYSTEM_ROOT, SystemDrive: SYSTEM_ROOT.slice(0, 2), PATH: join(SYSTEM_ROOT, "System32"),
    TEMP: home, TMP: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), USERNAME: "nexus", USERDOMAIN: "nexus", LOGONSERVER: "",
  };
}

/** How long one pipe may be read before the event loop is given a turn. */
const TURN_MS = 2;

/**
 * Wraps what takes the pieces read from a program's pipe. A program can fill a pipe as fast as NEXUS empties it, and the
 * reads then follow one another without the event loop turning: everything else waits, the halt included. Once that has
 * gone on for TURN_MS the pipe is held until the loop has had a turn. Not after every piece: holding a pipe costs.
 * `take` returns true when it has paused the pipe itself and will resume it.
 */
export function inTurns<T>(pipe: Pausable, take: (piece: T) => unknown): (piece: T) => void {
  let since: number | null = null;
  return (piece) => {
    if (since === null) {
      since = performance.now();
      setImmediate(() => { since = null; }); // runs only once the loop turns
    }
    const from = since;
    if (take(piece) === true || !pipe.pause || !pipe.resume || performance.now() - from < TURN_MS) return;
    pipe.pause();
    setImmediate(() => { pipe.resume!(); });
  };
}

/** A program that ships with Windows, by full path. */
export const systemTool = (name: string): string => join(SYSTEM_ROOT, "System32", name);

interface Live { info: ProcessInfo; handle: ProcessHandle; child: ChildProcess }

/** The supervisor's reason when ending the program's tree could not be shown: the launcher keeps it unless the program is itself seen gone. */
export const TREE_NOT_ENDED = "the system could not be shown to have ended the program and everything it started";
export const answers = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } // signal 0 only asks
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};
/** Waits, not for ever, for the system to finish taking down a process whose host has ended. */
async function gone(pid: number): Promise<void> {
  for (let i = 0; i < 200 && answers(pid); i++) await new Promise((resolve) => { setTimeout(resolve, 10); });
}

// One exit handler for every supervisor: whatever is still running when NEXUS ends is killed.
const everyChild = new Set<ChildProcess>();
process.on("exit", () => { for (const c of everyChild) c.kill("SIGKILL"); });

/** What ending a process and everything it started showed: "tree" the system ended it and its descendants, "gone" it had already ended, "failed" neither is known. */
type Killed = "tree" | "gone" | "failed";
/** Ends a process and everything it started. */
function killTree(child: ChildProcess): Promise<Killed> {
  return new Promise((resolve) => {
    const direct = (): void => { child.kill("SIGKILL"); resolve("failed"); };
    if (child.pid === undefined) { resolve("gone"); return; }
    if (child.exitCode !== null || child.signalCode !== null) { resolve("gone"); return; }
    if (process.platform !== "win32") { direct(); return; } // only the child itself is signalled: its descendants are not known to be gone
    const pid = child.pid;
    const killer = spawn(join(SYSTEM_ROOT, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.once("error", direct);
    killer.once("exit", (code) => {
      if (code !== 0) { direct(); return; }
      // taskkill succeeded: it is only believed once the process is seen to be gone.
      void gone(pid).then(() => { resolve(answers(pid) ? "failed" : "tree"); });
    });
  });
}

/**
 * Shows a folder or a page to the owner with this computer's own desktop, as a double click would. Never an agent's command: the caller
 * passes only a folder or an .html file it has checked (ui/delivery.ts), and nothing of it goes through a shell.
 */
export function openOnDesktop(target: string): void {
  const opener = process.platform === "win32" ? join(SYSTEM_ROOT, "explorer.exe") : process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const child = spawn(opener, [target], { stdio: "ignore", detached: true, shell: false });
  child.once("error", () => undefined); // nothing to open with: the owner still has the path on screen
  child.unref();
}

/**
 * What the URL handler is started with. Only NEXUS's own bare address is taken: an argument of a process can be read by other
 * programs, so it never carries the access key or anything else.
 */
export function desktopOpenArgs(url: string): string[] {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(url)) throw new NexusError("INVALID_INPUT", "only NEXUS's own address is opened, with nothing added to it");
  return ["url.dll,FileProtocolHandler", url];
}

/** Opens NEXUS's own page in the owner's default browser. */
export function openAddressOnDesktop(url: string): void {
  const args = desktopOpenArgs(url);
  if (process.platform !== "win32") { openOnDesktop(url); return; }
  const child = spawn(join(SYSTEM_ROOT, "System32", "rundll32.exe"), args, { stdio: "ignore", detached: true, shell: false });
  child.once("error", () => undefined);
  child.unref();
}

export class ProcessSupervisor {
  #live = new Map<string, Live>();
  /** Those of them that are NEXUS's own looks. */
  #internal = new Set<string>();
  #opts: SupervisorOptions;

  constructor(opts: SupervisorOptions = {}) { this.#opts = opts; }

  list(filter: ProcessFilter = {}): Array<ProcessInfo & { workerPid: number }> {
    return this.#matching(filter).map((l) => ({ ...l.info, workerPid: l.handle.workerPid() }));
  }

  async terminate(filter: ProcessFilter, reason = "terminated"): Promise<number> {
    const found = this.#matching(filter);
    await Promise.all(found.map((l) => l.handle.terminate(reason)));
    return found.length;
  }

  terminateAll(reason = "terminated"): Promise<number> { return this.terminate({}, reason); }

  start(spec: ProcessSpec): ProcessHandle {
    if (spec.signal?.aborted) throw new NexusError("EXECUTION_CANCELLED", "the run was cancelled before the process could start");
    if (spec.input !== undefined && Buffer.byteLength(spec.input) > MAX_INPUT_BYTES) {
      throw new NexusError("LIMIT_REACHED", `a program can be given at most ${MAX_INPUT_BYTES} bytes on its standard input`);
    }
    const { maxPerProject = 8, maxTotal = 24 } = this.#opts;
    if (!spec.internal) {
      if (this.#live.size - this.#internal.size >= maxTotal) throw new NexusError("LIMIT_REACHED", `the limit of ${maxTotal} running processes is reached`);
      if (this.#matching({ projectId: spec.owner.projectId }).filter((p) => !this.#internal.has(p.info.id)).length >= maxPerProject) {
        throw new NexusError("LIMIT_REACHED", `project ${spec.owner.projectId} already runs ${maxPerProject} processes`);
      }
    }

    const started = Date.now();
    const cap = spec.maxOutputBytes ?? DEFAULT_OUTPUT;
    const out = { stdout: "", stderr: "" };
    let truncated = false;
    let outputBytes = 0;
    const listeners: Array<(stdout: string) => void> = [];
    const child = spawn(spec.executable, spec.args, {
      cwd: spec.cwd, env: spec.env, shell: false, windowsHide: true,
      stdio: [spec.input === undefined ? "ignore" : "pipe", "pipe", "pipe", ...(spec.pipes ? ["pipe", "pipe"] as const : [])],
    });
    everyChild.add(child);
    // Written as the program takes it. One that ends or is ended without reading it all breaks the pipe: nothing to report.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(spec.input, "utf8");
    for (const name of ["stdout", "stderr"] as const) {
      child[name]?.setEncoding("utf8");
      const pipe = child[name];
      pipe?.on("data", inTurns(pipe, (text: string) => {
        outputBytes += Buffer.byteLength(text);
        if (spec.outputLimitBytes !== undefined && outputBytes > spec.outputLimitBytes) void end("limit", `more than ${spec.outputLimitBytes} bytes of output`);
        out[name] += text;
        if (out[name].length > cap) { out[name] = out[name].slice(-cap); truncated = true; }
        if (name === "stdout") for (const l of listeners) l(out.stdout);
      }));
    }

    const info: ProcessInfo = { id: `PROC-${randomBytes(5).toString("hex")}`, pid: child.pid ?? 0, owner: { ...spec.owner }, kind: spec.kind, startedAt: new Date(started).toISOString() };
    let ended: { outcome: ProcessOutcome; reason: string } | null = null;
    let finish!: (r: ProcessResult) => void;
    const done = new Promise<ProcessResult>((resolve) => { finish = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;

    let killed: Promise<Killed> | undefined;
    let closed = false;
    const end = (outcome: ProcessOutcome, reason: string): Promise<ProcessResult> => {
      if (!finished && !ended) { ended = { outcome, reason }; killed = killTree(child); }
      return done;
    };
    const onAbort = (): void => { void end("cancelled", "the run was cancelled"); };
    const settle = (exitCode: number | null, failure?: string): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
      const complete = async (): Promise<void> => {
        const how = killed === undefined ? undefined : await killed;
        let cleanup: ProcessResult["cleanup"];
        let cleanupNote: string | undefined;
        if (failure !== undefined) cleanup = "none-needed"; // it never started
        else if (how === "tree") cleanup = "confirmed";
        else if (how === "failed") { cleanup = "uncertain"; cleanupNote = TREE_NOT_ENDED; }
        else if (!closed) { cleanup = "uncertain"; cleanupNote = "the program ended but something it started still holds its output, and NEXUS cannot find it"; }
        else if (how === "gone") { cleanup = "uncertain"; cleanupNote = "the program had ended before NEXUS could end what it started; its output was released, and nothing more was looked for"; }
        else cleanup = "none-needed";
        everyChild.delete(child);
        this.#live.delete(info.id);
        this.#internal.delete(info.id);
        const result: ProcessResult = {
          outcome: failure !== undefined ? "spawn-failed" : ended?.outcome ?? "exited", exitCode, stdout: out.stdout, stderr: out.stderr,
          truncated, outputBytes, durationMs: Date.now() - started, reason: failure ?? ended?.reason, cleanup, ...(cleanupNote ? { cleanupNote } : {}),
        };
        // Whoever only watches cannot keep the caller waiting, or bring NEXUS down from an event handler.
        try { this.#opts.onEnd?.(info, result); }
        catch (e) { process.emitWarning(`the end of process ${info.id} could not be observed: ${(e as Error).message}`); }
        finish(result);
      };
      const worker = spec.workerPid?.();
      if (worker === undefined) void complete();
      else void gone(worker).then(complete);
    };
    child.on("error", (e) => settle(null, e.message));
    child.once("close", (code) => { closed = true; settle(code); });
    // A grandchild can hold the output pipes open after the child is gone; do not wait for it for ever.
    child.once("exit", (code) => { setTimeout(() => settle(code), 1000).unref(); });

    if (spec.timeoutMs !== null) timer = setTimeout(() => { void end("timeout", `exceeded ${spec.timeoutMs} ms`); }, spec.timeoutMs);
    spec.signal?.addEventListener("abort", onAbort, { once: true });

    const handle: ProcessHandle = {
      ...info, done,
      workerPid: () => spec.workerPid?.() ?? info.pid,
      terminate: (reason) => end("terminated", reason),
      exceed: (reason) => end("limit", reason),
      output: () => ({ ...out }),
      outputBytes: () => outputBytes,
      onOutput: (l) => { listeners.push(l); l(out.stdout); },
    };
    if (spec.pipes && child.pid !== undefined) {
      handle.toChild = child.stdio[3] as unknown as PipeWriter;
      handle.fromChild = child.stdio[4] as unknown as PipeReader;
      // A child that dies mid-message must not take NEXUS down with an unhandled pipe error.
      handle.toChild.on("error", () => undefined);
      handle.fromChild.on("error", () => undefined);
    }
    if (child.pid !== undefined) {
      this.#live.set(info.id, { info, handle, child });
      if (spec.internal) this.#internal.add(info.id);
      this.#opts.onStart?.(info, spec);
    }
    return handle;
  }

  #matching(f: ProcessFilter): Live[] {
    return [...this.#live.values()].filter(({ info: { owner } }) =>
      (f.projectId === undefined || owner.projectId === f.projectId) &&
      (f.assignmentId === undefined || owner.assignmentId === f.assignmentId) &&
      (f.runId === undefined || owner.runId === f.runId));
  }
}

/**
 * A program of the operating system that holds something for as long as its input is open (src/host/keep-awake.ts). It is
 * not an agent's program and works on nothing: it is told to end by closing its input, which also happens if NEXUS ends.
 */
export function holdProgram(executable: string, args: string[], where: { cwd: string; env: Record<string, string> }, readyLine: string): { ready: Promise<string | null>; release(): void; ended: Promise<boolean> } {
  const child = spawn(executable, args, { cwd: where.cwd, env: where.env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => undefined);
  let out = "";
  const ended = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(true));
    child.once("close", () => resolve(true));
  });
  const ready = new Promise<string | null>((resolve) => {
    const late = setTimeout(() => { resolve("Windows did not answer in time"); child.kill(); }, 30_000);
    late.unref();
    child.stdout.on("data", (d: Buffer) => {
      out = `${out}${d.toString("utf8")}`.slice(-200);
      if (out.includes(readyLine)) { clearTimeout(late); resolve(null); }
    });
    void ended.then(() => { clearTimeout(late); resolve("Windows refused the request"); });
  });
  return {
    ready, ended,
    release: () => {
      child.stdin.end();
      const stuck = setTimeout(() => child.kill(), 5_000);
      stuck.unref();
      void ended.then(() => clearTimeout(stuck));
    },
  };
}
