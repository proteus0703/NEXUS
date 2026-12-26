// Run records, limits and the bounded scheduler (NEXUS-04A), against the real engine with simulated agents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { removeConnection, saveLimits, saveProjectSettings, recordChargeable, saveTeam, listPresets } from "../../src/workspace/config.ts";
import { runConfigs, runHooks, usage } from "../../src/workspace/limits.ts";
import { Scheduler } from "../../src/workspace/scheduler.ts";
import { SyntheticAuthenticator, SYNTHETIC_OWNER } from "../../testkit/synthetic.ts";
import { AGENTS, REQS } from "../../testkit/world.ts";
import { answer } from "../../testkit/rig.ts";

const IDS = ["P-1", "P-2", "P-3"];

function world(delayMs = 15) {
  const db = openDb(":memory:");
  let now = 0;
  let peak = 0;
  const override = async () => {
    peak = Math.max(peak, (db.prepare("SELECT count(*) c FROM agent_runs WHERE status='running'").get() as { c: number }).c);
    await new Promise((r) => setTimeout(r, delayMs));
    return undefined;
  };
  const engine = new Engine({ db, hooks: runHooks(db), authenticator: new SyntheticAuthenticator(), now: () => new Date(1_000_000 + now++).toISOString(),
    agents: [new SimulatedArchitect(AGENTS.architect, { override }), new SimulatedImplementer(AGENTS.implementer, { override }), new SimulatedReviewer(AGENTS.reviewer, { override })] });
  const ids: Record<string, string> = {};
  for (const p of IDS) {
    engine.registerProject({ id: p, name: p, workspaceRoot: `C:/synthetic/${p}` });
    engine.freezeRequirements(p, REQS);
    ids[p] = engine.createAssignment(p, { title: p, agents: AGENTS }).id;
    engine.start(p, ids[p]);
  }
  const scheduler = new Scheduler(engine);
  const state = (p: string) => engine.get(p, ids[p]!)!.state;
  return { db, engine, scheduler, ids, state, peak: () => peak };
}

test("several projects progress at the same time and each stops at its own decision", async () => {
  const w = world();
  const results = await Promise.all(IDS.map((p) => w.scheduler.drive(p, w.ids[p]!)));
  assert.deepEqual(results.map((r) => r.state), ["REQUIREMENTS_APPROVAL", "REQUIREMENTS_APPROVAL", "REQUIREMENTS_APPROVAL"]);
  assert.equal(w.peak(), 3);
});

test("the slot limit holds: waiting work starts when a slot frees, without a timer and without the owner", async () => {
  const w = world();
  saveLimits(w.db, { maxAgentSlots: 1 });
  const results = await Promise.all(IDS.map((p) => w.scheduler.drive(p, w.ids[p]!)));
  assert.equal(results.filter((r) => r.waiting !== undefined).length, 2);
  await w.scheduler.idle();
  assert.deepEqual(IDS.map((p) => w.state(p)), ["REQUIREMENTS_APPROVAL", "REQUIREMENTS_APPROVAL", "REQUIREMENTS_APPROVAL"]);
  assert.equal(w.peak(), 1);
});

test("the active-project and per-provider limits also hold", async () => {
  for (const limit of [{ maxActiveProjects: 2 }, { providerSlots: 2 }]) {
    const w = world();
    saveLimits(w.db, limit);
    await Promise.all(IDS.map((p) => w.scheduler.drive(p, w.ids[p]!)));
    await w.scheduler.idle();
    assert.equal(w.peak(), 2, JSON.stringify(limit));
  }
});

test("run and budget limits refuse the run with a reason and do not queue it", async () => {
  for (const [limit, why] of [[{ maxRunsTotal: 1 }, /workspace run limit/], [{ budgetUnits: 0 }, /workspace budget/]] as const) {
    const w = world(0);
    saveLimits(w.db, limit);
    const metered = { providerId: "openai", connectionId: "openai-company", modelId: "gpt-general", effort: "low" }; // usage-billed, so it costs units
    saveTeam(w.db, "P-2", { architect: metered, implementer: metered, reviewer: metered });
    if ("maxRunsTotal" in limit) await w.scheduler.drive("P-1", w.ids["P-1"]!);
    const r = await w.scheduler.drive("P-2", w.ids["P-2"]!);
    assert.match(r.waiting ?? "", why);
    assert.deepEqual(w.scheduler.queued(), []);
    assert.equal(w.engine.history("P-2", w.ids["P-2"]!)!.runs.length, 0);
  }
  const w = world(0);
  saveProjectSettings(w.db, "P-1", { maxRuns: 0 });
  assert.match((await w.scheduler.drive("P-1", w.ids["P-1"]!)).waiting ?? "", /project run limit/);
});

test("each run keeps the configuration it started with, whatever is changed afterwards", async () => {
  const w = world(30);
  const first = w.scheduler.drive("P-1", w.ids["P-1"]!);
  const openai = listPresets(w.db).find((p) => p.name === "OpenAI Team")!.team;
  saveTeam(w.db, "P-1", openai); // while the architect run is in flight
  recordChargeable(w.db, "P-1", ["reviewer"], { at: "2026-12-20T00:00:00.000Z", by: "owner", assurance: "synthetic" }); // its reviewer is charged by use (D9)
  await first;
  answer(w.engine, "P-1", w.ids["P-1"]!);
  await w.scheduler.drive("P-1", w.ids["P-1"]!);
  const runs = w.engine.history("P-1", w.ids["P-1"]!)!.runs;
  const records = runConfigs(w.db, runs.map((r) => r.id));
  assert.equal(records.get(runs[0]!.id)!.modelName, "ChatGPT Codex");
  assert.equal(records.get(runs[0]!.id)!.connectionName, "OpenAI - Personal account");
  assert.equal(records.get(runs[1]!.id)!.providerName, "OpenAI");
  assert.equal(records.size, runs.length);
  assert.equal(new Set(w.engine.history("P-1", w.ids["P-1"]!)!.sessions.map((s) => s.id)).size, 3, "same provider, still separate sessions");
});

test("a role whose connection is gone cannot start a run", async () => {
  const w = world(0);
  removeConnection(w.db, "openai-personal");
  const r = await w.scheduler.drive("P-1", w.ids["P-1"]!);
  assert.match(r.waiting ?? "", /configuration is unavailable/);
  assert.equal(w.state("P-1"), "ARCHITECTURE_ASSESSMENT");
});

test("queued work is dropped, not run, when its project is paused or everything is halted", async () => {
  const w = world();
  saveLimits(w.db, { maxAgentSlots: 1 });
  const all = IDS.map((p) => w.scheduler.drive(p, w.ids[p]!));
  w.engine.pauseProject(SYNTHETIC_OWNER, "P-2");
  w.engine.haltProject(SYNTHETIC_OWNER, "P-3", "stop");
  await Promise.all(all);
  await w.scheduler.idle();
  assert.deepEqual(IDS.map((p) => w.state(p)), ["REQUIREMENTS_APPROVAL", "PAUSED", "HALTED"]);
  assert.equal(w.engine.history("P-2", w.ids["P-2"]!)!.runs.length, 0);
  assert.deepEqual(w.scheduler.queued(), []);
  assert.equal(usage(w.db).running.length, 0);
});

test("work held for a slot is dropped once the owner pauses or halts it, and lifting that starts nothing", async () => {
  const lifts = {
    "pause then resume": (w: ReturnType<typeof world>, p: string) => { w.engine.pauseProject(SYNTHETIC_OWNER, p); w.engine.resumeProject(SYNTHETIC_OWNER, p); },
    "halt then clear": (w: ReturnType<typeof world>, p: string) => { w.engine.haltProject(SYNTHETIC_OWNER, p, "stop"); w.engine.clearProjectHalt(SYNTHETIC_OWNER, p); },
    "assignment pause then resume": (w: ReturnType<typeof world>, p: string) => { w.engine.pause(SYNTHETIC_OWNER, p, w.ids[p]!); w.engine.resume(SYNTHETIC_OWNER, p, w.ids[p]!); },
  };
  for (const [name, lift] of Object.entries(lifts)) {
    const w = world();
    saveLimits(w.db, { maxAgentSlots: 1 });
    const first = w.scheduler.drive("P-1", w.ids["P-1"]!);
    await w.scheduler.drive("P-2", w.ids["P-2"]!);
    assert.equal(w.scheduler.queued().length, 1, name);
    lift(w, "P-2");
    assert.deepEqual(w.scheduler.held(), [], `${name}: no longer reported as held`);
    await first;
    await w.scheduler.idle();
    assert.equal(w.state("P-2"), "ARCHITECTURE_ASSESSMENT", `${name}: nothing was launched`);
  }
});

test("a single step that had to wait is still a single step when it runs", async () => {
  const w = world();
  await w.scheduler.drive("P-2", w.ids["P-2"]!);
  answer(w.engine, "P-2", w.ids["P-2"]!);
  saveLimits(w.db, { maxAgentSlots: 1 });
  const first = w.scheduler.drive("P-1", w.ids["P-1"]!);
  const r = await w.scheduler.drive("P-2", w.ids["P-2"]!, true);
  assert.ok(r.waiting);
  await first;
  await w.scheduler.idle();
  assert.equal(w.state("P-2"), "VERIFICATION_BRIEFING");
});

test("changing what was in the way releases waiting work and drops reasons that no longer apply", async () => {
  const w = world();
  saveLimits(w.db, { maxAgentSlots: 1 });
  const first = w.scheduler.drive("P-1", w.ids["P-1"]!);
  await w.scheduler.drive("P-2", w.ids["P-2"]!);
  saveLimits(w.db, { maxAgentSlots: 2 });
  w.scheduler.reconsider();
  assert.ok(w.scheduler.inFlight.has(`P-2/${w.ids["P-2"]!}`), "it does not wait for another run to end");
  await first;
  await w.scheduler.idle();
  saveLimits(w.db, { maxRunsTotal: 0 });
  await w.scheduler.drive("P-3", w.ids["P-3"]!);
  assert.equal(w.scheduler.held().length, 1);
  saveLimits(w.db, { maxRunsTotal: 500 });
  w.scheduler.reconsider();
  assert.deepEqual(w.scheduler.held(), []);
  assert.equal(w.state("P-3"), "ARCHITECTURE_ASSESSMENT", "refused work is not started on its own");
});

test("once the scheduler is closed, as at shutdown, a slot that frees up starts nothing", async () => {
  const w = world();
  saveLimits(w.db, { maxAgentSlots: 1 });
  const all = IDS.map((p) => w.scheduler.drive(p, w.ids[p]!));
  w.scheduler.close();
  await Promise.all(all);
  await w.scheduler.idle();
  assert.deepEqual(IDS.map((p) => w.state(p)), ["REQUIREMENTS_APPROVAL", "ARCHITECTURE_ASSESSMENT", "ARCHITECTURE_ASSESSMENT"]);
  assert.equal(usage(w.db).running.length, 0);
  w.scheduler.kick("P-2", w.ids["P-2"]!);
  await w.scheduler.idle();
  assert.equal(w.engine.history("P-2", w.ids["P-2"]!)!.runs.length, 0);
});
