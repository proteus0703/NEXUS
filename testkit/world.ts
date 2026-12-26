// Test-kit only: shared helpers to build a database with a project, a snapshot and an assignment.
import { openDb, type Db } from "../src/db.ts";
import { ProjectRegistry, type ProjectConfig } from "../src/registry.ts";

export const fixedClock = () => {
  let n = 0;
  return () => new Date(Date.UTC(2026, 11, 17, 10, 0, n++)).toISOString();
};
export const REQS = [{ id: "R-1", text: "The tool prints a greeting." }, { id: "R-2", text: "The tool exits with code 0." }];
export const AGENTS = { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" };

export function world(opts: { path?: string; db?: Db; projectId?: string; root?: string; config?: Partial<ProjectConfig> } = {}) {
  const db: Db = opts.db ?? openDb(opts.path ?? ":memory:");
  const now = fixedClock();
  const registry = new ProjectRegistry(db, now);
  const projectId = opts.projectId ?? "P-1";
  if (!registry.getProject(projectId)) registry.registerProject({ id: projectId, name: projectId, workspaceRoot: opts.root ?? `C:/synthetic/${projectId}`, config: { maxCorrectionCycles: 2, ...opts.config } }); // newAssignment's limit, set on the project too
  const snapshot = registry.latestSnapshot(projectId) ?? registry.freezeRequirements(projectId, REQS);
  return { db, now, registry, projectId, snapshot };
}

import { createAssignment, applyTransition, patchAssignment, type Actor, type Assignment } from "../src/assignments.ts";
import type { Event } from "../src/workflow.ts";
import { digestOf } from "../src/digest.ts";

const ENGINE: Actor = { kind: "engine", id: "engine" };
const OWNER: Actor = { kind: "owner", id: "synthetic-owner", assurance: "synthetic" };

export function newAssignment(w: ReturnType<typeof world>, maxCorrectionCycles = 2): Assignment {
  return createAssignment(w.db, w.now, { projectId: w.projectId, snapshot: w.snapshot, title: "t", agents: AGENTS, maxCorrectionCycles });
}
export function fire(w: ReturnType<typeof world>, a: Assignment, ...events: Array<Event | [Event, object]>): Assignment {
  let last = a;
  for (const e of events) {
    const [event, extra] = Array.isArray(e) ? e : [e, {}];
    if (last.state === "VERIFICATION_BRIEFING" && event.startsWith("REVIEW_")) last = applyTransition(w.db, w.now, { projectId: a.projectId, assignmentId: a.id, event: "REVIEW_BRIEFED", actor: ENGINE });
    if (last.state === "VERIFICATION_BRIEFING" && event.startsWith("REVIEW_")) last = applyTransition(w.db, w.now, { projectId: a.projectId, assignmentId: a.id, event: "REVIEW_BRIEFED", actor: ENGINE });
    const ownerEv = ["REQUIREMENTS_APPROVED", "OWNER_ACCEPTED", "OWNER_REJECTED", "PAUSE", "RESUME", "HALT", "CLEAR_HALT", "RECOVER_RETRY", "UNBLOCK_RETRY", "EXTEND_CORRECTION_LIMIT", "RECOVERY_ACKNOWLEDGED"].includes(event);
    last = applyTransition(w.db, w.now, { projectId: a.projectId, assignmentId: a.id, event, actor: ownerEv ? OWNER : ENGINE, ...(extra as object) });
  }
  return last;
}
/** Inserts a candidate row and points the assignment at it (test-kit shortcut). */
export function addCandidate(w: ReturnType<typeof world>, a: Assignment, ordinal: number): { id: string; digest: string } {
  const id = `${a.id}:c${ordinal}`;
  const report = { n: ordinal };
  const digest = digestOf(report);
  w.db.prepare("INSERT INTO agent_sessions(id,project_id,assignment_id,role,agent_id,adapter,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(`SESS-${a.id}-${ordinal}`, a.projectId, a.id, "implementer", AGENTS.implementer, "simulated", "completed", w.now());
  w.db.prepare("INSERT INTO agent_runs(id,project_id,assignment_id,session_id,step,attempt,cycle,status,input_json,started_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(`RUN-${a.id}-${ordinal}`, a.projectId, a.id, `SESS-${a.id}-${ordinal}`, "IMPLEMENTATION", 1, 0, "completed", "{}", w.now());
  w.db.prepare("INSERT INTO candidates(id,project_id,assignment_id,ordinal,run_id,report_json,digest,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(id, a.projectId, a.id, ordinal, `RUN-${a.id}-${ordinal}`, JSON.stringify(report), digest, w.now());
  patchAssignment(w.db, w.now, a.projectId, a.id, { currentCandidateId: id });
  return { id, digest };
}
