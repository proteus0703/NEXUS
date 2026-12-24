/**
 * What an isolation backend is. It never starts a process itself: it turns a workload into the process NEXUS's supervisor
 * starts, and afterwards says what that process used.
 */
import type { ProcessResult, ProcessSpec } from "../execution/process.ts";
import type { NetworkGrant } from "../execution/sandbox.ts";
import type { Owner } from "../execution/types.ts";
import type { BackendId, BackendReport, Limits, Usage } from "./types.ts";

/** A Node program to be run confined. */
export interface Workload {
  /** The script and its arguments, or `--test` and the test files. The confinement flags are the backend's to add. */
  args: string[];
  cwd: string;
  env: Record<string, string>;
  folders: { read: string[]; write: string[] };
  /** What the writable folders held when the disk limit began to count; measured at the start when not given. */
  diskBaseline?: number;
  /** Set by NEXUS at the start, for a backend that can watch the folders while the program runs (jobhost.ts `DiskBounds`). */
  disk?: { holds: number; ceiling: number; writes: number; received?: string };
  network: NetworkGrant;
  limits: Limits;
  owner: Owner;
  kind: "command" | "server";
  timeoutMs: number;
  signal?: AbortSignal;
  /** A file that only NEXUS can write, for the backend's own report. */
  reportPath: string;
}

/** What the backend saw of one process, beyond what the supervisor measures. */
export interface Measured extends Partial<Omit<Usage, "wallMs" | "outputBytes">> {
  /** Set when the program was never started, with the reason. */
  notStarted?: string;
  /** Set when the backend's own disk watch ended the program, with what it found. */
  diskStop?: "growth" | "volume";
}

export interface Confined {
  spec: ProcessSpec;
  /** True when the backend watches the writable folders itself, between NEXUS's own looks. */
  diskWatch?: boolean;
  measure(result: ProcessResult): Measured;
}

export interface IsolationBackend {
  readonly id: BackendId;
  report(): BackendReport;
  /**
   * Makes it ready, or finds out why it cannot be. Until the owner has activated it, a backend changes nothing on the
   * computer outside NEXUS's own folders. An activated one may make disposable trial resources of its own (a sandbox
   * identity, a container) to find out what holds, and removes them.
   */
  prepare(): Promise<void>;
  /** Only for a backend whose state is `ready`. */
  confine(workload: Workload): Confined;
  /** No confined program is to write these folders any more. Resolves with anything the record should say about that. */
  release?(folders: string[], owner: Owner): Promise<void | string>;
  /** Waits for the removals under way of what was made for programs that have ended. */
  settled?(): Promise<void>;
}
