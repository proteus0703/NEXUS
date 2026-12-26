// NEXUS-08: what asks for the password besides what did in NEXUS-07: rejecting an assignment (final), running a step again
// although its finished work is kept (it may be charged again), and changing how long a step may run. Halt and pause, which
// only stop work, never ask. Synthetic password, simulated agents, a fresh folder under var/operational.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { closeRigs, operationalRig, type Rig } from "./operational-rig.ts";
import type { AgentAdapter } from "../../src/agents.ts";
import type { OwnerAuth } from "../../src/auth/service.ts";
import { stepUpFor } from "../../src/auth/step-up.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { OPERATIONAL_MARKER_KEY } from "../../src/ui/confine.ts";
import { DEMO_AGENTS, type DemoEnv } from "../../src/ui/demo-env.ts";
import { useStandInConnections } from "../../src/workspace/config.ts";
import { runHooks } from "../../src/workspace/limits.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";

afterEach(closeRigs);

test("which of these routes ask, and for what", () => {
  assert.deepEqual(stepUpFor("decision", { requestId: "REQ-1", requestedDecision: "approve_requirements", verdict: "reject" }), { action: "assignment.reject", target: "REQ-1" });
  assert.deepEqual(stepUpFor("completed-work-run-again", { projectId: "P-1", assignmentId: "A-1", runId: "RUN-1" }), { action: "run.repeat", target: "RUN-1" });
  assert.equal(stepUpFor("completed-work-take", { projectId: "P-1", assignmentId: "A-1", runId: "RUN-1" }), null);
  assert.deepEqual(stepUpFor("time-limits", { projectId: "P-1", implementer: 60_000 }), { action: "limits.change", target: "P-1" });
  assert.deepEqual(stepUpFor("time-limits", { maxMs: 60_000 }), { action: "limits.change", target: null });
  for (const route of ["halt", "project-halt", "pause", "project-pause", "pause-all", "execution-stop"]) assert.equal(stepUpFor(route, { projectId: "P-1", assignmentId: "A-1" }), null, route);
});

/** An operational installation whose implementer finishes its work and returns it only when released. */
function slow(): { env: (dir: string, auth: OwnerAuth) => DemoEnv; release: () => void; started: () => Promise<void>; calls: () => number } {
  let release = () => {};
  let begun = () => {};
  let started = new Promise<void>((r) => { begun = r; });
  let calls = 0;
  const real = new SimulatedImplementer(DEMO_AGENTS.implementer);
  const implementer: AgentAdapter = {
    agentId: DEMO_AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req) => {
      calls++;
      const response = await real.run(req);
      const gate = new Promise<void>((r) => { release = r; });
      begun();
      started = new Promise<void>((r) => { begun = r; });
      await gate;
      return response;
    },
  };
  const env = (dir: string, auth: OwnerAuth): DemoEnv => {
    const dbPath = join(dir, "nexus.db");
    const db = openDb(dbPath);
    db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(OPERATIONAL_MARKER_KEY, "{}");
    useStandInConnections(db);
    const engine = new Engine({ db, hooks: runHooks(db), authenticator: auth.authenticator, agents: [new SimulatedArchitect(DEMO_AGENTS.architect), implementer, new SimulatedReviewer(DEMO_AGENTS.reviewer)] });
    return { engine, db, dbPath, scheduler: new Scheduler(engine), credential: "", seeded: true, startActivity: () => [], setDelay: () => {}, closeExecution: async () => {}, close: () => db.close() };
  };
  return { env, release: () => release(), started: () => started, calls: () => calls };
}

async function approved(r: Rig): Promise<{ projectId: string; assignmentId: string }> {
  await r.signIn();
  const projectId = (await r.post("project-create", { name: "Rejection" })).body.result.projectId;
  const assignmentId = (await r.post("assignments", { projectId, title: "Greeting", requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
  const at = { projectId, assignmentId };
  await r.post("start", at);
  await r.post("run", at);
  return at;
}
const binding = async (r: Rig, at: { projectId: string; assignmentId: string }) => {
  const m = (await r.get(`/api/assignment?project=${at.projectId}&id=${at.assignmentId}`)).body.result as unknown as { panels: { control: { approval: { binding: Record<string, unknown> } } } };
  return m.panels.control.approval.binding;
};

test("an assignment is rejected only after the password, for that request; halting needs none", async () => {
  const r = await operationalRig();
  const at = await approved(r);
  const body = { ...await binding(r, at), verdict: "reject" };
  const asked = await r.confirmed("decision", body);
  assert.match(asked.summary.join("\n"), /Reject "Greeting" in project "Rejection"\. This is final/);
  assert.match(asked.summary.join("\n"), /pause or halt/i);
  assert.equal(r.env.engine.get(at.projectId, at.assignmentId)!.state, "REQUIREMENTS_APPROVAL", "asking rejects nothing");
  assert.equal((await r.post("decision", body, asked.header)).status, 200);
  assert.equal(r.env.engine.get(at.projectId, at.assignmentId)!.state, "REJECTED");
  const recorded = r.env.engine.approvals.decisionLog(at.projectId, at.assignmentId).filter((d) => d.outcome === "accepted").at(-1)!;
  assert.deepEqual([recorded.verdict, (recorded.principal as { stepUp: string }).stepUp], ["reject", "assignment.reject"]);
  assert.equal((await r.post("halt", {})).status, 200);
});

test("the broker itself refuses a rejection without the password, whatever way it is reached", async () => {
  const r = await operationalRig();
  const at = await approved(r);
  const request = r.env.engine.approvals.openRequest(at.projectId, at.assignmentId)!;
  const signedIn = { authenticate: () => ({ kind: "owner" as const, id: "o", assurance: "authenticated" as const, stepUp: null }) };
  const other = new Engine({ db: r.env.db, authenticator: signedIn, agents: [] });
  assert.throws(() => other.approvals.submitDecision("x", {
    requestId: request.id, ...at, requirementsDigest: request.requirementsSnapshotDigest, candidateId: null, requestedDecision: request.requestedDecision, verdict: "reject",
  }), (e: unknown) => (e as { code?: string }).code === "STEP_UP_REQUIRED");
});

test("kept work is used without a password, and running the step again asks for one", async () => {
  const s = slow();
  const r = await operationalRig({ env: s.env });
  const at = await approved(r);
  const first = s.started();
  await r.post("decision", { ...await binding(r, at), verdict: "approve" });
  // `begins`: the step was already asked for by the decision that allowed it, so it is not asked for again.
  const cutOff = async (begins?: Promise<void>) => {
    const running = begins ? r.env.scheduler.idle() : r.post("step", at);
    await (begins ?? s.started());
    await r.post("pause", at);
    s.release();
    await running;
    await r.perform("project-resume", { projectId: at.projectId }).catch(() => undefined);
    await r.post("resume", at);
    return r.env.engine.completedWork(at.projectId, at.assignmentId)[0]!.runId;
  };
  const runId = await cutOff(first);
  assert.equal((await r.post("run", at)).body.result.waiting !== undefined, true, "it does not run again by itself");
  assert.equal(s.calls(), 1);
  const asked = await r.confirmed("completed-work-run-again", { ...at, runId });
  assert.match(asked.summary.join("\n"), /may be charged again/);
  assert.equal(s.calls(), 1);
  const begins = s.started();
  assert.equal((await r.post("completed-work-run-again", { ...at, runId }, asked.header)).status, 200);
  const second = await cutOff(begins);
  assert.equal(s.calls(), 2);
  assert.equal((await r.post("completed-work-take", { ...at, runId: second })).status, 200);
  // The work that was used goes to the next role by itself, up to the owner's acceptance.
  await r.env.scheduler.idle();
  assert.equal(r.env.engine.get(at.projectId, at.assignmentId)!.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(s.calls(), 2, "the implementation is not run again");
});

test("a step's time limit changes only after the password, and the words say from what to what", async () => {
  const r = await operationalRig();
  await r.signIn();
  const projectId = (await r.post("project-create", { name: "Limits" })).body.result.projectId;
  const body = { projectId, implementer: 3_600_000 };
  const asked = await r.confirmed("time-limits", body);
  assert.match(asked.summary.join("\n"), /implementer: 4 h -> 1 h/);
  assert.equal(r.env.engine.timeLimits(projectId).roles.implementer.ms, 4 * 3_600_000);
  assert.equal((await r.post("time-limits", body, asked.header)).status, 200);
  assert.equal(r.env.engine.timeLimits(projectId).roles.implementer.ms, 3_600_000);
  const max = await r.confirmed("time-limits", { maxMs: 1_800_000 });
  assert.match(max.summary.join("\n"), /4 h -> 30 min/);
  assert.equal((await r.post("time-limits", { maxMs: 1_800_000 }, max.header)).status, 200);
  assert.equal(r.env.engine.timeLimits(projectId).roles.implementer.ms, 1_800_000);
});
