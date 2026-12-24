// The project activity overview (NEXUS-04B §4): what the server reports for it and how the page arranges it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { activityRows, activitySummary, durationText, selectRows } from "../../ui/public/activity.js";
import { projectSummaries } from "../../src/ui/projects.ts";
import { buildOverview } from "../../src/ui/readmodel.ts";
import type { DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

after(cleanupScratch);

const context = (env: DemoEnv, inFlight: string[] = []) => ({ engine: env.engine, db: env.db, inFlight: new Set<string>(inFlight), confirmable: () => true, queued: () => [] });
const assignment = (env: DemoEnv, id: string, inFlight: string[] = [], now?: number) =>
  projectSummaries(context(env, inFlight), now).projects[0]!.assignments.find((a) => a.id === id)!;
/** Sets the recorded times of one run, so a duration is known exactly. */
const times = (env: DemoEnv, runId: string, started: string, ended: string | null, status: string) =>
  env.db.prepare("UPDATE agent_runs SET started_at=?, ended_at=?, status=? WHERE id=?").run(started, ended, status, runId);
const runIds = (env: DemoEnv, id: string) => (env.db.prepare("SELECT id FROM agent_runs WHERE assignment_id=? AND project_id='DEMO-1' ORDER BY rowid").all(id) as Array<{ id: string }>).map((r) => r.id);

test("execution time is measured from recorded runs; interrupted runs are counted as unmeasured", async () => {
  const env = await demoEnv();
  const ids = runIds(env, "A-2");
  env.db.prepare("UPDATE agent_runs SET started_at='2026-01-01T00:00:00.000Z', ended_at='2026-01-01T00:00:00.000Z' WHERE assignment_id='A-2' AND project_id='DEMO-1'").run();
  times(env, ids[0]!, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:10.000Z", "completed");
  times(env, ids[1]!, "2026-01-01T00:01:00.000Z", "2026-01-01T00:01:05.000Z", "failed");
  times(env, ids[2]!, "2026-01-01T00:02:00.000Z", "2026-01-01T09:00:00.000Z", "interrupted");
  const a = assignment(env, "A-2");
  assert.equal(a.executedMs, 15_000);
  assert.equal(a.unmeasuredRuns, 1);
  assert.equal(a.activeRole, null);
  assert.equal(a.correctionCycle, 1);
  assert.equal(a.maxCorrectionCycles, env.engine.get("DEMO-1", "A-2")!.maxCorrectionCycles);
  assert.ok(a.lastActivityAt >= a.updatedAt && a.lastActivityAt >= "2026-01-01T09:00:00.000Z");
  env.close();
});

test("a run in flight names the working role and counts up to now", async () => {
  const env = await demoEnv();
  env.engine.start("DEMO-1", "A-3");
  env.db.prepare("UPDATE agent_runs SET status='completed' WHERE status='running'").run();
  const id = runIds(env, "A-2")[0]!;
  env.db.prepare("UPDATE agent_runs SET assignment_id='A-3' WHERE id=?").run(id);
  times(env, id, "2026-01-01T00:00:00.000Z", null, "running");
  const a = assignment(env, "A-3", ["DEMO-1/A-3"], Date.parse("2026-01-01T00:02:30.000Z"));
  assert.equal(a.activeRole, "architect");
  assert.equal(a.executedMs, 150_000);
  env.close();
});

test("durations read plainly and only change once a minute", () => {
  assert.deepEqual([0, 900, 59_000, 60_000, 125_000, 3_600_000, 3_900_000, 49 * 3_600_000].map(durationText),
    ["none yet", "under 1 min", "under 1 min", "1 min", "2 min", "1 h", "1 h 5 min", "49 h"]);
});

test("each project's row shows its current assignment, stage, agents, decisions, corrections, consumption and last activity", async () => {
  const env = await demoEnv();
  const overview = buildOverview(context(env));
  const rows = activityRows(overview);
  const row = rows.find((r) => r.id === "DEMO-1")!;
  assert.equal(row.name, overview.projects[0]!.name);
  assert.equal(row.statusLabel, "Waiting for you");
  const chosen = overview.projects[0]!.assignments.find((a) => a.id === row.assignment?.id)!;
  assert.ok(chosen.pendingDecision, "the one that needs a decision");
  assert.equal(row.stage.toUpperCase().replaceAll(" ", "_"), chosen.state);
  assert.deepEqual([row.roles, row.agents, row.decisions.length], [[], 0, row.pending]);
  assert.equal(row.corrections, `${chosen.correctionCycle} of ${chosen.maxCorrectionCycles}`);
  assert.match(row.runs, /^\d+ of \d+$/);
  assert.match(row.budget, /^\d+ of \d+ units \(simulated\)$/);
  assert.ok(row.lastActivityAt > "2026");
  assert.ok(row.actions.halt.shown);
  env.close();
});

const fake = (id: string, over: Record<string, unknown>) => ({
  id, name: id, archived: false, status: "idle", paused: null, halt: null, running: 0, pending: 0, assignments: [], runs: 0, units: 0,
  settings: { agentSlots: 2, maxRuns: 10, budgetUnits: 5 }, note: null, ...over,
});

test("summary figures count projects, agents and decisions", () => {
  const overview = {
    projects: [fake("a", { status: "running", running: 2 }), fake("b", { status: "waiting", pending: 1 }), fake("c", { status: "paused" }), fake("d", { status: "completed" }), fake("e", { status: "completed", archived: true })],
    pending: [{ projectId: "b", assignmentId: "A-1", requestedDecision: "approve_requirements" }],
    usage: { running: 2 }, limits: { maxAgentSlots: 4 }, halted: null,
  } as never;
  assert.deepEqual(activitySummary(overview), { projects: 4, running: 1, agents: 2, slots: 4, decisions: 1, paused: 1, completed: 1 });
});

test("rows can be searched, filtered by status and sorted", () => {
  const overview = {
    projects: [
      fake("Beta", { status: "idle", runs: 9 }), fake("alpha", { status: "running", running: 1, runs: 1 }),
      fake("Gamma", { status: "waiting", pending: 2, runs: 3 }), fake("Old", { archived: true }),
    ],
    pending: [], usage: { running: 1 }, limits: { maxAgentSlots: 4 }, halted: null,
  } as never;
  const rows = activityRows(overview);
  const names = (over: Partial<{ query: string; status: string; sort: string }>) => selectRows(rows, { query: "", status: "all", sort: "attention", ...over }).map((r) => r.name);
  assert.deepEqual(names({}), ["Gamma", "alpha", "Beta"], "what needs the owner first, then what is running");
  assert.deepEqual(names({ sort: "name" }), ["alpha", "Beta", "Gamma"]);
  assert.deepEqual(names({ sort: "runs" }), ["Beta", "Gamma", "alpha"]);
  assert.deepEqual(names({ query: "ET" }), ["Beta"]);
  assert.deepEqual(names({ status: "running" }), ["alpha"]);
  assert.deepEqual(names({ status: "archived" }), ["Old"]);
});
