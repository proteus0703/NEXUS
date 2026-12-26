// Test-kit only: builds an Engine with simulated agents and a synthetic owner.
import { openDb, type Db } from "../src/db.ts";
import { Engine, type EngineHooks } from "../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer, type SimOptions } from "../src/simulated.ts";
import type { ProjectConfig } from "../src/registry.ts";
import { SyntheticAuthenticator, SYNTHETIC_OWNER } from "./synthetic.ts";
import { fixedClock, REQS, AGENTS } from "./world.ts";

export interface RigOptions {
  db?: Db; path?: string; projectId?: string; root?: string; config?: Partial<ProjectConfig>;
  arch?: SimOptions & { assessments?: Array<"pass" | "fail"> };
  impl?: SimOptions;
  rev?: SimOptions & { verdicts?: Array<"pass" | "fail"> };
  skipProject?: boolean;
  hooks?: EngineHooks;
}
export function rig(opts: RigOptions = {}) {
  const db = opts.db ?? openDb(opts.path ?? ":memory:");
  const now = fixedClock();
  const architect = new SimulatedArchitect(AGENTS.architect, opts.arch ?? {});
  const implementer = new SimulatedImplementer(AGENTS.implementer, opts.impl ?? {});
  const reviewer = new SimulatedReviewer(AGENTS.reviewer, opts.rev ?? {});
  const engine = new Engine({ ...(opts.hooks ? { hooks: opts.hooks } : {}),
    db, agents: [architect, implementer, reviewer], authenticator: new SyntheticAuthenticator(), now,
  });
  const projectId = opts.projectId ?? "P-1";
  if (!opts.skipProject && !engine.registry.getProject(projectId)) {
    engine.registerProject({
      id: projectId, name: projectId, workspaceRoot: opts.root ?? `C:/synthetic/${projectId}`,
      config: { runTimeoutMs: 2000, ...opts.config },
    });
  }
  const snapshot = opts.skipProject ? null : (engine.registry.latestSnapshot(projectId) ?? engine.freezeRequirements(projectId, REQS));
  const create = (title = "synthetic assignment") => engine.createAssignment(projectId, { title, agents: AGENTS });
  return { db, engine, projectId, snapshot, now, architect, implementer, reviewer, create };
}
export type Rig = ReturnType<typeof rig>;

/** Answers the assignment's open approval request with the synthetic owner. Confirms high-impact requests. */
export function answer(engine: Engine, projectId: string, assignmentId: string, verdict: "approve" | "reject" = "approve", credential: unknown = SYNTHETIC_OWNER) {
  const req = engine.approvals.openRequest(projectId, assignmentId);
  if (!req) throw new Error("no open request");
  const base = { requestId: req.id, projectId, assignmentId, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision };
  const r = engine.approvals.submitDecision(credential, { ...base, verdict });
  if (r.outcome === "awaiting_confirmation") return engine.approvals.confirmDecision(credential, { ...base, token: r.confirmationToken });
  return r;
}

/** Drives an assignment to the given state with approvals, using the happy path. */
export async function drive(r: Rig, assignmentId: string, upTo: "REQUIREMENTS_APPROVAL" | "AWAITING_OWNER_APPROVAL") {
  r.engine.start(r.projectId, assignmentId);
  let a = await r.engine.runToWait(r.projectId, assignmentId);
  if (upTo === "REQUIREMENTS_APPROVAL") return a;
  answer(r.engine, r.projectId, assignmentId);
  a = await r.engine.runToWait(r.projectId, assignmentId);
  return a;
}
export { SYNTHETIC_OWNER };
