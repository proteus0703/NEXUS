/**
 * Runs workloads on the backends (NEXUS-06). A workload is started only on a backend that is ready and gives every
 * guarantee the policy asks for; there is no falling back to a weaker one. The limits NEXUS itself enforces (time, output,
 * disk) are applied here, and what the run used is put together with what it ran under.
 */
import { writeFileSync } from "node:fs";
import { NexusError } from "../errors.ts";
import type { ProcessHandle, ProcessResult, ProcessSupervisor } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";
import { appContainerBackend } from "./appcontainer.ts";
import type { IsolationBackend, Workload } from "./backend.ts";
import { folderBytes, folderBytesAsync } from "./disk.ts";
import { nodePermissionBackend } from "./node-backend.ts";
import { plannedBackends } from "./planned.ts";
import { containerBackend } from "./container/backend.ts";
import { unmet } from "./policy.ts";
import type { BackendReport, IsolationPolicy, RunUsage } from "./types.ts";
import { windowsJobBackend } from "./windows-job.ts";

const DISK_EVERY_MS = 200;
/** How much more must have been read from a program before the job host is told again: it allows twice as much. */
const RECEIVED_STEP = 8 * 1024 * 1024;
const WORKER_WAIT_MS = 10_000;
const MB = 1024 * 1024;
/**
 * All a program may write in all, however little of it stays: what bounds data in files it removed while holding them open,
 * which no count of the folders finds. Generous, as rewriting is ordinary.
 */
export const writeVolume = (diskMb: number): number => Math.max(512, 8 * diskMb) * MB;

/** In the order in which they are preferred. */
export const defaultBackends = (): IsolationBackend[] => {
  const [distribution, machine] = plannedBackends();
  return [windowsJobBackend(), appContainerBackend(), distribution!, containerBackend(), machine!, nodePermissionBackend()];
};

export interface Launched {
  handle: ProcessHandle;
  backend: IsolationBackend["id"];
  enforces: BackendReport["enforces"];
  /** True when the process started is the program itself, so that `handle.pid` is its id. */
  direct: boolean;
  /** The id of the program itself, once known (at once when nothing stands between). */
  worker: Promise<number>;
  /** When the program has ended: its result, and what it used under what. */
  done: Promise<{ result: ProcessResult; usage: RunUsage; notStarted?: string }>;
}

/** Told which folders are opened to confined programs and which have been closed again, to keep that beyond this process. */
export interface OpenedFolders { opened(folder: string): void; closed(folder: string): void }

export class Isolation {
  #opened: OpenedFolders | undefined;
  #backends: IsolationBackend[];
  #supervisor: ProcessSupervisor;
  #preparing: Promise<void> | null = null;
  #prepared = false;
  /** How many holders each writable folder has, and the clean-up under way, by folder. */
  #held = new Map<string, number>();
  #releasing = new Map<Promise<void>, string>();
  /** How often NEXUS itself has written to each folder. */
  #writes = new Map<string, number>();
  /** For each folder, the programs running that can write it, and how often such a program has started or ended. */
  #running = new Map<string, number>();
  #programs = new Map<string, number>();
  /** The folders NEXUS is changing over several turns of the event loop. */
  #rewriting = new Map<string, Promise<void>>();

  /** What a backend found, in closing a folder, that the record should say. */
  #noted: (owner: Owner, what: string) => void;

  constructor(supervisor: ProcessSupervisor, backends: IsolationBackend[] = defaultBackends(), noted: (owner: Owner, what: string) => void = () => undefined, opened?: OpenedFolders) {
    this.#supervisor = supervisor;
    this.#backends = backends;
    this.#noted = noted;
    this.#opened = opened;
  }

  reports(): BackendReport[] { return this.#backends.map((b) => b.report()); }

  /** Makes every backend ready or unavailable. */
  prepare(): Promise<void> {
    return (this.#preparing ??= Promise.all(this.#backends.map((b) => b.prepare().catch(() => undefined))).then(() => { this.#prepared = true; }));
  }

  /**
   * What to wait for before starting anything that writes to `folders` (all folders when not said); null when there is
   * nothing to wait for. Hold the folders first: then no clean-up of theirs can begin after this.
   */
  pending(folders?: readonly string[]): Promise<void> | null {
    const under = (): Array<Promise<void>> => [...this.#releasing].filter(([, folder]) => !folders || folders.includes(folder)).map(([work]) => work);
    if (this.#prepared && under().length === 0) return null;
    return this.prepare().then(async () => { for (let busy = under(); busy.length; busy = under()) await Promise.all(busy); });
  }

  /** The first backend that is ready and meets the policy; otherwise nothing may run. */
  select(policy: IsolationPolicy): IsolationBackend {
    const why: string[] = [];
    for (const backend of this.#backends) {
      const report = backend.report();
      const missing = unmet(policy, report.enforces);
      if (report.state === "ready" && missing.length === 0) return backend;
      if (report.state !== "designed") why.push(`${report.name}: ${report.state !== "ready" ? report.detail : `does not give ${missing.join(", ")}`}`);
    }
    throw new NexusError("ISOLATION_UNAVAILABLE", `nothing may run: no isolation on this computer meets the policy. ${why.join(" | ")}`.slice(0, 1500));
  }

  /**
   * Starts a workload now. `pending()` must have been waited for. `holds` is what the writable folders hold at this moment,
   * from a caller that has measured it; it is measured here, in one piece, for one that has not.
   */
  start(workload: Workload, policy: IsolationPolicy, holds?: number): Launched {
    const backend = this.select(policy);
    const { limits } = workload;
    const writable = workload.folders.write;
    const current = holds ?? folderBytes(writable);
    const baseline = workload.diskBaseline ?? current;
    // Growth from a count that stopped short cannot be measured: nothing starts under a limit that could not be kept.
    if (baseline >= Number.MAX_SAFE_INTEGER) throw new NexusError("LIMIT_REACHED", "the run's folders hold more than can be counted, are nested too deep, or cannot all be examined, so the disk limit could not be kept");
    if (current - baseline > limits.diskMb * MB) {
      throw new NexusError("LIMIT_REACHED", `the run has already added more than ${limits.diskMb} MB to its folders, so no further program is started`);
    }
    // The job's count of bytes written takes in what it sends NEXUS over its pipes and output. How much of that NEXUS has
    // read is put beside the report, for the job host to take off before it calls the volume passed.
    const received = `${workload.reportPath}.received`;
    const confined = backend.confine({ ...workload, disk: { holds: current, ceiling: baseline + limits.diskMb * MB, writes: writeVolume(limits.diskMb), received } });
    let handle: ProcessHandle;
    try { handle = this.#supervisor.start({ ...confined.spec, outputLimitBytes: limits.outputBytes }); }
    catch (e) {
      // Nothing was started, so no end will be measured: said now, the backend gives back what it claimed for the program.
      confined.measure({ outcome: "spawn-failed", exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: 0, outputBytes: 0, reason: (e as Error).message });
      throw e;
    }

    const count = (by: number): void => {
      for (const folder of writable) {
        this.#running.set(folder, (this.#running.get(folder) ?? 0) + by);
        this.#programs.set(folder, (this.#programs.get(folder) ?? 0) + 1);
      }
    };
    count(1);
    void handle.done.then(() => count(-1)); // first of those who wait for its end, so that they find it counted

    let tell = (): void => undefined;
    if (confined.diskWatch) {
      let piped = 0, told = 0;
      tell = (): void => {
        const all = piped + handle.outputBytes();
        if (all - told < RECEIVED_STEP) return;
        // The host may be reading it just now: then it is said again with the next piece.
        try { writeFileSync(received, String(all)); told = all; } catch { /* if it is never said, the host stops at the volume */ }
      };
      handle.fromChild?.on("data", (chunk) => { piped += chunk.length; tell(); });
      handle.onOutput(tell);
    }

    let diskBytes = 0;
    let overDisk = false;
    const measureDisk = async (): Promise<void> => {
      tell(); // standard error has no listener of its own
      const holds = await folderBytesAsync(writable);
      diskBytes = Math.max(diskBytes, holds - baseline);
      if (!overDisk && diskBytes > limits.diskMb * MB) {
        overDisk = true;
        void handle.exceed(holds < Number.MAX_SAFE_INTEGER ? `more than ${limits.diskMb} MB written to the run's folders`
          : "what the run's folders hold could not be counted, so the disk limit could not be kept");
      }
    };
    // Looked at again and again while it runs, off the event loop. One look begins a while after the last has ended, so a
    // look that takes long, as of many files, comes correspondingly less often.
    let ended = false;
    let looking = Promise.resolve();
    let sampling: ReturnType<typeof setTimeout>;
    const sample = (): void => { looking = measureDisk().then(() => { if (!ended) sampling = setTimeout(sample, DISK_EVERY_MS); }); };
    sampling = setTimeout(sample, DISK_EVERY_MS);

    const done = handle.done.then(async (result) => {
      ended = true;
      clearTimeout(sampling);
      await looking;
      await measureDisk(); // what was written between the last sample and the end still counts
      const { notStarted, diskStop, ...measured } = confined.measure(result);
      const disk = overDisk || diskStop !== undefined;
      const endedBy = disk ? "disk" : result.outcome === "timeout" ? "duration" : result.outcome === "limit" ? "output" : measured.endedBy;
      // One that passed the limit and ended before it could be stopped was still stopped by it, as far as the run goes.
      const outcome = disk && result.outcome === "exited" ? "limit" : result.outcome;
      const reason = result.reason ?? (diskStop === "volume" ? `wrote more than ${writeVolume(limits.diskMb) / MB} MB in all, which the disk limit of ${limits.diskMb} MB allows no program`
        : diskStop === "growth" ? `more than ${limits.diskMb} MB written to the run's folders` : undefined);
      const stoppedBy = diskStop === "volume" ? "write-volume" as const : diskStop === "growth" ? "write-counter" as const : overDisk ? "sample" as const : undefined;
      const usage: RunUsage = {
        ...measured, wallMs: result.durationMs, outputBytes: result.outputBytes, diskMb: Math.ceil(diskBytes / MB),
        diskControl: { hardQuota: false, watch: confined.diskWatch ? "write-counter and samples" : "samples", ...(stoppedBy ? { stoppedBy } : {}) },
        ...(endedBy ? { endedBy } : {}), backend: backend.id, enforces: backend.report().enforces, limits,
      };
      return { result: { ...result, outcome, ...(reason === undefined ? {} : { reason }) }, usage, ...(notStarted === undefined ? {} : { notStarted }) };
    });

    const worker = (async (): Promise<number> => {
      const known = confined.spec.workerPid;
      for (const deadline = Date.now() + WORKER_WAIT_MS; known && known() === undefined && !ended && Date.now() < deadline;) {
        await new Promise((resolve) => { setTimeout(resolve, 5); });
      }
      return handle.workerPid();
    })();
    return { handle, backend: backend.id, enforces: backend.report().enforces, direct: !confined.spec.workerPid, worker, done };
  }

  /** Says that a session may have confined programs write `folder`, until it is given back. */
  hold(folder: string): void {
    this.#opened?.opened(folder); // first: what cannot be put on record is not opened
    this.#held.set(folder, (this.#held.get(folder) ?? 0) + 1);
  }

  /** Gives a held folder back; when nobody holds it, the backends close it to confined programs again. */
  release(folder: string, owner: Owner): Promise<void> {
    const left = (this.#held.get(folder) ?? 1) - 1;
    if (left > 0) { this.#held.set(folder, left); return Promise.resolve(); }
    this.#held.delete(folder);
    return this.close(folder, owner);
  }

  /** NEXUS itself wrote to a folder programs are measured by: a count under way there may not have it. */
  wrote(folder: string): void { this.#writes.set(folder, (this.#writes.get(folder) ?? 0) + 1); }

  /** Changes whenever NEXUS writes to one of the folders. */
  writes(folders: readonly string[]): number { return folders.reduce((sum, folder) => sum + (this.#writes.get(folder) ?? 0), 0); }

  /**
   * The same value as long as neither NEXUS nor a program it started can have changed the folder, and null while such a
   * program runs. What others do to the folder is not seen here.
   */
  stamp(folder: string): string | null {
    if (this.#running.get(folder)) return null;
    return `${this.#writes.get(folder) ?? 0}:${this.#programs.get(folder) ?? 0}`;
  }

  /** NEXUS is about to change the folder over several turns of the event loop; the returned call says it has ended. */
  rewriting(folder: string): () => void {
    let ended!: () => void;
    const work = new Promise<void>((resolve) => { ended = resolve; });
    this.#rewriting.set(folder, work);
    this.wrote(folder);
    return () => {
      this.wrote(folder);
      this.#rewriting.delete(folder);
      ended();
    };
  }

  /** What to wait for before the folder is read as a whole or written to; null when nothing is changing it. */
  rewritten(folder: string): Promise<void> | null { return this.#rewriting.get(folder) ?? null; }

  /** Waits for the clean-up under way, the backends' own removals included, without preparing anything. */
  async settled(): Promise<void> {
    do {
      await Promise.all(this.#releasing.keys());
      await Promise.all(this.#backends.map((b) => b.settled?.()));
    } while (this.#releasing.size);
  }

  /**
   * Closes a folder that nobody holds, for example one a crash left open. With `after`, which must have ended first (the
   * removal of a second name of a file in there, say), a folder that someone has taken hold of meanwhile is left to them.
   * Starts that write to the folder wait for this from the moment of the call.
   */
  close(folder: string, owner: Owner, after?: Promise<unknown>): Promise<void> {
    if (this.#held.has(folder)) return Promise.resolve();
    // Only a release that every backend has made takes the folder off the record.
    const release = (): Promise<unknown> => this.prepare().then(() => Promise.all(this.#backends.map(async (b) => {
      const said = await b.release?.([folder], owner);
      if (typeof said === "string") this.#noted(owner, said);
    }))).then(() => { if (!this.#held.has(folder)) this.#opened?.closed(folder); });
    const work = (after ? after.catch(() => undefined).then(() => (this.#held.has(folder) ? undefined : release())) : release()).then(() => undefined);
    const settled: Promise<void> = work.catch(() => undefined);
    this.#releasing.set(settled, folder);
    void settled.then(() => this.#releasing.delete(settled));
    return work;
  }
}
