/**
 * Where a container engine command becomes a process. A driver only describes the process; NEXUS's supervisor starts it.
 * The real driver exists only with the owner's activation (config.ts). Tests use a stand-in engine of their own.
 */
import { join } from "node:path";
import { NexusError } from "../../errors.ts";
import { baseEnv, type ProcessKind, type ProcessSpec } from "../../execution/process.ts";
import type { Owner } from "../../execution/types.ts";
import { ACTIVATION } from "./config.ts";

export interface EngineRun {
  cwd: string;
  owner: Owner;
  kind: ProcessKind;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  outputLimitBytes?: number;
}

export interface ContainerDriver {
  /** Enough for the job program to build the same driver again, in a process of its own. */
  describe(): unknown;
  spec(args: string[], run: EngineRun): ProcessSpec;
}

/** The variables of NEXUS's own environment that wslc needs to find itself and this user's settings and sessions. */
const HOST_NAMES = ["ProgramFiles", "LOCALAPPDATA", "USERPROFILE"] as const;

export interface WslcDescription { activation: typeof ACTIVATION; session?: string; env: Record<string, string> }

export function wslcDriver(options: { activation: typeof ACTIVATION; session?: string; env: NodeJS.ProcessEnv }): ContainerDriver {
  if (options.activation !== ACTIVATION) throw new NexusError("ISOLATION_UNAVAILABLE", "the WSL container engine was not activated, so it is not started");
  const env: Record<string, string> = {};
  for (const name of HOST_NAMES) {
    const value = options.env[name];
    if (value !== undefined) env[name] = value;
  }
  const executable = join(env.ProgramFiles ?? "C:\\Program Files", "WSL", "wslc.exe");
  const description: WslcDescription = { activation: options.activation, ...(options.session === undefined ? {} : { session: options.session }), env };
  return {
    describe: () => description,
    spec(args, run): ProcessSpec {
      const { ProgramFiles: _where, ...own } = env;
      return {
        ...run, executable,
        // `--session` is a global option: it goes before the command (microsoft/WSL issue 41222).
        args: [...(options.session === undefined ? [] : ["--session", options.session]), ...args],
        env: { ...baseEnv(run.cwd), ...own },
      };
    },
  };
}
