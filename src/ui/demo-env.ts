/**
 * The disposable demonstration environment for the operational UI.
 *
 * SYNTHETIC OWNER - demonstration only, not authentication.
 * Everything here is a stand-in: simulated agents, a synthetic owner credential generated per process, synthetic
 * projects. The environment lives only under var/ui-demo, is marked in the database, and registers no adapter that could
 * reach a model or the network. With local execution asked for (NEXUS-05), two further projects have disposable
 * workspaces in which deterministic fixtures really write, test, serve and browse; their reasoning is still simulated.
 */
import { removeFolder } from "../cleanup.ts";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentRequest, AgentResponse } from "../agents.ts";
import type { OwnerAuthenticator, Principal } from "../approvals.ts";
import { getRow, openDb, withTransaction, type Db } from "../db.ts";
import { Engine } from "../engine.ts";
import { NexusError } from "../errors.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../simulated.ts";
import { confineToDemoRoot, DEMO_MARKER_KEY, DEMO_ROOT, SYNTHETIC_OWNER_LABEL } from "./confine.ts";
import { ExecutionService, GREETING_REQUIREMENTS } from "../execution/service.ts";
import { providerHooks, ProviderService } from "../runner/service.ts";
import { narrated } from "./showcase.ts";
import { isAgentStep } from "../workflow.ts";
import { applyPreset, readJson, readTeam, saveRole, writeJson } from "../workspace/config.ts";
import { runHooks } from "../workspace/limits.ts";
import { keyOf, Scheduler } from "../workspace/scheduler.ts";

export { confineToDemoRoot, DEMO_MARKER_KEY, DEMO_ROOT, SYNTHETIC_OWNER_LABEL };

export const DEMO_DB_NAME = "nexus-ui-demo.db";
const ACTIVITY_KEY = "ws_demo_activity";
/** Showcase work that is left ready and can be set running at launch, with how long each of its steps appears to take. */
interface Activity { projectId: string; assignmentId: string; thinkMs: number }
const OWNER_ID = "ui-synthetic-owner";
export const DEMO_AGENTS = { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" } as const;

/**
 * Recognises exactly one credential, generated at random for this process and held only by the UI server.
 * It authenticates a principal whose assurance is "synthetic"; it proves nothing about a person.
 */
class SyntheticUiAuthenticator implements OwnerAuthenticator {
  readonly credential = `synthetic-ui-${randomBytes(24).toString("hex")}`;
  authenticate(credential: unknown): Principal | null {
    return typeof credential === "string" && credential === this.credential ? { kind: "owner", id: OWNER_ID, assurance: "synthetic" } : null;
  }
}

export interface DemoEnv {
  engine: Engine;
  db: Db;
  dbPath: string;
  /** Held by the server only; never sent to a browser. */
  credential: string;
  /** True when this call created and seeded the database. */
  seeded: boolean;
  /** Simulated think-time for each agent step, so that activity is visible. */
  setDelay(ms: number): void;
  /** The one scheduler of this environment; the server drives its runs through it. */
  scheduler: Scheduler;
  /**
   * Sets the showcase's waiting demonstration work running, so that concurrent activity can be watched. It only runs
   * steps the workflow already allows: it answers no decision and resumes nothing. Returns what it started.
   */
  startActivity(): string[];
  /** The local execution layer, when it was asked for. */
  execution?: ExecutionService;
  /** The stand-in provider infrastructure, when it was asked for. */
  providers?: ProviderService;
  /** Ends every run, process and browser of the execution layer. Call before close(). */
  closeExecution(): Promise<void>;
  close(): void;
}

export function markDisposableDemo(db: Db, now: () => string = () => new Date().toISOString()): void {
  db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)").run(DEMO_MARKER_KEY, JSON.stringify({ purpose: "disposable operational-UI demonstration", simulatedAgentsOnly: true, createdAt: now() }));
}

/** Present from the moment the demonstration's database is made until it has been filled. */
const SEEDING_KEY = "ui_demo_seeding";

/** Whether an earlier start made this demonstration's database and ended before it had filled it. */
function firstStartCutOff(dbPath: string): boolean {
  if (!existsSync(dbPath)) return false;
  const db = openDb(dbPath);
  try {
    const has = (key: string): boolean => getRow(db, "SELECT 1 AS x FROM meta WHERE key=?", key) !== undefined;
    return has(DEMO_MARKER_KEY) && has(SEEDING_KEY);
  } finally { db.close(); }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function createDemoEnv(opts: { dir?: string; fresh?: boolean; delayMs?: number; recover?: boolean; showcase?: boolean; execution?: boolean; providers?: boolean; /** Tests only: live adapters are controlled stand-ins, so the stand-in owner may consent to a live connection. Never set by main.ts. */ standInProviders?: boolean } = {}): Promise<DemoEnv> {
  if (opts.providers && !opts.execution) throw new NexusError("INVALID_INPUT", "provider runs need local execution");
  const dir = confineToDemoRoot(opts.dir ?? DEMO_ROOT);
  const dbPath = confineToDemoRoot(join(dir, DEMO_DB_NAME));
  mkdirSync(dir, { recursive: true });
  const executionRoot = confineToDemoRoot(join(dir, "exec"));
  // A first start that was cut off left a demonstration with parts missing, which nobody has used: it is made again.
  if (opts.fresh || firstStartCutOff(dbPath)) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    for (const suffix of ["", "-wal", "-shm"]) rmSync(confineToDemoRoot(join(dir, `providers.db${suffix}`)), { force: true });
    removeFolder(executionRoot);
    removeFolder(confineToDemoRoot(join(dir, "provider")));
  }
  const existed = existsSync(dbPath);
  const db = openDb(dbPath);
  if (existed && !getRow(db, "SELECT 1 AS x FROM meta WHERE key=?", DEMO_MARKER_KEY)) {
    db.close();
    throw new NexusError("DEMO_MARKER_MISSING", `${dbPath} is not a disposable demonstration database (marker missing); refusing to use it`);
  }
  const seeding = !existed;
  if (seeding) withTransaction(db, () => { markDisposableDemo(db); db.prepare("INSERT INTO meta(key,value) VALUES(?,'true')").run(SEEDING_KEY); });

  let delay = 0;
  /** The seeded blocked assignment gets malformed output twice, the answer and its repair, and then works (decided from the persisted record). */
  const override = async (req: AgentRequest): Promise<AgentResponse | undefined> => {
    if (delay > 0) await think(req);
    if (req.step === "IMPLEMENTATION" && req.projectId === "DEMO-1" && req.assignmentId === "A-4") {
      const n = getRow<{ c: number }>(db, "SELECT count(*) c FROM agent_runs WHERE project_id=? AND assignment_id=? AND step='IMPLEMENTATION'", req.projectId, req.assignmentId)?.c ?? 0;
      if (n <= 2) return { status: "completed", turns: 1, output: { note: "synthetic malformed output: this is not an implementation report" } };
    }
    return undefined;
  };
  /** Simulated think-time. It ends early when the run can no longer count (paused or halted), and never repeats. */
  const think = async (req: AgentRequest): Promise<void> => {
    try {
      const slow = activity().find((a) => a.projectId === req.projectId && a.assignmentId === req.assignmentId);
      for (let left = slow?.thinkMs ?? delay; left > 0; left -= 250) {
        await sleep(Math.min(250, left));
        if (engine.isHalted() || engine.get(req.projectId, req.assignmentId)?.state !== req.step) return;
      }
    } catch { /* the environment was closed while waiting */ }
  };
  const activity = (): Activity[] => readJson<Activity[]>(db, ACTIVITY_KEY) ?? [];
  const auth = new SyntheticUiAuthenticator();
  const simulated = [
    new SimulatedArchitect(DEMO_AGENTS.architect, { override }),
    new SimulatedImplementer(DEMO_AGENTS.implementer, { override }),
    new SimulatedReviewer(DEMO_AGENTS.reviewer, { override, verdicts: seeding ? ["fail", "pass"] : ["pass"] }),
  ];
  const titleOf = (projectId: string, assignmentId: string): string => getRow<{ title: string }>(db, "SELECT title FROM assignments WHERE project_id=? AND id=?", projectId, assignmentId)?.title ?? assignmentId;
  const execution = opts.execution ? new ExecutionService({ db, root: executionRoot, recordsDir: dir }) : undefined;
  const registered = opts.showcase ? narrated(simulated, titleOf) : simulated;
  const providers = opts.providers && execution ? new ProviderService({ db, dir, execution, authenticator: auth, ...(opts.standInProviders === true ? { standInProviders: true } : {}) }) : undefined;
  const routed = execution ? execution.route(registered) : registered;
  const engine: Engine = new Engine({ db, hooks: providerHooks(db, runHooks(db), providers, execution), authenticator: auth, agents: providers ? providers.route(routed) : routed });
  if (providers) engine.delegationContext = (projectId) => providers.delegationContext(projectId);
  const scheduler = new Scheduler(engine);
  const env: DemoEnv = {
    engine, scheduler, db, dbPath,
    startActivity: () => {
      const started: string[] = [];
      for (const { projectId, assignmentId } of activity()) {
        const a = engine.get(projectId, assignmentId);
        if (!a || !isAgentStep(a.state) || scheduler.inFlight.has(keyOf(projectId, assignmentId))) continue;
        if (engine.isHalted() || engine.projectHaltInfo(projectId) || engine.projectPauseInfo(projectId)) continue;
        scheduler.kick(projectId, assignmentId);
        started.push(keyOf(projectId, assignmentId));
      }
      return started;
    }, credential: auth.credential, seeded: seeding,
    setDelay: (ms) => { delay = Math.max(0, Math.floor(ms)); },
    close: () => { providers?.close(); db.close(); },
    execution,
    providers,
    closeExecution: async () => { await execution?.close(); },
  };
  if (opts.recover !== false) execution?.releaseUnrecorded((id) => engine.registry.getProject(id) !== null);
  if (seeding) { await seed(env, opts.showcase === true); if (opts.showcase) await seedShowcase(env); } else if (opts.recover !== false) engine.recover();
  if (opts.recover !== false) { providers?.recover(); providers?.settleRoleChanges((id) => engine.supersedeExecution(id)); }
  if (execution) await seedLocal(env, execution);
  if (seeding) db.prepare("DELETE FROM meta WHERE key=?").run(SEEDING_KEY);
  env.setDelay(opts.delayMs ?? 600);
  return env;
}

const LOCAL_PROJECTS = [
  { id: "DEMO-LOCAL-1", name: "Greeting app (local execution)", title: "Greeting page" },
  { id: "DEMO-LOCAL-2", name: "Second greeting app (local execution)", title: "Greeting page, second copy" },
];

/**
 * Two projects with disposable workspaces, each waiting for the owner to approve its plan. What happens after that is
 * real work on this computer by deterministic fixtures. Only a project the record does not have yet is made.
 */
async function seedLocal(env: DemoEnv, execution: ExecutionService): Promise<void> {
  const { engine } = env;
  for (const p of LOCAL_PROJECTS) {
    if (engine.registry.getProject(p.id)) continue;
    const workspaceRoot = await execution.demoWorkspace(p.id);
    engine.registerProject({ id: p.id, name: p.name, workspaceRoot, config: { runTimeoutMs: 180_000 } });
    engine.freezeRequirements(p.id, GREETING_REQUIREMENTS);
    const id = engine.createAssignment(p.id, { title: p.title, agents: { ...DEMO_AGENTS } }).id;
    engine.start(p.id, id);
    await engine.runToWait(p.id, id);
  }
}

/** Answers the assignment's open request as the synthetic owner (confirming a high-impact acceptance). */
function decide(env: DemoEnv, projectId: string, assignmentId: string, verdict: "approve" | "reject"): void {
  const req = env.engine.approvals.openRequest(projectId, assignmentId);
  if (!req) throw new Error("no open request");
  const binding = { requestId: req.id, projectId, assignmentId, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision };
  const r = env.engine.approvals.submitDecision(env.credential, { ...binding, verdict });
  if (r.outcome === "awaiting_confirmation") env.engine.approvals.confirmDecision(env.credential, { ...binding, token: r.confirmationToken });
}

async function seed(env: DemoEnv, showcase: boolean): Promise<void> {
  const { engine } = env;
  engine.registerProject({ id: "DEMO-1", name: "Synthetic demo: greeting tool", workspaceRoot: "C:/synthetic/ui-demo/greeting-tool" });
  engine.freezeRequirements("DEMO-1", [
    { id: "R-1", text: "The tool prints a greeting to standard output." },
    { id: "R-2", text: "The tool exits with code 0 on success." },
    { id: "R-3", text: "The tool refuses an empty name with a clear message." },
  ]);
  // In the showcase this project's simulated runs are slow on purpose, so it is allowed longer than the default.
  engine.registerProject({ id: "DEMO-2", name: "Synthetic demo: report formatter", workspaceRoot: "C:/synthetic/ui-demo/report-formatter", config: showcase ? { runTimeoutMs: 15 * 60_000 } : undefined });
  engine.freezeRequirements("DEMO-2", [
    { id: "R-1", text: "The formatter renders a table with aligned columns." },
    { id: "R-2", text: "The formatter never loses a row." },
  ]);
  const agents = { ...DEMO_AGENTS };
  const titles = ["Greeting output", "Exit codes", "Empty-name handling", "Argument parsing"];
  for (const title of titles) engine.createAssignment("DEMO-1", { title, agents });
  engine.createAssignment("DEMO-2", { title: "Table layout", agents });

  // A-2 first, so that the reviewer's first (failing) verdict is the one it receives; then correction and acceptance request.
  engine.start("DEMO-1", "A-2");
  await engine.runToWait("DEMO-1", "A-2");
  decide(env, "DEMO-1", "A-2", "approve");
  await engine.runToWait("DEMO-1", "A-2");

  engine.start("DEMO-1", "A-1");
  await engine.runToWait("DEMO-1", "A-1");

  engine.start("DEMO-1", "A-4");
  await engine.runToWait("DEMO-1", "A-4");
  decide(env, "DEMO-1", "A-4", "approve");
  await engine.runToWait("DEMO-1", "A-4");
}

/** The two further situations the visual review needs: a completed assignment and one part-way through. */
async function seedShowcase(env: DemoEnv): Promise<void> {
  const { engine } = env;
  const agents = { ...DEMO_AGENTS };
  const done = engine.createAssignment("DEMO-1", { title: "Farewell message", agents }).id;
  engine.start("DEMO-1", done);
  await engine.runToWait("DEMO-1", done);
  decide(env, "DEMO-1", done, "approve");
  await engine.runToWait("DEMO-1", done);
  decide(env, "DEMO-1", done, "approve");

  const active = engine.createAssignment("DEMO-1", { title: "Help text", agents }).id;
  engine.start("DEMO-1", active);
  await engine.runToWait("DEMO-1", active);
  decide(env, "DEMO-1", active, "approve");
  await seedProjects(env);
}

/** Four more projects in different situations, each with its own team, so that the project list has something to show. */
async function seedProjects(env: DemoEnv): Promise<void> {
  const { engine, db } = env;
  const agents = { ...DEMO_AGENTS };
  engine.registry.renameProject("DEMO-1", "Greeting tool");
  engine.registry.renameProject("DEMO-2", "Report formatter");
  applyPreset(db, "DEMO-2", "preset-hybrid");

  const project = (id: string, name: string, preset: string, requirements: string[], config?: { runTimeoutMs: number }): void => {
    engine.registerProject({ id, name, workspaceRoot: `C:/synthetic/ui-demo/${id.toLowerCase()}`, config });
    engine.freezeRequirements(id, requirements.map((text, i) => ({ id: `R-${i + 1}`, text })));
    applyPreset(db, id, preset);
  };
  /** Starts an assignment and approves its plan, leaving it ready to be implemented. */
  const planned = async (projectId: string, title: string): Promise<string> => {
    const id = engine.createAssignment(projectId, { title, agents }).id;
    engine.start(projectId, id);
    await engine.runToWait(projectId, id);
    decide(env, projectId, id, "approve");
    return id;
  };

  engine.start("DEMO-2", "A-1");
  await engine.runToWait("DEMO-2", "A-1");
  decide(env, "DEMO-2", "A-1", "approve");

  project("DEMO-3", "Search service", "preset-anthropic", ["A search returns every item whose name contains the query.", "An empty query returns nothing."], { runTimeoutMs: 12 * 3_600_000 });
  const search = await planned("DEMO-3", "Query matching");
  await engine.step("DEMO-3", search); // implemented
  await engine.step("DEMO-3", search); // the Architect's review instructions; the independent review is next

  project("DEMO-4", "Config loader", "preset-local", ["Settings are read from one file.", "A missing setting is reported by name."]);
  await planned("DEMO-4", "Load settings");
  engine.pauseProject(env.credential, "DEMO-4");

  project("DEMO-5", "Log rotation", "preset-openai", ["A log file is rotated when it passes a size limit."]);
  // The preset's reviewer is charged by use. Nobody decided that here, so the demonstration reviews on the sign-in (D9).
  saveRole(db, "DEMO-5", "reviewer", readTeam(db, "DEMO-5").team.implementer);
  const rotate = await planned("DEMO-5", "Rotate by size");
  await engine.runToWait("DEMO-5", rotate);
  decide(env, "DEMO-5", rotate, "approve");

  writeJson(db, ACTIVITY_KEY, [
    { projectId: "DEMO-2", assignmentId: "A-1", thinkMs: 3 * 60_000 },
    { projectId: "DEMO-3", assignmentId: search, thinkMs: 4 * 3_600_000 },
  ] satisfies Activity[]);
}
