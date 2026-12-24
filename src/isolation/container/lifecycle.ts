/**
 * The life of one disposable container: created from the pinned image, checked, given a copy of its folder, run, asked for
 * what changed, and removed whatever happened. A container is never used twice. Every engine command is bounded.
 */
import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeFolder } from "../../cleanup.ts";
import { NexusError } from "../../errors.ts";
import type { ProcessResult, ProcessSupervisor } from "../../execution/process.ts";
import type { Owner } from "../../execution/types.ts";
import { commands, type ContainerSpec } from "./commands.ts";
import { readSmall, type ContainerConfig } from "./config.ts";
import type { ContainerDriver, EngineRun } from "./driver.ts";
import { GUEST_WORK, guestCommand, guestEnv } from "./guest.ts";
import { parseContainers, parseImage, parseVersion, publishedPort, unapplied, type Inspected } from "./inspect.ts";
import { readSingleFile } from "./tar.ts";
import { applyBundle, parseBundle, stageInputs, type Bounds, type Staged } from "./transfer.ts";

/** 3.0.5 is the first release with `--cap-drop`. */
const LEAST_VERSION = [3, 0, 5] as const;
const ENGINE_MS = 60_000;
const BUNDLE = "/tmp/nexus/out/bundle.json";
export const JOB_LABEL = "org.nexus.job";
export const PID_LABEL = "org.nexus.pid";

export interface Engine { driver: ContainerDriver; supervisor: ProcessSupervisor; cwd: string; owner: Owner }
export interface Toolchain { engine: string; node: string; image: string; imageId: string; architecture: string }

export interface Job {
  container: ContainerSpec;
  /** The folder of the computer that is copied in, and written to afterwards when `writeBack`. */
  source: string;
  writeBack: boolean;
  /** A folder of NEXUS's own for the staging; removed at the end. */
  scratch: string;
  bounds: Bounds;
  timeoutMs: number;
  outputBytes: number;
  toolchain: Toolchain;
}

/** Which bytes went in, which came back, and what ran them. NEXUS computes every hash itself. */
export interface Provenance extends Toolchain {
  command: string[];
  sent: Record<string, string>;
  returned: Record<string, string>;
  removed: string[];
  skipped: string[];
}

export interface JobResult {
  /** The container's own exit code; null when its program did not end by itself. */
  exitCode: number | null;
  notStarted?: string;
  /** Why what it did was not taken back. */
  discarded?: string;
  endedBy?: "output";
  removed: boolean;
  provenance: Provenance;
}

export const containerName = (): string => `nexus-${randomBytes(8).toString("hex")}`;
/** A user id of one container's own, above those of any image and never root. */
export const containerUser = (): number => randomInt(20_000, 60_000);

const run = (engine: Engine, extra: Partial<EngineRun> = {}): EngineRun => ({ cwd: engine.cwd, owner: engine.owner, kind: "tool", timeoutMs: ENGINE_MS, maxOutputBytes: 1024 * 1024, ...extra });

async function command(engine: Engine, args: string[], extra: Partial<EngineRun> = {}, internal = false): Promise<ProcessResult> {
  const spec = engine.driver.spec(args, run(engine, extra));
  return engine.supervisor.start({ ...spec, internal }).done;
}

/** One that must succeed. */
async function must(engine: Engine, args: string[], extra: Partial<EngineRun> = {}, internal = false): Promise<ProcessResult> {
  const r = await command(engine, args, extra, internal);
  if (r.outcome !== "exited" || r.exitCode !== 0 || r.truncated) {
    throw new NexusError("ISOLATION_UNAVAILABLE", `wslc ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.reason || `exit code ${r.exitCode}`).trim().slice(0, 300)}`);
  }
  return r;
}

const inspect = async (engine: Engine, name: string): Promise<Inspected | undefined> => parseContainers((await must(engine, commands.inspect(name))).stdout)[0];

/** Never refused by the process limits: a container that is to go must go. */
export async function removeContainer(engine: Engine, name: string): Promise<boolean> {
  try { await must(engine, commands.remove(name), {}, true); return true; }
  catch { return false; }
}

/** Creates a container, has the engine say it is as asked, and copies `folder` in. */
async function createContainer(engine: Engine, spec: ContainerSpec, folder?: string): Promise<void> {
  await must(engine, commands.create(spec));
  const made = await inspect(engine, spec.name);
  const wrong = made ? unapplied(made, spec) : ["it cannot be inspected"];
  if (wrong.length) throw new NexusError("ISOLATION_UNAVAILABLE", `the engine did not apply what was asked (${wrong.join(", ")}), so nothing is run in this container`);
  if (folder !== undefined) await must(engine, commands.copyIn(folder, spec.name));
}

/** Starts it and waits for its program: the output as it comes, and the container's own state afterwards, if it can be had. */
async function attach(engine: Engine, name: string, timeoutMs: number, outputBytes: number, onStdout: (chunk: string) => void): Promise<{ result: ProcessResult; state: Inspected["State"] }> {
  const handle = engine.supervisor.start(engine.driver.spec(commands.start(name, true), run(engine, { timeoutMs, outputLimitBytes: outputBytes, maxOutputBytes: outputBytes + 8 * 1024 * 1024 })));
  let sent = 0;
  handle.onOutput((all) => { if (all.length > sent) onStdout(all.slice(sent)); sent = all.length; });
  const result = await handle.done;
  // An engine that cannot say does not make a program that may have run into one that never did.
  let state: Inspected["State"];
  try { state = (await inspect(engine, name))?.State; }
  catch { state = undefined; }
  return { result, state };
}

const ran = (state: Inspected["State"]): state is { ExitCode: number; Status?: string; Running: false } =>
  state !== undefined && state.Running === false && state.Status !== "created" && typeof state.ExitCode === "number";

export async function runJob(engine: Engine, job: Job, output: { stdout(chunk: string): void; stderr(chunk: string): void }): Promise<JobResult> {
  const { container } = job;
  const result: JobResult = {
    exitCode: null, removed: true,
    provenance: { ...job.toolchain, command: container.command, sent: {}, returned: {}, removed: [], skipped: [] },
  };
  let created = false;
  let started = false;
  try {
    removeFolder(job.scratch);
    const staged = await stageInputs(job.source, job.scratch, job.bounds);
    result.provenance.sent = Object.fromEntries(staged.sent);
    created = true; // from here there may be something to remove, even when creating fails half-way
    await createContainer(engine, container, staged.folder);
    const { result: end, state } = await attach(engine, container.name, job.timeoutMs, job.outputBytes, output.stdout);
    started = state?.Status !== "created";
    if (end.stderr) output.stderr(end.stderr);
    if (end.outcome === "limit") result.endedBy = "output";
    else if (!started) result.notStarted = `the container did not start: ${end.stderr.trim().slice(0, 300)}`;
    else if (end.outcome !== "exited" || !ran(state)) result.discarded = "the engine stopped answering before the program had ended";
    else {
      result.exitCode = state.ExitCode;
      if (job.writeBack) await takeBack(engine, job, staged, result);
    }
  } catch (e) {
    const why = (e as Error).message.slice(0, 500);
    if (started) result.discarded = why;
    else result.notStarted = why;
  } finally {
    if (created) result.removed = await removeContainer(engine, container.name);
    removeFolder(job.scratch);
  }
  return result;
}

async function takeBack(engine: Engine, job: Job, staged: Staged, result: JobResult): Promise<void> {
  // Base64 and names make the file larger than what it holds.
  const largest = job.bounds.outputBytes * 2 + 4 * 1024 * 1024;
  const tar = await must(engine, commands.copyOut(job.container.name, BUNDLE), { maxOutputBytes: largest + 64 * 1024 });
  const bundle = parseBundle(readSingleFile(Buffer.from(tar.stdout, "utf8"), "bundle.json", largest), job.bounds);
  const applied = await applyBundle(staged, bundle, job.source, job.scratch, { maxFiles: job.bounds.files, maxBytes: job.bounds.inputBytes + job.bounds.outputBytes, maxDepth: 32 });
  const content = new Map(bundle.files.map((file) => [file.path, file.data]));
  result.provenance.returned = Object.fromEntries(applied.written.map((path) => [path, createHash("sha256").update(content.get(path)!).digest("hex")]));
  result.provenance.removed = applied.removed;
  result.provenance.skipped = bundle.skipped;
}

/**
 * Starts a server in a container with one port published on 127.0.0.1 and says which port of the computer that is. Nothing
 * is ever taken back from it. When it cannot be offered as asked, its container is removed.
 */
export async function startServer(engine: Engine, job: Pick<Job, "container" | "source" | "scratch" | "bounds">, port: number): Promise<number> {
  const { container } = job;
  let created = false;
  try {
    removeFolder(job.scratch);
    const staged = await stageInputs(job.source, job.scratch, job.bounds);
    created = true;
    await createContainer(engine, container, staged.folder);
    await must(engine, commands.start(container.name, false));
    const running = await inspect(engine, container.name);
    if (running?.State?.Running !== true) throw new NexusError("ISOLATION_UNAVAILABLE", "the server in the container did not stay running");
    const wrong = unapplied(running, container);
    if (wrong.length) throw new NexusError("ISOLATION_UNAVAILABLE", `the engine did not apply what was asked (${wrong.join(", ")})`);
    return publishedPort(running, port);
  } catch (e) {
    const kept = created && !await removeContainer(engine, container.name);
    throw new NexusError("ISOLATION_UNAVAILABLE", `${(e as Error).message.slice(0, 500)}${kept ? `; the container ${container.name} could not be removed` : ""}`);
  } finally { removeFolder(job.scratch); }
}

/** What the probe runs: it shows that a file goes in, that Node runs on it, and that its output and its result come back. */
const PROBE = 'require("node:fs").writeFileSync("answer.txt", process.version);\nconsole.log("nexus-probe");\n';

/**
 * Checks the engine and the image, then does once, on a file of NEXUS's own, everything a workload will need: create, check,
 * copy in, run, copy out, remove. A command that does not work as read in the documentation is found here.
 */
export async function probeEngine(engine: Engine, config: ContainerConfig, labels: Record<string, string>): Promise<Toolchain> {
  const version = parseVersion((await must(engine, commands.version())).stdout, LEAST_VERSION);
  const image = parseImage((await must(engine, commands.imageInspect(config.image))).stdout, config.image);
  const toolchain: Toolchain = { engine: version, node: config.nodeVersion, image: config.image, imageId: image.id, architecture: image.architecture };
  const folder = join(engine.cwd, `probe-${randomBytes(8).toString("hex")}`);
  const source = join(folder, "source");
  try {
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "probe.cjs"), PROBE);
    const container: ContainerSpec = {
      name: containerName(), image: config.image, labels, network: "none", user: containerUser(), memoryMb: 256, cpus: 1, threads: config.threads,
      env: guestEnv(ENGINE_MS), command: guestCommand([`${GUEST_WORK}/probe.cjs`]),
    };
    let printed = "";
    let said = "";
    const result = await runJob(engine, {
      container, source, writeBack: true, scratch: join(folder, "stage"), bounds: { files: 8, inputBytes: 65536, outputBytes: 65536 },
      timeoutMs: ENGINE_MS, outputBytes: 4096, toolchain,
    }, { stdout: (chunk) => { printed += chunk; }, stderr: (chunk) => { said += chunk; } });
    const failure = result.notStarted ?? result.discarded ?? (result.exitCode === 0 ? undefined : `its program failed: ${said.trim().slice(0, 300)}`);
    if (failure !== undefined) throw new NexusError("ISOLATION_UNAVAILABLE", `the probe container: ${failure}`);
    if (!printed.includes("nexus-probe")) throw new NexusError("ISOLATION_UNAVAILABLE", "the probe container: its program's output did not come back");
    const node = readSmall(join(source, "answer.txt"), 64)?.trim() ?? "";
    if (node !== `v${config.nodeVersion}`) throw new NexusError("ISOLATION_UNAVAILABLE", `the image holds Node ${node.slice(0, 20)}, not v${config.nodeVersion}`);
    if (!result.removed) throw new NexusError("ISOLATION_UNAVAILABLE", `the probe container ${container.name} could not be removed`);
  } finally { removeFolder(folder); }
  return toolchain;
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

/** Removes containers of this installation whose NEXUS process is gone. Nobody else's are touched. */
export async function sweepOrphans(engine: Engine, installation: string): Promise<string[]> {
  const ids = (await must(engine, commands.list())).stdout.split("\n").map((line) => line.trim()).filter((id) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id));
  const removed: string[] = [];
  for (let at = 0; at < ids.length; at += 50) {
    // One that vanished meanwhile makes the command fail and is left out of the list, which is still read.
    const answer = await command(engine, commands.inspect(...ids.slice(at, at + 50)), { maxOutputBytes: 8 * 1024 * 1024 });
    for (const found of parseContainers(answer.stdout)) {
      const labels = found.Labels ?? found.Config?.Labels ?? {};
      const pid = Number(labels[PID_LABEL]);
      const id = found.Id ?? "";
      if (labels[JOB_LABEL] === installation && Number.isInteger(pid) && pid > 0 && !alive(pid) && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id)) {
        if (await removeContainer(engine, id)) removed.push(id);
      }
    }
  }
  return removed;
}

/** Where a job's staging is kept, next to the backend's report. */
export const scratchFor = (reportPath: string): string => join(`${reportPath}.stage`);
