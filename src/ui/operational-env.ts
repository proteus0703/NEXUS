/**
 * The operational environment (NEXUS-06): a real, signed-in owner over SIMULATED agents, in a data folder of its own
 * under var/operational. No project is seeded, the connections say that no account is connected, and no adapter that could
 * reach a model or the network is registered.
 */
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { OwnerAuth } from "../auth/service.ts";
import { allRows, getRow, openDb, type Db } from "../db.ts";
import { Engine } from "../engine.ts";
import { NexusError } from "../errors.ts";
import { ExecutionService } from "../execution/service.ts";
import { providerHooks, ProviderService, type ProviderServiceOptions } from "../runner/service.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../simulated.ts";
import { useStandInConnections } from "../workspace/config.ts";
import { runHooks } from "../workspace/limits.ts";
import { AutoRecovery, driveMarks } from "../workspace/auto-recovery.ts";
import { Scheduler } from "../workspace/scheduler.ts";
import { confineToOperationalRoot, OPERATIONAL_MARKER_KEY } from "./confine.ts";
import { DEMO_AGENTS, type DemoEnv } from "./demo-env.ts";

export const OPERATIONAL_DB_NAME = "nexus.db";

/** Holds its schema and nothing else: what a first start leaves if it is cut short before it has marked the database. */
function untouched(db: Db): boolean {
  if (getRow(db, "SELECT 1 AS x FROM meta WHERE key<>'schema_version'") !== undefined) return false;
  const tables = allRows<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type='table' AND name<>'meta' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'");
  return tables.every((t) => getRow(db, `SELECT 1 AS x FROM "${t.name.replaceAll('"', '""')}"`) === undefined);
}

export function createOperationalEnv(opts: { dir: string; auth: OwnerAuth; delayMs?: number; execution?: boolean; providers?: boolean; /** Tests only: the synthetic stand-in provider is offered too. */ syntheticForTests?: boolean;
  /** Tests and the guide's pictures only: stand-ins for the vendor's programs and for Ollama, so that nothing real is started or asked. The application never sets it. */
  programs?: Pick<ProviderServiceOptions, "nativeLauncher" | "askProgram" | "ollama" | "environment" | "rights"> }): DemoEnv {
  if (opts.providers && !opts.execution) throw new NexusError("INVALID_INPUT", "provider runs need local execution");
  const dir = confineToOperationalRoot(opts.dir);
  const dbPath = confineToOperationalRoot(join(dir, OPERATIONAL_DB_NAME));
  mkdirSync(dir, { recursive: true });
  const found = existsSync(dbPath);
  const db = openDb(dbPath);
  const marked = getRow(db, "SELECT 1 AS x FROM meta WHERE key=?", OPERATIONAL_MARKER_KEY) !== undefined;
  const existed = found && (marked || !untouched(db));
  if (existed && !marked) {
    db.close();
    throw new NexusError("DEMO_MARKER_MISSING", `${dbPath} is not an operational NEXUS database (marker missing); refusing to use it`);
  }
  if (!existed) db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)").run(OPERATIONAL_MARKER_KEY, JSON.stringify({ simulatedAgentsOnly: true, createdAt: new Date().toISOString() }));

  useStandInConnections(db);

  let delay = Math.max(0, Math.floor(opts.delayMs ?? 600));
  const override = async (): Promise<undefined> => { if (delay > 0) await new Promise((r) => setTimeout(r, delay)); return undefined; };
  const simulated = [
    new SimulatedArchitect(DEMO_AGENTS.architect, { override }),
    new SimulatedImplementer(DEMO_AGENTS.implementer, { override }),
    new SimulatedReviewer(DEMO_AGENTS.reviewer, { override, verdicts: ["pass"] }),
  ];
  const execution = opts.execution ? new ExecutionService({ db, root: confineToOperationalRoot(join(dir, "exec")), recordsDir: dir, ...(opts.providers && opts.syntheticForTests !== true ? { realProvidersOnly: true } : {}) }) : undefined;
  const providers = opts.providers && execution ? new ProviderService({ db, dir, execution, authenticator: opts.auth.authenticator, operational: true, ...(opts.syntheticForTests === true ? { syntheticForTests: true } : {}), ...opts.programs }) : undefined;
  const routed = execution ? execution.route(simulated) : simulated;
  const engine = new Engine({ db, hooks: providerHooks(db, runHooks(db), providers, execution), authenticator: opts.auth.authenticator, agents: providers ? providers.route(routed) : routed });
  if (providers) engine.delegationContext = (projectId) => providers.delegationContext(projectId);
  execution?.releaseUnrecorded((id) => engine.registry.getProject(id) !== null);
  if (existed) engine.recover();
  providers?.recover();
  providers?.settleRoleChanges((id) => engine.supersedeExecution(id));
  const scheduler = new Scheduler(engine, driveMarks(db));
  const recovery = new AutoRecovery({ engine, db, scheduler });
  return {
    engine, db, dbPath, execution, providers, scheduler,
    // There is no standing credential: each action carries the grant of the session that asked for it.
    credential: "", seeded: !existed,
    // Requirement B5: what an interruption left that is safe to take up again is taken up, now and while NEXUS runs.
    startActivity: () => { recovery.start(); return []; },
    setDelay: (ms) => { delay = Math.max(0, Math.floor(ms)); },
    closeExecution: async () => { recovery.stop(); await execution?.close(); },
    close: () => { recovery.stop(); providers?.close(); db.close(); },
  };
}

/** What the launcher says of the record it opened. Only the demonstration is given any data when its record is made. */
export function recordLine(dbPath: string, created: boolean, operational: boolean): string {
  const state = !created ? "existing record reopened" : operational ? "created, empty" : "created and seeded with synthetic data";
  return `Database:        ${dbPath}   (${state})`;
}
