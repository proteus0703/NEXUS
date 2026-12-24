/**
 * The isolation contract (NEXUS-06). A backend says which guarantees it can give and who enforces each one; a policy says
 * which guarantees a workload must have. A workload runs only on a backend that meets its policy. Nothing here names an
 * AI provider.
 */

/** `os`: the operating system enforces it. `application`: NEXUS or code in the program's own process does. */
export type Enforcement = "os" | "application" | "advisory" | "none";

/**
 * `filesystem`: what can be read and written. `writes`: that nothing else can be changed. `privileges`: that the program
 * holds no administrator rights, whatever NEXUS itself holds.
 */
export type Guarantee = "filesystem" | "writes" | "privileges" | "network" | "memory" | "cpu" | "processes" | "duration" | "output" | "disk" | "cleanup";

/** What a backend gives, guarantee by guarantee. `writes` and `privileges` may be left out: that means they are not given. */
export type Enforces = Record<Exclude<Guarantee, "writes" | "privileges">, Enforcement> & Partial<Record<"writes" | "privileges", Enforcement>>;

export type BackendId = "node-permission" | "windows-job" | "windows-appcontainer" | "wsl2-distro" | "container" | "virtual-machine";

/**
 * `ready`: usable now. `approval-required`: built, but needs a host change only the owner can approve.
 * `unavailable`: something it needs is missing. `designed`: not built.
 */
export type BackendState = "ready" | "approval-required" | "unavailable" | "designed";

export interface BackendReport {
  id: BackendId;
  name: string;
  state: BackendState;
  /** Why it is in that state, in plain words. */
  detail: string;
  enforces: Enforces;
  /** True only when its guarantees have been exercised against hostile test programs on this computer. */
  verified: boolean;
  /** Things the owner should know about using it here. */
  warnings?: string[];
  /** What was tried on this computer, one guarantee at a time. */
  checks?: IsolationCheck[];
  /** True when a stand-in answers for the operating system: nothing is confined, and nothing is evidence. */
  simulated?: boolean;
  /** What a program in it is declared to be given beyond its folders. */
  declares?: { capabilities: string[]; workloads: string[]; network: "none" };
  /** What it would enforce once it is ready; `enforces` says what it enforces now. */
  planned?: Enforces;
}

export interface IsolationCheck { name: string; passed: boolean; detail: string }

/** The least enforcement a workload needs for each guarantee it names. */
export type IsolationPolicy = Partial<Record<Guarantee, Enforcement>>;

export interface Limits {
  memoryMb: number;
  /** Share of all processors, 1–100. */
  cpuPercent: number;
  processes: number;
  durationMs: number;
  outputBytes: number;
  diskMb: number;
}

/** Every configurable limit: those of one program, and those across runs. */
export interface ResourcePolicy extends Limits {
  concurrentProjects: number;
  concurrentAgents: number;
  browserInstances: number;
  /** Turns one assignment may use in all. */
  agentTurns: number;
  /** Minutes the runs of one assignment may take in all; waiting for the owner does not count. */
  assignmentMinutes: number;
  correctionCycles: number;
}

/**
 * Windows gives a job no disk quota, and NEXUS sets none: `hardQuota` is false for every program. The limit is held by
 * looking, and a program is ended only after what passed it has been written. `samples`: NEXUS counts the folders about
 * every 200 ms. `write-counter and samples`: the job host also watches how much the job has written, every few
 * milliseconds. `stoppedBy` says which found it: a `sample`, the `write-counter` (the folders had grown past the limit), or
 * the `write-volume` bound on all that is written, which also counts files removed while open.
 */
export interface DiskControl {
  hardQuota: false;
  watch: "samples" | "write-counter and samples";
  stoppedBy?: "sample" | "write-counter" | "write-volume";
}

/** What one confined process used. Absent values were not measured. */
export interface Usage {
  peakMemoryMb?: number;
  cpuMs?: number;
  wallMs: number;
  outputBytes: number;
  /** What it added to the folders it could write, as NEXUS measured it. */
  diskMb?: number;
  /** How the disk limit was held for this program, so that its record is not read as a quota. */
  diskControl?: DiskControl;
  /** Named data streams the job host removed, or could not, because the folders were over the disk limit. */
  streamsOver?: number;
  streams?: string[];
  /** Connections NEXUS carried for it, and the bytes on them in both directions (gateway.ts). */
  connections?: number;
  relayedBytes?: number;
  /** The limit that ended it, when one did. */
  endedBy?: "memory" | "processes" | "duration" | "output" | "disk";
  /** Limits it reached, whether or not one ended it. */
  limitHits?: Array<"memory" | "processes">;
}

/** Usage as kept with the execution record: under what it ran. */
export interface RunUsage extends Usage {
  backend: BackendId;
  enforces: Enforces;
  limits: Limits;
}
