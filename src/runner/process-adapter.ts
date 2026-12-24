/**
 * The only provider program NEXUS can start: its own SYNTHETIC stand-in, run by the Node that runs NEXUS, under the same
 * permission flags as the programs of agents. The program and its folder are fixed here: no connection, setting or caller
 * can name another, so a vendor's command line cannot be started from here.
 *
 * Each run gets a tool server and a token of its own. The token is in the program's environment and nowhere else; the task
 * goes to it on its standard input. When NEXUS stops the run, the server refuses the token and the program is ended.
 *
 * The confinement inside the program is Node's permission model and NEXUS's two preloads: application enforcement (see
 * execution/sandbox.ts). With a boundary (boundary.ts) it also runs inside a job of the operating system.
 */
import { mkdirSync, rmdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { NexusError } from "../errors.ts";
import type { ProcessHandle, ProcessResult, ProcessSpec, ProcessSupervisor } from "../execution/process.ts";
import { sandboxArgs } from "../execution/sandbox.ts";
import type { Owner } from "../execution/types.ts";
import { ndjsonEvents } from "../providers/ndjson.ts";
import type { ProviderAdapter, ProviderEvent, ProviderRequest, ProviderRun, ToolPort } from "../providers/types.ts";
import { redact, scrubPaths } from "../redact.ts";
import { openToolServer, type ToolServer, type ToolServerEvent } from "../toolserver/server.ts";
import { providerEnvironment, type AppliedBoundary, type Bounded, type ProviderBoundary } from "./boundary.ts";

export const SYNTHETIC_ADAPTER = "synthetic-process";
export const SYNTHETIC_RUNTIME = "synthetic-1";
export const SYNTHETIC_MODEL = "synthetic-model-1";

const PROGRAM = fileURLToPath(new URL("../../testkit/provider/synthetic-provider.ts", import.meta.url));
/** All the program may say; past it the program is ended. */
const OUTPUT_LIMIT = 4 * 1024 * 1024;
/** The token outlives the run's time limit by no more than this. */
const GRACE_MS = 30_000;
/** The most a tool server grants a run for (toolserver/grant.ts). */
const LONGEST_GRANT_MS = 24 * 60 * 60_000;
const OPTION = /^[a-z][a-z-]*$/;
const WORD = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

export interface SyntheticOptions {
  supervisor: ProcessSupervisor;
  owner: Owner;
  /** A folder of NEXUS's own for the program's home and working directory. */
  folder: string;
  timeoutMs: number;
  /** What the stand-in is to do; without one it does the work of the step. */
  scenario?: string;
  protocol?: "legacy";
  /** Further options of the stand-in itself. They reach nothing but that program's arguments. */
  options?: Record<string, string>;
  onToolServer?(event: ToolServerEvent): void;
  /** What the program is run inside, beyond its own permission flags. */
  boundary?: ProviderBoundary;
  /** The connection's own settings folder, which the program may read and no other program is given. */
  configFolder?: string;
  /** Told, when the run is over, what the boundary held. */
  onBoundary?(applied: AppliedBoundary): void;
}

/** The complete lines of a program's output as they arrive, and at its end whatever is left. */
export async function* lines(handle: ProcessHandle): AsyncGenerator<string> {
  const ready: string[] = [];
  let read = 0;
  let ended = false;
  let wake: () => void = () => {};
  handle.onOutput((stdout) => {
    for (let at = stdout.indexOf("\n", read); at >= 0; at = stdout.indexOf("\n", read)) {
      ready.push(stdout.slice(read, at));
      read = at + 1;
    }
    wake();
  });
  void handle.done.then(() => { ended = true; wake(); });
  for (;;) {
    while (ready.length) yield ready.shift()!;
    if (ended) break;
    await new Promise<void>((resolve) => { wake = resolve; });
  }
  const rest = handle.output().stdout.slice(read);
  if (rest !== "") yield rest;
}

export function syntheticAdapter(o: SyntheticOptions): ProviderAdapter {
  const extra = Object.entries({
    ...(o.scenario === undefined ? {} : { scenario: o.scenario }), ...(o.protocol === undefined ? {} : { protocol: o.protocol }), ...o.options,
  });
  if (extra.some(([name]) => !OPTION.test(name))) throw new NexusError("INVALID_INPUT", "an option of the stand-in has a name that is not one");

  return {
    id: SYNTHETIC_ADAPTER, transport: "synthetic",
    start(request: ProviderRequest, tools: ToolPort): ProviderRun {
      let handle: ProcessHandle | undefined;
      let server: ToolServer | undefined;
      let cancelled = false;
      let bounded: Bounded | undefined;
      /** Why the program never ran, as far as can be told once it has ended; null when it ran, or may have. */
      let missed: string | null = null;
      let looked = false;
      /** Once, when the program has ended: the boundary's report is gone after it has been read. */
      const look = (ended: ProcessResult): void => {
        if (looked) return;
        looked = true;
        // A job helper says nothing on its standard output: whatever is there is the program's.
        missed = ended.outcome === "spawn-failed" ? ended.reason ?? "it could not be spawned" : ended.stdout === "" ? bounded?.notStarted?.() ?? null : null;
        const applied = bounded?.applied();
        if (applied && missed === null) o.onBoundary?.(applied);
      };
      const shutDown = async (): Promise<void> => {
        const ended = await handle?.terminate("the run is over");
        await server?.close();
        // Looked at here too: a run NEXUS stops is never read to its end.
        if (ended) look(ended);
        // The program cannot write, so its folder is empty. Only an empty folder is ever removed here.
        try { rmdirSync(o.folder); } catch { /* never made, already gone, or something of NEXUS's is in it */ }
      };

      /** No longer than asked for, and never past the approval. */
      const within = (ms: number): number => Math.min(ms, request.authorisedMs ?? ms);
      async function* events(): AsyncGenerator<ProviderEvent> {
        try {
          if (request.effort !== undefined && !WORD.test(request.effort)) {
            yield { type: "failed", blocked: false, reason: "the connection's reasoning setting is not one word" };
            return;
          }
          server = await openToolServer({
            tools, lifetimeMs: Math.min(within(o.timeoutMs + GRACE_MS), LONGEST_GRANT_MS), signal: request.signal, ...(o.onToolServer ? { onEvent: o.onToolServer } : {}),
          });
          if (cancelled || request.signal.aborted) return;
          mkdirSync(o.folder, { recursive: true });
          const inner: ProcessSpec = {
            executable: process.execPath,
            args: [
              ...sandboxArgs({ read: [dirname(PROGRAM), o.folder, ...(o.configFolder === undefined ? [] : [o.configFolder])], write: [] }, { connect: [server.port] }),
              PROGRAM, "--model", request.model, ...(request.effort === undefined ? [] : ["--effort", request.effort]),
              ...extra.flatMap(([name, value]) => [`--${name}`, value]),
            ],
            cwd: o.folder,
            env: providerEnvironment(o.folder, { toolUrl: server.url, toolToken: server.token, configFolder: o.configFolder }),
            owner: o.owner, kind: "tool", timeoutMs: within(o.timeoutMs), signal: request.signal,
            // Kept whole up to the limit, so that the lines read so far stay where they were.
            outputLimitBytes: OUTPUT_LIMIT, maxOutputBytes: 2 * OUTPUT_LIMIT, input: request.prompt,
          };
          bounded = o.boundary ? await o.boundary.confine(inner) : undefined;
          if (cancelled || request.signal.aborted) return;
          handle = o.supervisor.start(bounded?.spec ?? inner);
          yield* ndjsonEvents(lines(handle));
          const ended = await handle.done;
          look(ended);
          if (missed !== null) yield { type: "failed", blocked: false, reason: redact(scrubPaths(missed)) };
          else if (ended.outcome !== "exited" || ended.exitCode !== 0) {
            const why = ended.outcome === "limit" ? `output limit: ${ended.reason}` : `${ended.outcome}, exit code ${ended.exitCode}`;
            yield { type: "failed", blocked: false, reason: `the provider process ended unexpectedly: ${why}` };
          }
        } finally {
          await shutDown();
        }
      }

      return { events: events(), cancel: async () => { cancelled = true; await shutDown(); }, ran: () => handle !== undefined && missed === null };
    },
  };
}
