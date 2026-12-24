// Test-kit only: a SCRIPTED FAKE of the AgentProcess/AgentProcessLauncher interfaces. It starts no process and touches no
// network; it replays synthetic lines. This is the only implementation of the interfaces that exists.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProcess, AgentProcessLauncher, LaunchPlan, ProcessExit } from "../../src/adapters/claude-code/contract.ts";

export interface Script {
  lines: string[];
  /** The exit the fake reports after stdout closes. "never": the process never exits by itself. */
  exit: ProcessExit | "never";
  /** After the last line, keep stdout open until terminate() is called (a hung process). */
  hang?: boolean;
  /** Delay before each line, in ms. */
  lineDelayMs?: number;
  /** terminate() is a no-op: the process does not stop (a stuck process). */
  ignoreTerminate?: boolean;
  /** Throw this from the line iterator after the lines (a runner-side read failure). */
  readError?: string;
}

const CLEAN: ProcessExit = { code: 0, signal: null };
export const exited = (code: number | null, signal: string | null = null): ProcessExit => ({ code, signal });

export class ScriptedProcess implements AgentProcess {
  readonly lines: AsyncIterable<string>;
  readonly exited: Promise<ProcessExit>;
  terminateCalls = 0;
  #terminated = false;
  #resolveExit!: (e: ProcessExit) => void;
  #wake: Array<() => void> = [];
  #script: Script;

  constructor(script: Script) {
    this.#script = script;
    this.exited = new Promise<ProcessExit>((resolve) => { this.#resolveExit = resolve; });
    this.lines = this.#generate();
  }

  async *#generate(): AsyncGenerator<string> {
    const s = this.#script;
    for (const line of s.lines) {
      if (s.lineDelayMs) await this.#sleep(s.lineDelayMs);
      if (this.#terminated) return;
      yield line;
    }
    if (s.hang) await new Promise<void>((resolve) => { this.#wake.push(resolve); });
    if (this.#terminated) return;
    if (s.readError) throw new Error(s.readError);
    if (s.exit !== "never") this.#resolveExit(s.exit);
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => { const t = setTimeout(resolve, ms); this.#wake.push(() => { clearTimeout(t); resolve(); }); });
  }

  terminate(): void {
    this.terminateCalls += 1;
    if (this.#script.ignoreTerminate) return;
    this.#terminated = true;
    this.#resolveExit({ code: 143, signal: "SIGTERM" });
    for (const w of this.#wake.splice(0)) w();
  }
}

export interface Launch { plan: LaunchPlan; env: Record<string, string>; process: ScriptedProcess }

/** Hands out scripted processes in order (or via a function) and records every launch. */
export class FakeLauncher implements AgentProcessLauncher {
  readonly launches: Launch[] = [];
  #next: (plan: LaunchPlan, index: number) => Script;
  throwOnLaunch: string | null = null;
  constructor(scripts: Script[] | ((plan: LaunchPlan, index: number) => Script)) {
    this.#next = typeof scripts === "function" ? scripts : (_plan, i) => scripts[Math.min(i, scripts.length - 1)] ?? { lines: [], exit: CLEAN };
  }
  launch(plan: LaunchPlan, env: Record<string, string>): ScriptedProcess {
    if (this.throwOnLaunch !== null) throw new Error(this.throwOnLaunch);
    const process = new ScriptedProcess(this.#next(plan, this.launches.length));
    this.launches.push({ plan, env, process });
    return process;
  }
}

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "fixtures", "adapters", "claude-code");
/** Reads one SYNTHETIC .jsonl fixture as lines. */
export const fixtureLines = (name: string): string[] => readFileSync(join(FIXTURES, name), "utf8").split("\n").filter((l) => l !== "");
export const fromFixture = (name: string, exit: ProcessExit = CLEAN, extra: Partial<Script> = {}): Script => ({ lines: fixtureLines(name), exit, ...extra });
