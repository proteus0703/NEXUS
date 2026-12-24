// SYNTHETIC test support: a whole NEXUS (engine, execution host, provider records and connections) on a disposable
// folder, with the three roles behind the SYNTHETIC provider program and one synthetic owner. Restartable.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { AgentRequest, AgentResponse } from "../../src/agents.ts";
import type { Connection } from "../../src/capabilities/connection.ts";
import { runAll } from "../../src/cleanup.ts";
import { openDb, type Db } from "../../src/db.ts";
import type { ProjectConfig } from "../../src/registry.ts";
import { Engine } from "../../src/engine.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import type { Role } from "../../src/execution/types.ts";
import type { ProviderAdapter } from "../../src/providers/types.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { ProviderConnections } from "../../src/runner/connections.ts";
import { SYNTHETIC_ADAPTER, SYNTHETIC_MODEL, SYNTHETIC_RUNTIME, syntheticAdapter } from "../../src/runner/process-adapter.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../synthetic.ts";
import { tempDir } from "../tmp.ts";
import { AGENTS } from "../world.ts";

export const P = "P1";
export const REQS = [
  { id: "R-1", text: "greet(name) returns a greeting that contains the name." },
  { id: "R-2", text: "A blank name, including one of only spaces, is answered with 'Please enter a name.'" },
  { id: "R-3", text: "The automated tests pass." },
];
/** One connection for all three roles: they stay independent because NEXUS gives each its own session and tools. */
export const CONNECTION: Connection = {
  id: "CONN-synthetic", adapterId: SYNTHETIC_ADAPTER, transport: "synthetic", model: SYNTHETIC_MODEL, runtime: SYNTHETIC_RUNTIME,
  tools: ["list_files", "read_file", "write_file", "run_tests"], billingAllowed: ["local"], programs: "synthetic-fixtures",
  isolationBackend: null, providerEgress: "unrestricted-accepted",
};
const PROGRAM = "synthetic-provider.ts";

/** `kept`: a folder another process made such a world in; it is opened, not set up, and not removed. */
export async function nexusWorld(kept?: string, config: Partial<ProjectConfig> = {}) {
  const t = kept === undefined ? tempDir("e2e-") : { dir: kept, cleanup: () => {} };
  const scenarios: Partial<Record<Role, string>> = {};
  const prompts: string[] = [];
  const providerPids = new Set<number>();
  /** The time limit each adapter was made with. */
  const limits: number[] = [];
  /** Lets a test see, and add to, what an agent is asked and what it answers. */
  const hooks: { around?(req: AgentRequest, next: (r: AgentRequest) => Promise<AgentResponse>): Promise<AgentResponse> } = {};
  /** A role with a connection of its own; the others use CONNECTION. */
  const byRole: Partial<Record<Role, Connection>> = {};
  let starts = 0;
  const supervisor = new ProcessSupervisor({
    onStart: (info, spec) => { if (spec.args.some((a) => a.endsWith(PROGRAM))) { starts += 1; providerPids.add(info.pid); } },
  });
  const authenticator = new SyntheticAuthenticator();
  let db: Db, store: ProviderStore, host: ExecutionHost, connections: ProviderConnections, engine: Engine;

  const open = (): void => {
    db = openDb(join(t.dir, "nexus.db"));
    store = new ProviderStore(join(t.dir, "providers.db"));
    host = new ExecutionHost({ root: join(t.dir, "exec"), supervisor });
    const folder = (runId: string): string => join(t.dir, "provider", runId);
    connections = new ProviderConnections({
      store, authenticator,
      adapter: (owner) => syntheticAdapter({ supervisor, owner, folder: folder(owner.runId), timeoutMs: 30_000 }),
    });
    const agents = (["architect", "implementer", "reviewer"] as const).map((role) => providerAgent({
      agentId: AGENTS[role], role, connection: () => byRole[role] ?? CONNECTION, connections, store, host,
      adapter: (owner, onToolServer, _connection, timeoutMs) => {
        const scenario = scenarios[role];
        limits.push(timeoutMs);
        const real = syntheticAdapter({
          supervisor, owner, folder: folder(owner.runId), timeoutMs: Math.min(timeoutMs, 60_000), onToolServer, ...(scenario === undefined ? {} : { scenario }),
        });
        const seen: ProviderAdapter = { id: real.id, transport: real.transport, start: (request, tools) => { prompts.push(request.prompt); return real.start(request, tools); } };
        return seen;
      },
    }));
    engine = new Engine({ db, agents: agents.map((a) => ({ ...a, run: (req: AgentRequest) => (hooks.around ? hooks.around(req, a.run) : a.run(req)) })), authenticator });
  };
  const shut = (): Promise<void> => runAll(() => host.close(), () => store.close(), () => db.close());

  open();
  let root = engine!.registry.getProject(P)?.workspaceRoot ?? "";
  if (!root) {
    root = host!.createWorkspace(P, { "README.md": "A synthetic project.\n" });
    engine!.registerProject({ id: P, name: "Synthetic project", workspaceRoot: root, config });
    engine!.freezeRequirements(P, REQS);
  }

  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const path = join(dir, n);
    return statSync(path).isDirectory() ? files(path) : [relative(root, path).replaceAll("\\", "/")];
  });

  return {
    dir: t.dir, root, supervisor, scenarios, prompts, byRole, limits, connection: CONNECTION,
    set around(value: NonNullable<typeof hooks.around>) { hooks.around = value; },
    get engine() { return engine; },
    get host() { return host; },
    get store() { return store; },
    get connections() { return connections; },
    /** Checks the connection and approves it, as the owner would. */
    async approve(connection: Connection = CONNECTION): Promise<string> {
      await connections.check(connection);
      const asked = connections.requestApproval(SYNTHETIC_OWNER, connection, new Date(Date.now() + 7 * 86_400_000).toISOString());
      return connections.confirmApproval(SYNTHETIC_OWNER, connection, asked.token).approvalId;
    },
    create: () => engine.createAssignment(P, { title: "greet()", agents: AGENTS }),
    files: (): string[] => files(root).sort(),
    read: (path: string): string => readFileSync(join(root, path), "utf8"),
    /** How many times the provider program has been started. */
    started: (): number => starts,
    async providerRunning(): Promise<number> {
      for (let i = 0; i < 1_000; i++) {
        const found = supervisor.list().find((p) => providerPids.has(p.pid));
        if (found) return found.pid;
        await new Promise((done) => setTimeout(done, 10));
      }
      throw new Error("the provider program never started");
    },
    async restart(): Promise<void> { await shut(); open(); },
    cleanup: (): Promise<void> => runAll(shut, () => supervisor.terminateAll(), t.cleanup),
  };
}
export type World = Awaited<ReturnType<typeof nexusWorld>>;
