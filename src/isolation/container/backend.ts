/**
 * The optional disposable Linux backend: WSL containers (wslc). It is off until the owner activates it, and what it claims
 * is only what NEXUS enforces itself. Microsoft does not describe wslc as a security boundary, and nothing here has been
 * run against the real engine. The owner's steps: docs/install.md.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { removeFolder } from "../../cleanup.ts";
import { NexusError } from "../../errors.ts";
import { isWithin, samePath } from "../../execution/paths.ts";
import { ProcessSupervisor, baseEnv } from "../../execution/process.ts";
import type { Owner } from "../../execution/types.ts";
import type { Confined, IsolationBackend, Measured, Workload } from "../backend.ts";
import type { BackendReport, Enforces, Limits } from "../types.ts";
import type { ContainerSpec } from "./commands.ts";
import { ACTIVATION, ACTIVATION_SETTING, CONFIG_SETTING, activationFrom, loadConfig, readSmall, type ContainerConfig } from "./config.ts";
import { wslcDriver, type ContainerDriver } from "./driver.ts";
import { GUEST_WORK, guestCommand, guestEnv } from "./guest.ts";
import { readReport, type JobFile } from "./job-main.ts";
import { JOB_LABEL, PID_LABEL, containerName, containerUser, probeEngine, removeContainer, scratchFor, startServer, sweepOrphans, type Engine, type Toolchain } from "./lifecycle.ts";
import { checkEngineSettings, type EngineSettings } from "./settings.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RUNNER = fileURLToPath(new URL("./job-entry.ts", import.meta.url));
const OWN: Owner = { projectId: "nexus-isolation", assignmentId: "none", runId: "none", role: "implementer" };
/** NEXUS's own timer ends a run first; the ones further in are for when NEXUS cannot. */
const BACKSTOP_MS = 10_000;
const MB = 1024 * 1024;

/**
 * Only what NEXUS enforces itself. Memory, processors, network, capabilities and the file system are asked of the engine
 * and read back from it, but Microsoft's documentation promises none of them for a container, so none is claimed.
 */
const GIVEN: Enforces = {
  filesystem: "none", writes: "none", privileges: "none", network: "none", memory: "none", cpu: "none", processes: "none",
  duration: "application", output: "application", disk: "none", cleanup: "application",
};

export interface ContainerBackendOptions {
  /** Where the activation and the engine's settings are looked for. */
  env?: NodeJS.ProcessEnv;
  /** With `driver`: a stand-in engine, for tests. Neither activates the real one. */
  config?: ContainerConfig;
  driver?: ContainerDriver;
  runner?: string;
  settingsFile?: string;
  /** A folder of NEXUS's own, where engine commands are given from. */
  dir?: string;
  supervisor?: ProcessSupervisor;
}

export interface ServeRequest {
  /** The folder copied into the container; `args` are Node's, as for a process on this computer. */
  cwd: string;
  args: string[];
  /** The port the server listens on inside the container. */
  port: number;
  owner: Owner;
  limits: Limits;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface Served { origin: string; container: string; stop(): Promise<void> }

export interface ContainerBackend extends IsolationBackend {
  /**
   * A server in a container, published on 127.0.0.1. Not used by `confine`: a run checks that its own program holds the
   * announced port, and a published port is held by wslc. The container has a network, whose way out is not filtered.
   */
  serve(request: ServeRequest): Promise<Served>;
  /** Waits for the removals under way. */
  settled(): Promise<void>;
}

type CheckedSettings = Extract<EngineSettings, { ok: true }>;

/** What on this computer would keep the real engine from being asked at all. Looks only; starts nothing. */
export function hostProblem(env: NodeJS.ProcessEnv, settings: CheckedSettings, session: string | undefined): string | null {
  const executable = join(env.ProgramFiles ?? "C:\\Program Files", "WSL", "wslc.exe");
  if (!existsSync(executable)) return `wslc.exe was not found at ${executable}`;
  if (session !== undefined) return null;
  const base = settings.storagePath ?? env.LOCALAPPDATA;
  if (!base || !existsSync(join(base, "wslc", "sessions"))) return "there is no wslc session store yet, so no image was pulled; NEXUS makes none";
  return null;
}

interface Ready { config: ContainerConfig; driver: ContainerDriver; settings: CheckedSettings; toolchain: Toolchain }

const refuse = (why: string): NexusError => new NexusError("ISOLATION_UNAVAILABLE", `not run in a container: ${why}`);

/** The arguments as the container names this computer's folder `cwd`, and what still names it. */
function guestArgs(cwd: string, args: string[]): { command: string[]; namesHere(text: string): boolean } {
  const command = args.map((a) => isAbsolute(a) && (samePath(a, cwd) || isWithin(cwd, a)) ? [GUEST_WORK, ...relative(cwd, a).split(sep)].filter(Boolean).join("/") : a);
  // A name of this computer's folder means nothing in the container, and is not the container's to learn.
  const spellings = [cwd, cwd.replaceAll("\\", "/"), pathToFileURL(cwd).href.slice("file:///".length)].map((s) => s.toLowerCase());
  const namesHere = (text: string): boolean => spellings.some((s) => text.toLowerCase().includes(s));
  if (command.some(namesHere)) throw refuse("an argument names a folder of this computer in a form that is not translated");
  return { command, namesHere };
}

/** A workload written for this computer, as one for a container: the same program on a copy of the same folder. */
function translate(workload: Workload): { command: string[]; env: Record<string, string>; writeBack: boolean } {
  if (workload.kind !== "command") throw refuse("a server in a container is reached through a published port, which the run cannot yet check; servers are not wired to this backend");
  const cwd = resolve(workload.cwd);
  const within = (path: string): boolean => samePath(path, cwd) || isWithin(cwd, path);
  // The only other folder is the run's own home, which the container has a fresh one of. Anything else would be missing
  // there, and what was written to it would be lost without a word.
  const home = workload.env.HOME;
  const other = [...workload.folders.read, ...workload.folders.write].find((folder) => !within(folder) && !(home !== undefined && samePath(folder, home)));
  if (other !== undefined) throw refuse(`it may use a folder outside its own (${basename(other)}), which is not copied`);
  const { command, namesHere } = guestArgs(cwd, workload.args);
  const standard = new Set(Object.keys(baseEnv(cwd)));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(workload.env)) {
    if (standard.has(name)) continue; // this computer's, not the container's
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || value.length > 4096 || /[\0\r\n]/.test(value)) throw refuse(`the environment variable ${name.slice(0, 40)} cannot be passed`);
    if (namesHere(value)) throw refuse(`the environment variable ${name} names a folder of this computer`);
    env[name] = value;
  }
  return {
    command,
    env,
    writeBack: workload.folders.write.some((folder) => samePath(folder, cwd)),
  };
}

export function containerBackend(options: ContainerBackendOptions = {}): ContainerBackend {
  const env = options.env ?? process.env;
  const dir = options.dir ?? join(REPO, "var", "container");
  const supervisor = options.supervisor ?? new ProcessSupervisor();
  /** Marks this installation's containers, so that no other's are ever removed. */
  const installation = createHash("sha256").update(resolve(dir).toLowerCase()).digest("hex").slice(0, 16);
  const labels = (): Record<string, string> => ({ [JOB_LABEL]: installation, [PID_LABEL]: String(process.pid) });
  const pending = new Set<Promise<void>>();
  const failures: string[] = [];
  let ready: Ready | null = null;
  let state: Pick<BackendReport, "state" | "detail"> = { state: "approval-required", detail: "Not checked yet." };

  const warnings = (): string[] => {
    const config = ready?.config;
    return [
      "UNVERIFIED: no command of this backend has been run against the real wslc.",
      "Microsoft does not describe WSL containers as a security boundary.",
      "--network none, --cap-drop ALL, --memory and --cpus are asked for and read back from the engine; none is claimed. nproc counts threads and is not a process limit. No disk quota per container.",
      ...(config && config.session === undefined ? ["Containers run in the default session of this Windows user, which every other use of wslc by that user shares: its virtual machine, images and disk."] : []),
      "If NEXUS runs with administrator rights, wslc uses the administrator's session and its processes on the computer hold those rights.",
      "A change to the wslc settings takes effect only when the session is ended; NEXUS cannot tell which settings a running session has.",
      ...failures.slice(-5),
    ];
  };

  async function check(): Promise<Ready | null> {
    let { config, driver } = options;
    let activated = false;
    if (!driver) {
      const activation = activationFrom(env);
      if (!activation) return null;
      if (process.platform !== "win32") throw new NexusError("ISOLATION_UNAVAILABLE", "wslc exists only on Windows");
      config = loadConfig(activation.configPath);
      activated = true;
    }
    if (!config) throw new NexusError("ISOLATION_UNAVAILABLE", "there is no container configuration");
    const local = env.LOCALAPPDATA;
    const file = options.settingsFile ?? (local ? join(local, "wslc", "settings.yaml") : undefined);
    const settings = checkEngineSettings(file === undefined ? null : readSmall(file));
    if (!settings.ok) throw new NexusError("ISOLATION_UNAVAILABLE", settings.reason);
    if (activated) {
      const problem = hostProblem(env, settings, config.session);
      if (problem) throw new NexusError("ISOLATION_UNAVAILABLE", problem);
      driver = wslcDriver({ activation: ACTIVATION, ...(config.session === undefined ? {} : { session: config.session }), env });
    }
    mkdirSync(dir, { recursive: true });
    const engine: Engine = { driver: driver!, supervisor, cwd: dir, owner: OWN };
    const toolchain = await probeEngine(engine, config, labels());
    await sweepOrphans(engine, installation);
    return { config, driver: driver!, settings, toolchain };
  }

  /** Removes a container whose job did not say it was removed, and what was staged for it. */
  function cleanUp(found: Ready, owner: Owner, name: string, scratch: string): void {
    const work = (async (): Promise<void> => {
      if (!await removeContainer({ driver: found.driver, supervisor, cwd: dir, owner }, name)) {
        failures.push(`The container ${name} could not be removed; remove it with: wslc container remove --force ${name}`);
      }
      removeFolder(scratch);
    })().catch((e: Error) => { failures.push(`Clean-up after ${name} failed: ${e.message.slice(0, 200)}`); });
    pending.add(work);
    void work.then(() => pending.delete(work));
  }

  const settled = async (): Promise<void> => { while (pending.size) await Promise.all(pending); };

  const sized = (found: Ready, limits: Limits): Pick<ContainerSpec, "image" | "labels" | "user" | "memoryMb" | "cpus" | "threads"> => ({
    image: found.config.image, labels: labels(), user: containerUser(), memoryMb: limits.memoryMb,
    cpus: Math.max(1, Math.floor(found.settings.cpuCount * limits.cpuPercent / 100)), threads: found.config.threads,
  });
  const bounds = ({ config }: Ready, limits: Limits): { files: number; inputBytes: number; outputBytes: number } =>
    ({ files: config.inputFiles, inputBytes: config.inputMb * MB, outputBytes: Math.min(config.transferMb, limits.diskMb) * MB });

  async function serve(request: ServeRequest): Promise<Served> {
    const found = ready;
    if (!found) throw new NexusError("ISOLATION_UNAVAILABLE", state.detail);
    const { port, signal } = request;
    if (!found.config.publishServers) throw refuse("a published server needs a network whose way out is not filtered, and the configuration does not set publishServers");
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw refuse("the server's port must be between 1024 and 65535");
    if (signal?.aborted) throw refuse("it was cancelled");
    const cwd = resolve(request.cwd);
    const { command } = guestArgs(cwd, request.args);
    const name = containerName();
    const container: ContainerSpec = {
      ...sized(found, request.limits), name, network: { publish: port },
      // Inside its own network namespace the server must listen on the container's interface to be published.
      env: { ...guestEnv(request.timeoutMs + BACKSTOP_MS), HOST: "0.0.0.0", PORT: String(port) },
      command: guestCommand(command),
    };
    mkdirSync(dir, { recursive: true });
    const hostPort = await startServer({ driver: found.driver, supervisor, cwd: dir, owner: request.owner },
      { container, source: cwd, scratch: join(dir, `${name}.stage`), bounds: bounds(found, request.limits) }, port);

    let gone = false;
    const stop = (): Promise<void> => {
      if (!gone) {
        gone = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        cleanUp(found, request.owner, name, join(dir, `${name}.stage`));
      }
      return settled();
    };
    const aborted = (): void => { void stop(); };
    const timer = setTimeout(aborted, request.timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) { await stop(); throw refuse("it was cancelled"); }
    return { origin: `http://127.0.0.1:${hostPort}`, container: name, stop };
  }

  return {
    id: "container",
    report: () => ({ id: "container", name: "WSL container (wslc), disposable Linux", ...state, enforces: GIVEN, verified: false, warnings: warnings() }),
    async prepare() {
      ready = null;
      try {
        ready = await check();
        if (!ready) {
          state = { state: "approval-required", detail: `Not activated, so wslc is never started. The owner sets ${ACTIVATION_SETTING}=${ACTIVATION} and ${CONFIG_SETTING} to a configuration file, after the steps in docs/install.md.` };
          return;
        }
        const { image, node, engine, architecture } = ready.toolchain;
        state = { state: "ready", detail: `Image ${image} (${architecture}), Node ${node}, wslc ${engine}. Only duration, output and clean-up are claimed, all enforced by NEXUS; a policy that asks more does not use it.` };
      } catch (e) {
        state = { state: "unavailable", detail: (e as Error).message.slice(0, 600) };
      }
    },
    confine(workload: Workload): Confined {
      const found = ready;
      if (!found) throw new NexusError("ISOLATION_UNAVAILABLE", state.detail);
      const { command, env: inner, writeBack } = translate(workload);
      const { toolchain } = found;
      const { limits } = workload;
      const container: ContainerSpec = {
        ...sized(found, limits), name: containerName(), network: "none",
        env: { ...inner, ...guestEnv(workload.timeoutMs + BACKSTOP_MS) }, command: guestCommand(command),
      };
      const scratch = scratchFor(workload.reportPath);
      const jobFile = `${workload.reportPath}.job.json`;
      const file: JobFile = {
        driver: found.driver.describe(), owner: workload.owner, reportPath: workload.reportPath,
        job: {
          container, source: resolve(workload.cwd), writeBack, scratch, toolchain,
          bounds: bounds(found, limits),
          timeoutMs: workload.timeoutMs + BACKSTOP_MS, outputBytes: limits.outputBytes,
        },
      };
      rmSync(workload.reportPath, { force: true });
      writeFileSync(jobFile, JSON.stringify(file));
      return {
        spec: {
          executable: process.execPath, args: ["--disable-warning=ExperimentalWarning", options.runner ?? RUNNER, jobFile],
          cwd: dirname(jobFile), env: baseEnv(dirname(jobFile)), owner: workload.owner, kind: workload.kind, timeoutMs: workload.timeoutMs, signal: workload.signal,
        },
        measure(result): Measured {
          const seen = readReport(workload.reportPath);
          rmSync(jobFile, { force: true });
          // The job says when it has removed its container. Anything else is made sure of here; a job that never started made none.
          if (seen?.removed !== true && result.outcome !== "spawn-failed") cleanUp(found, workload.owner, container.name, scratch);
          if (!seen) return result.outcome === "exited" ? { notStarted: (result.stderr || "the job program did not report").slice(0, 500) } : {};
          if (seen.notStarted !== undefined) return { notStarted: seen.notStarted };
          return seen.endedBy ? { endedBy: seen.endedBy } : {};
        },
      };
    },
    serve,
    release: () => settled(),
    settled,
  };
}
