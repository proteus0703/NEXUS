// SYNTHETIC test support: a scripted provider adapter and a real execution session in a disposable workspace. No model is
// called, no process is started and no network is used.
import { runAll } from "../../src/cleanup.ts";
import { join } from "node:path";
import type { Connection, ConnectionFacts, Evidence } from "../../src/capabilities/connection.ts";
import { configurationDigest } from "../../src/capabilities/connection.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import type { ExecutionSession, Role } from "../../src/execution/types.ts";
import type { BackendReport } from "../../src/isolation/types.ts";
import type { ProviderAdapter, ProviderEvent, ProviderRequest, ToolPort, ToolRecord, ToolReply, Transport } from "../../src/providers/types.ts";
import { tempDir } from "../../testkit/tmp.ts";

export const MODEL = "claude-sonnet-5-5";
export const RUNTIME = "9.9.9";
export const NOW = "2026-12-19T12:00:00.000Z";

export async function workspace(role: Role = "implementer"): Promise<{ session: ExecutionSession; cleanup: () => Promise<void> }> {
  const t = tempDir("prov-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
  const session = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: `RUN-${role}`, role });
  return { session, cleanup: () => runAll(() => host.close(), t.cleanup) };
}

export const connection = (patch: Partial<Connection> = {}): Connection => ({
  id: "CONN-1", adapterId: "synthetic", transport: "synthetic", model: MODEL, runtime: RUNTIME,
  tools: ["list_files", "read_file", "write_file"], billingAllowed: ["subscription"], programs: "none", isolationBackend: null,
  providerEgress: "unrestricted-accepted", ...patch,
});

const passed = (detail: string): Evidence => ({ result: "passed", basis: "synthetic", detail });

/** Every gate satisfied for `c`, by synthetic evidence (and an owner approval of exactly this configuration). */
export const facts = (c: Connection, patch: Partial<ConnectionFacts> = {}): ConnectionFacts => ({
  authentication: passed("synthetic sign-in"),
  model: { ...passed("synthetic model list"), model: c.model },
  toolMediation: passed("synthetic handshake"),
  billing: { ...passed("synthetic account"), source: "subscription" },
  records: passed("synthetic record sink"),
  backends: [],
  approval: { by: "owner", configuration: configurationDigest(c), expiresAt: "2026-12-26T00:00:00.000Z" },
  now: NOW,
  ...patch,
});

export const backend = (patch: Partial<BackendReport> = {}): BackendReport => ({
  id: "wsl2-distro", name: "Synthetic backend", state: "ready", detail: "synthetic", verified: true,
  enforces: { filesystem: "os", network: "os", memory: "os", cpu: "os", processes: "os", duration: "application", output: "application", disk: "none", cleanup: "os" },
  ...patch,
});

export const started = (patch: Partial<Extract<ProviderEvent, { type: "started" }>> = {}): ProviderEvent => ({
  type: "started", model: MODEL, runtime: RUNTIME, billing: "subscription", tools: ["list_files", "read_file", "write_file"], foreign: [], ...patch,
});
export const completed = (output: unknown = "done"): ProviderEvent => ({ type: "completed", output, turns: 2 });

export type Step =
  | ProviderEvent
  /** Use a NEXUS tool: announce it in the stream, then ask NEXUS through the tool port (as a tool server would). */
  | { use: string; input?: unknown }
  /** Ask NEXUS through the port without announcing it in the stream. */
  | { silent: string; input?: unknown }
  | { run: (request: ProviderRequest) => void | Promise<void> }
  | { hang: true };

export interface Scripted extends ProviderAdapter {
  starts: number; cancels: number; replies: ToolReply[]; port: ToolPort | null;
}

export function scripted(steps: Step[], transport: Transport = "synthetic", id = "synthetic"): Scripted {
  const adapter: Scripted = {
    id, transport, starts: 0, cancels: 0, replies: [], port: null,
    start(request, port) {
      adapter.starts += 1;
      adapter.port = port;
      let release: () => void = () => {};
      const stopped = new Promise<void>((resolve) => { release = resolve; });
      let cancelled = false;
      async function* events(): AsyncGenerator<ProviderEvent> {
        let n = 0;
        for (const step of steps) {
          if (cancelled) return;
          if ("type" in step) yield step;
          else if ("use" in step) {
            yield { type: "tool-use", callId: `call-${++n}`, tool: step.use, input: step.input ?? {} };
            adapter.replies.push(await port.call(step.use, step.input ?? {}));
          } else if ("silent" in step) adapter.replies.push(await port.call(step.silent, step.input ?? {}));
          else if ("run" in step) await step.run(request);
          else await stopped;
        }
      }
      return { events: events(), cancel: () => { adapter.cancels += 1; cancelled = true; release(); } };
    },
  };
  return adapter;
}

export function sink(failOn: (r: ToolRecord) => boolean = () => false): { records: ToolRecord[]; record: (r: ToolRecord) => void } {
  const records: ToolRecord[] = [];
  return { records, record: (r) => { if (failOn(r)) throw new Error("synthetic disk failure"); records.push(r); } };
}
