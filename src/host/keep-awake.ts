/**
 * Keeping this computer from sleeping while work runs (NEXUS-09), where the owner has asked for it. It is a request a
 * running program makes of Windows (SetThreadExecutionState): no setting or policy of the computer is changed, and it
 * ends by itself when the program that made it ends, however NEXUS ends.
 */
import { dirname } from "node:path";
import type { Db } from "../db.ts";
import { baseEnv, holdProgram, systemTool } from "../execution/process.ts";
import { readJson, writeJson } from "../workspace/config.ts";

/** A request being held. `ready` says why it could not be taken, or null; `ended` whether its program then ended. */
export interface Hold { ready: Promise<string | null>; release(): void; ended?: Promise<boolean> }

export interface AwakeStatus {
  enabled: boolean;
  state: "off" | "idle" | "starting" | "active" | "failed" | "unsupported";
  detail: string;
  /** What this does not protect against. */
  limits: string;
}

export const AWAKE_LIMITS =
  "This only stops sleep that would come from inactivity. Closing the lid, choosing sleep, restart or shut down, an empty battery and a Windows update can still stop this computer. NEXUS cannot postpone a restart; after one it compares what was cut off with what is there before anything goes on.";

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$power = Add-Type -Name Power -Namespace Nexus -PassThru -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
  // ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held by this thread for as long as it lives.
  "if ($power::SetThreadExecutionState([uint32]'2147483649') -eq 0) { exit 2 }",
  "[Console]::Out.WriteLine('held')",
  "[void][Console]::In.ReadToEnd()",
].join("\n");

export function windowsHold(): Hold {
  const tool = systemTool("WindowsPowerShell\\v1.0\\powershell.exe");
  const home = process.env.TEMP ?? dirname(tool);
  return holdProgram(tool, ["-NoProfile", "-NonInteractive", "-Command", SCRIPT], { cwd: dirname(tool), env: baseEnv(home) }, "held");
}

/** The owner's choice; off until it is made. */
export const keepAwakeWanted = (db: Db): boolean => readJson<boolean>(db, "keep_awake") === true;
export const setKeepAwake = (db: Db, wanted: boolean): void => writeJson(db, "keep_awake", wanted);

export class KeepAwake {
  #o: { enabled(): boolean; working(): boolean; hold: (() => Hold) | null };
  #held: Hold | null = null;
  #taken = false;
  #failed: string | null = null;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(o: { enabled(): boolean; working(): boolean; hold?: (() => Hold) | null }) {
    this.#o = { enabled: o.enabled, working: o.working, hold: o.hold === undefined ? (process.platform === "win32" ? windowsHold : null) : o.hold };
  }

  /** Looks every few seconds, so that work which ends, pauses or is halted lets the computer sleep again. */
  start(intervalMs = 3_000): void {
    this.#timer ??= setInterval(() => { try { this.check(); } catch { /* a database that is closing: close() releases */ } }, intervalMs);
    this.#timer.unref();
  }

  check(): void {
    if (this.#closed) return;
    const working = this.#o.working();
    if (!working) this.#failed = null;
    if (!working || !this.#o.enabled() || this.#o.hold === null) { this.#release(); return; }
    if (this.#held !== null || this.#failed !== null) return;
    const held = this.#o.hold();
    this.#held = held;
    void held.ready.then((why) => {
      if (this.#held !== held) return;
      if (why === null) this.#taken = true;
      else { this.#failed = why; this.#release(); }
    });
  }

  status(): AwakeStatus {
    const enabled = this.#o.enabled();
    const [state, detail]: [AwakeStatus["state"], string] = this.#o.hold === null ? ["unsupported", "Not supported on this system."]
      : !enabled ? ["off", "Off. This computer sleeps as Windows is set to."]
      : this.#failed !== null ? ["failed", `Not protected: ${this.#failed}.`]
      : this.#held === null ? ["idle", "On. Nothing is running now, so this computer may sleep."]
      : this.#taken ? ["active", "Work is running: this computer is asked not to sleep."]
      : ["starting", "Work is running: the request is being made."];
    return { enabled, state, detail, limits: AWAKE_LIMITS };
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#release();
  }

  #release(): void {
    this.#held?.release();
    this.#held = null;
    this.#taken = false;
  }
}
