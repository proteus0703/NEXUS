// Configurable execution limits and continuation after them, from what stopped NEXUS-L02. SYNTHETIC agents and owner; no model is called.
import { simulatedChecks } from "../src/simulated.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentDelegation, delegationDisclosureDigest, grantDelegation } from "../src/delegation.ts";
import { ExecutionHost } from "../src/execution/host.ts";
import { digestTree } from "../src/execution/workspace.ts";
import { Scheduler } from "../src/workspace/scheduler.ts";
import { openDb } from "../src/db.ts";
import { Engine, type EngineHooks } from "../src/engine.ts";
import { applyTransition } from "../src/assignments.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import type { AgentRequest, AgentResponse } from "../src/agents.ts";
import { answer, rig, SYNTHETIC_OWNER, type Rig } from "../testkit/rig.ts";
import { AGENTS } from "../testkit/world.ts";
import { SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { tempDir } from "../testkit/tmp.ts";

/** The answer of a run its provider's program ended at a limit, having changed these files. */
const limited = (changed: string[], limit: "turns" | "time" = "turns"): AgentResponse =>
  ({ status: "blocked", turns: 40, limit, reason: "FAILED: error_max_turns: the turn limit was reached", ...(changed.length ? { changed } : {}) });
const isBuild = (q: AgentRequest): boolean => q.step === "IMPLEMENTATION" || q.step === "CORRECTION";

async function toWait(r: Rig): Promise<string> {
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  answer(r.engine, r.projectId, id);
  await r.engine.runToWait(r.projectId, id);
  return id;
}
const stateOf = (r: Rig, id: string) => r.engine.get(r.projectId, id)!.state;
const stepsOf = (r: Rig, id: string): string[] => r.engine.history(r.projectId, id)!.runs.map((x) => x.step);

test("L02: a finished report that names more turns than the project's limit is accepted, not thrown away", async () => {
  const real = new SimulatedImplementer("real");
  const r = rig({ config: { maxTurnsPerRun: 40 }, impl: { override: async (q) => ({ ...(await real.run(q)), turns: 77 }) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
  assert.equal(r.engine.history(r.projectId, id)!.runs.find((x) => x.step === "IMPLEMENTATION")!.turns, 77, "what the program said stays on record");
});

test("a run ended at its turn limit is continued, and told what the earlier run left", async () => {
  const seen: AgentRequest[] = [];
  const r = rig({ impl: { override: (q) => { if (!isBuild(q)) return undefined; seen.push(q); return seen.length === 1 ? limited(["src/a.js"]) : undefined; } } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.context.continuation, undefined);
  assert.deepEqual(seen[1]!.context.continuation?.files, ["src/a.js"]);
  assert.match(seen[1]!.context.continuation?.reason ?? "", /turn limit/);
  const runs = r.engine.history(r.projectId, id)!.runs.filter((x) => x.step === "IMPLEMENTATION");
  assert.deepEqual(runs.map((x) => x.status), ["blocked", "completed"], "the limited run stays on record");
});

test("progress is continued past the number of attempts, with the Architect looking at every third continuation", async () => {
  let n = 0;
  const r = rig({ impl: { override: (q) => (isBuild(q) && n++ < 4 ? limited([`src/${n}.js`]) : undefined) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
  assert.equal(stepsOf(r, id).filter((s) => s === "CONTINUATION_DECISION").length, 1);
});

test("no progress: continued once, then put to the Architect, then to the owner; never failed and never endless", async () => {
  const r = rig({ impl: { override: (q) => (isBuild(q) ? limited([]) : undefined) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "BLOCKED");
  assert.deepEqual(stepsOf(r, id).slice(1), ["IMPLEMENTATION", "IMPLEMENTATION", "CONTINUATION_DECISION", "IMPLEMENTATION"]);
  assert.match(r.engine.get(r.projectId, id)!.blockReason ?? "", /no progress/);
  assert.equal(r.engine.approvals.openRequest(r.projectId, id)!.requestedDecision, "retry_step");
});

test("the Architect may send an incomplete step to the owner", async () => {
  const real = new SimulatedArchitect("real");
  const r = rig({
    impl: { override: (q) => (isBuild(q) ? limited([]) : undefined) },
    arch: { override: (q) => (q.step !== "CONTINUATION_DECISION" ? undefined : real.run(q).then((a) => ({ ...a, output: { ...(a.output as object), next: "owner", reason: "the requirement needs a choice only you can make" } }))) },
  });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "BLOCKED");
  assert.match(r.engine.get(r.projectId, id)!.blockReason ?? "", /only you can make/);
  assert.equal(stepsOf(r, id).filter((s) => s === "IMPLEMENTATION").length, 2, "nothing more was run after the Architect's answer");
});

test("a reading role that reaches its limit twice is put to the owner, not repeated", async () => {
  const r = rig({ rev: { override: () => limited([]) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "BLOCKED");
  assert.equal(stepsOf(r, id).filter((s) => s === "INDEPENDENT_REVIEW").length, 2);
});

test("the run limit holds the work, keeps it, and lets it go on when the owner raises it", async () => {
  const r = rig({ config: { maxAgentRuns: 2 } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "VERIFICATION_BRIEFING");
  const held = await r.engine.step(r.projectId, id);
  assert.match(held.deferred?.reason ?? "", /agent run limit of 2/);
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxAgentRuns: null });
  await r.engine.runToWait(r.projectId, id);
  assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
});

test("a step out of attempts waits for the owner, and each approval gives one more", async () => {
  let n = 0;
  const r = rig({ impl: { override: (q) => (isBuild(q) && n++ < 3 ? { status: "completed", turns: 1, output: { not: "a report" } } : undefined) } });
  const id = await toWait(r);
  // The first fault goes back to its author once; the same fault again is the owner's to decide on.
  for (let i = 0; i < 2; i += 1) {
    assert.equal(stateOf(r, id), "BLOCKED", `failure ${i + 1}`);
    answer(r.engine, r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
  }
  assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
});

test("unlimited correction cycles stop when the same requirement is rejected three times running", async () => {
  const r = rig({ rev: { verdicts: ["fail"] } });
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxCorrectionCycles: null, maxAgentRuns: null });
  const id = await toWait(r);
  const a = r.engine.get(r.projectId, id)!;
  assert.equal(a.state, "BLOCKED");
  assert.match(a.blockReason ?? "", /no progress/);
  assert.equal(a.correctionCycle, 2);
  assert.equal(r.engine.approvals.openRequest(r.projectId, id)!.requestedDecision, "extend_correction_limit");
  answer(r.engine, r.projectId, id);
  assert.equal(stateOf(r, id), "CORRECTION");
});

test("the policy: owner only, checked, kept apart from the project's record, and it survives a restart", async () => {
  const { dir, cleanup } = tempDir("policy-");
  const path = join(dir, "nexus.db");
  const r = rig({ path, config: { maxTurnsPerRun: 12 } });
  const before = r.db.prepare("SELECT config_json c FROM projects").get();
  assert.throws(() => r.engine.setExecutionPolicy("nobody", r.projectId, { maxAgentRuns: 5 }));
  for (const bad of [{ maxAgentRuns: 0 }, { maxAgentRuns: 1.5 }, { maxTurnsPerRun: "many" }, { runTimeoutMs: 1 }, {}]) {
    assert.throws(() => r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, bad), JSON.stringify(bad));
  }
  assert.equal(r.engine.executionPolicy(r.projectId).maxTurnsPerRun, 12, "a stored project keeps what it was made with");
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxTurnsPerRun: null, maxStepAttempts: 5 });
  assert.deepEqual(r.db.prepare("SELECT config_json c FROM projects").get(), before);
  r.db.close();
  const again = rig({ db: openDb(path) });
  assert.deepEqual(again.engine.executionPolicy(again.projectId), { maxTurnsPerRun: null, maxAgentRuns: null, maxStepAttempts: 5, maxCorrectionCycles: 5 });
  again.engine.setExecutionPolicy(SYNTHETIC_OWNER, again.projectId, { maxTurnsPerRun: "default" });
  assert.equal(again.engine.executionPolicy(again.projectId).maxTurnsPerRun, 12);
  again.db.close();
  cleanup();
});

test("the run is asked for the turns the policy says, and for no bound when there is none", async () => {
  const asked: Array<number | undefined> = [];
  const r = rig({ impl: { override: (q) => { asked.push(q.maxTurns); return undefined; } } });
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxTurnsPerRun: 150 });
  await toWait(r);
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxTurnsPerRun: null });
  await toWait(r);
  assert.deepEqual(asked, [150, undefined]);
});

/** An assignment left as L02 was: its report on a failed run, no candidate, the assignment ended by the turn bound. */
async function endedByTheTurnBound(hooks: EngineHooks, watch: (q: AgentRequest) => void = () => {}) {
  const db = openDb(":memory:");
  const real = new SimulatedImplementer("real");
  let first = true;
  const builds = new SimulatedImplementer(AGENTS.implementer, { override: async (q) => {
    if (!first) { watch(q); return undefined; }
    first = false;
    return { ...(await real.run(q)), status: "blocked", reason: "held for the fixture" };
  } });
  const look = { override: (q: AgentRequest) => { watch(q); return undefined; } };
  const engine = new Engine({ db, agents: [new SimulatedArchitect(AGENTS.architect, look), builds, new SimulatedReviewer(AGENTS.reviewer, look)], authenticator: new SyntheticAuthenticator(), hooks });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  engine.freezeRequirements("P-1", [{ id: "R-1", text: "a document" }]);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id);
  await engine.step("P-1", id);
  answer(engine, "P-1", id);
  // Rewritten as the earlier code left it.
  db.prepare("UPDATE agent_runs SET status='failed', turns=77, error='turn bound exceeded (77 > 40)' WHERE step='IMPLEMENTATION'").run();
  applyTransition(db, () => new Date().toISOString(), { projectId: "P-1", assignmentId: id, event: "BOUND_EXCEEDED", actor: { kind: "engine", id: "engine" }, reason: "turn bound exceeded" });
  return { db, engine, id, builds };
}

test("L02 recovery: the owner reopens it and the finished report is used; no model is asked again and the old record stays", async () => {
  const x = await endedByTheTurnBound({ leftAsItWas: () => true });
  const row = () => x.db.prepare("SELECT * FROM agent_runs WHERE step='IMPLEMENTATION'").get() as Record<string, unknown>;
  const before = { ...row() };
  assert.equal(x.engine.recoverable("P-1", x.id), true);
  assert.throws(() => x.engine.recoverFromLimit("nobody", "P-1", x.id));
  x.engine.recoverFromLimit(SYNTHETIC_OWNER, "P-1", x.id);
  assert.equal(x.engine.get("P-1", x.id)!.state, "BLOCKED");
  const [work] = x.engine.completedWork("P-1", x.id);
  assert.ok(work?.usable);
  assert.equal((await x.engine.step("P-1", x.id)).ran, false, "nothing runs while the finished work waits");
  const calls = x.builds.calls;
  x.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", x.id, work!.runId);
  assert.equal(x.engine.get("P-1", x.id)!.state, "VERIFICATION_BRIEFING");
  assert.equal(x.builds.calls, calls);
  assert.deepEqual({ ...row() }, before);
  assert.ok(x.engine.history("P-1", x.id)!.transitions.some((t) => t.event === "BOUND_EXCEEDED"), "how it ended stays on record");
});

test("L02 recovery: where the folder has changed since, the step runs again and is told of the partial work", async () => {
  const x = await endedByTheTurnBound({ leftAsItWas: () => false });
  x.engine.recoverFromLimit(SYNTHETIC_OWNER, "P-1", x.id);
  assert.deepEqual(x.engine.completedWork("P-1", x.id), []);
  assert.equal((await x.engine.step("P-1", x.id)).ran, false, "nothing is redone unasked");
  answer(x.engine, "P-1", x.id);
  await x.engine.step("P-1", x.id);
  assert.equal(x.engine.get("P-1", x.id)!.state, "VERIFICATION_BRIEFING");
});

test("only what a limit ended can be reopened", async () => {
  const r = rig({ impl: { override: (q) => (isBuild(q) ? { status: "failed", turns: 1, reason: "the agent gave up" } : undefined) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "FAILED");
  assert.equal(r.engine.recoverable(r.projectId, id), false);
  assert.throws(() => r.engine.recoverFromLimit(SYNTHETIC_OWNER, r.projectId, id));
});

// ---- provider-native defaults and the XL findings -----------------------------------------------------------------------------------

const atDecision = (q: AgentRequest): boolean => q.step === "CONTINUATION_DECISION";

test("a new project sets no engineering limit: the provider is given no turn number and no artificial large one", async () => {
  const seen: AgentRequest[] = [];
  const r = rig({ impl: { override: (q) => { seen.push(q); return undefined; } } });
  assert.deepEqual(r.engine.executionPolicy(r.projectId), { maxTurnsPerRun: null, maxAgentRuns: null, maxStepAttempts: null, maxCorrectionCycles: 5 });
  const id = await toWait(r);
  assert.equal(seen[0]!.maxTurns, undefined);
  assert.equal(r.engine.get(r.projectId, id)!.maxCorrectionCycles, 5);
});

test("values an earlier version wrote by itself are read as provider defaults; any other value stays", () => {
  const r = rig();
  const stored = (config: Record<string, number>) => {
    r.db.prepare("UPDATE projects SET config_json=?").run(JSON.stringify(config));
    return r.engine.executionPolicy(r.projectId);
  };
  const legacy = { maxCorrectionCycles: 2, maxAgentRuns: 20, maxTurnsPerRun: 40, maxStepAttempts: 2, runTimeoutMs: 600_000 };
  assert.deepEqual(Object.values(stored(legacy)), [null, null, null, 5], "the old 2 counts as unset, so the present default applies");
  assert.equal(stored({ ...legacy, maxTurnsPerRun: 20 }).maxTurnsPerRun, null, "the earlier default");
  assert.equal(stored({ ...legacy, maxTurnsPerRun: 12, maxAgentRuns: 7 }).maxTurnsPerRun, 12);
  assert.equal(stored({ ...legacy, maxAgentRuns: 7 }).maxAgentRuns, 7);
});

for (const [name, stop] of [["turn", limited([])], ["time", limited([], "time")]] as const) {
  test(`XL-3: the Architect's look stopped at its own ${name} limit asks the owner and keeps the unfinished step`, async () => {
    const seen: AgentRequest[] = [];
    let builds = 0;
    const r = rig({
      impl: { override: (q) => { if (!isBuild(q)) return undefined; seen.push(q); return builds++ < 2 ? limited([]) : undefined; } },
      arch: { override: (q) => (atDecision(q) ? stop : undefined) },
    });
    const id = await toWait(r);
    const a = r.engine.get(r.projectId, id)!;
    assert.equal(a.state, "BLOCKED");
    assert.equal(a.retryState, "IMPLEMENTATION", "the retry is of the unfinished step, not of the look at it");
    answer(r.engine, r.projectId, id);
    await r.engine.runToWait(r.projectId, id);
    assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
    assert.ok(seen.at(-1)!.context.continuation, "the Implementer is still told where the step stands");
  });
}

test("XL-4: a folder that goes back and forth is not progress", async () => {
  let n = 0;
  const r = rig({ impl: { override: (q) => (isBuild(q) ? { ...limited(["src/a.js"]), workspaceState: n++ % 2 ? "B" : "A" } : undefined) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "BLOCKED");
  assert.match(r.engine.get(r.projectId, id)!.blockReason ?? "", /no progress/);
  assert.ok(n <= 6, `${n} runs`);
});

test("XL-4: without a folder state, the same files again and again are not progress either", async () => {
  const r = rig({ impl: { override: (q) => (isBuild(q) ? limited(["src/a.js"]) : undefined) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "BLOCKED");
});

test("XL-4: an Architect who keeps saying continue on a step that never finishes brings the owner in", async () => {
  let n = 0;
  const r = rig({ impl: { override: (q) => (isBuild(q) ? { ...limited([`src/${n}.js`]), workspaceState: `S${n++}` } : undefined) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "BLOCKED");
  assert.match(r.engine.get(r.projectId, id)!.blockReason ?? "", /unfinished after/);
  assert.equal(stepsOf(r, id).filter((s) => s === "CONTINUATION_DECISION").length, 3);
});

test("XL-4: rejections that alternate between two requirements stop as the same ones do", async () => {
  let n = 0;
  const real = new SimulatedReviewer("real", { verdicts: ["fail"] });
  const r = rig({ rev: { override: async (q) => {
    const a = await real.run(q);
    const out = a.output as { findings: Array<{ requirementIds: string[] }> };
    const { requirements } = (q as { input: { requirements: Array<{ id: string }> } }).input;
    out.findings[0]!.requirementIds = [requirements[n++ % 2]!.id];
    Object.assign(out, { checks: simulatedChecks(requirements, out.findings as Parameters<typeof simulatedChecks>[1]) });
    return a;
  } } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "BLOCKED");
  assert.match(r.engine.get(r.projectId, id)!.blockReason ?? "", /no progress/);
  assert.ok(n <= 6, `${n} reviews`);
});

test("a run stopped by a stream safeguard is continued like one at its turn limit", async () => {
  let n = 0;
  const r = rig({ impl: { override: (q) => (isBuild(q) && n++ === 0 ? { ...limited(["src/a.js"]), limit: "size" as const } : undefined) } });
  const id = await toWait(r);
  assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
});

test("money and usage limits are never continued", async () => {
  for (const limit of ["budget", "usage"] as const) {
    const r = rig({ impl: { override: (q) => (isBuild(q) ? { ...limited(["src/a.js"]), limit } : undefined) } });
    const id = await toWait(r);
    assert.equal(stateOf(r, id), "BLOCKED", limit);
    assert.equal(stepsOf(r, id).filter((s) => s === "IMPLEMENTATION").length, 1, limit);
  }
});

test("the scheduler's batch is not a limit: it carries on past it", async () => {
  let n = 0;
  const r = rig({ impl: { override: (q) => (isBuild(q) && n < 40 ? { ...limited([`src/${n}.js`]), workspaceState: `S${n++}` } : undefined) } });
  // Every third continuation the Architect looks; the owner is asked after three looks, so these are approved.
  const scheduler = new Scheduler(r.engine);
  const id = r.create().id;
  r.engine.start(r.projectId, id);
  for (let i = 0; i < 12 && stateOf(r, id) !== "AWAITING_OWNER_APPROVAL"; i += 1) {
    if (r.engine.approvals.openRequest(r.projectId, id)) answer(r.engine, r.projectId, id);
    scheduler.kick(r.projectId, id);
    await scheduler.idle();
    assert.ok(r.engine.approvals.openRequest(r.projectId, id) || stateOf(r, id) === "AWAITING_OWNER_APPROVAL", `left unattended in ${stateOf(r, id)} after ${n} runs`);
  }
  assert.equal(stateOf(r, id), "AWAITING_OWNER_APPROVAL");
});

test("XL-2/XL-6: reopening runs nothing, and adoption is recorded and told to the Reviewer and Architect", async () => {
  const told: Array<string | undefined> = [];
  const x = await endedByTheTurnBound({ leftAsItWas: () => true }, (q) => { if (q.step === "INDEPENDENT_REVIEW" || q.step === "ARCHITECT_ASSESSMENT") told.push(q.context.provenance); });
  x.engine.recoverFromLimit(SYNTHETIC_OWNER, "P-1", x.id);
  assert.equal(x.engine.get("P-1", x.id)!.state, "BLOCKED", "nothing starts until the owner chooses");
  const request = x.engine.approvals.openRequest("P-1", x.id)!;
  assert.match(request.payload.summary, /finished/);
  const [work] = x.engine.completedWork("P-1", x.id);
  x.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", x.id, work!.runId);
  assert.equal(x.engine.approvals.openRequest("P-1", x.id), null, "the question is closed");
  const adopted = x.engine.history("P-1", x.id)!.transitions.find((t) => t.event === "FINISHED_WORK_ADOPTED")!;
  assert.match(adopted.reason ?? "", new RegExp(work!.runId));
  assert.match(adopted.reason ?? "", /turn bound exceeded/);
  await x.engine.runToWait("P-1", x.id);
  assert.equal(x.engine.get("P-1", x.id)!.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(told.length, 2);
  for (const said of told) assert.match(said ?? "", /adopted.*turn bound exceeded/);
});

test("XL-2: where the work cannot be adopted the owner is told why, and continuing hands over the earlier report", async () => {
  const seen: AgentRequest[] = [];
  const x = await endedByTheTurnBound({ leftAsItWas: () => false }, (q) => { if (isBuild(q)) seen.push(q); });
  x.engine.recoverFromLimit(SYNTHETIC_OWNER, "P-1", x.id);
  assert.match(x.engine.approvals.openRequest("P-1", x.id)!.payload.summary, /cannot be used as it is.*continue/i);
  assert.equal((await x.engine.step("P-1", x.id)).ran, false);
  answer(x.engine, "P-1", x.id);
  await x.engine.step("P-1", x.id);
  const told = seen.at(-1)!.context.continuation!;
  assert.ok(told.files.length > 0);
  assert.match(told.report ?? "", /Simulated implementation/);
});

test("XL-7: reopening does not bring back what was delegated before", async () => {
  const x = await endedByTheTurnBound({ leftAsItWas: () => true });
  grantDelegation(x.db, { projectId: "P-1", assignmentId: x.id, configuration: "c", classes: [], disclosure: delegationDisclosureDigest(), by: "owner", at: new Date().toISOString() });
  assert.ok(currentDelegation(x.db, "P-1", x.id), "it held before reopening");
  x.engine.recoverFromLimit(SYNTHETIC_OWNER, "P-1", x.id);
  assert.equal(currentDelegation(x.db, "P-1", x.id), null);
});

test("XL-1: the real fingerprints agree for a selected Git folder, so its finished work is offered", async () => {
  const t = tempDir("xl1-");
  const work = join(t.dir, "app");
  mkdirSync(join(work, ".git"), { recursive: true });
  writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(work, "a.md"), "the deliverable\n");
  const root = join(t.dir, "exec");
  const first = new ExecutionHost({ root });
  await first.registerSelectedWorkspace("P-1", work);
  const recorded = await first.workspaceDigest("P-1");
  await first.close();
  const after = new ExecutionHost({ root });
  try {
    const x = await endedByTheTurnBound({ leftAsItWas: () => digestTree(after.workspaceOf("P-1")!) === recorded });
    writeFileSync(join(work, ".git", "index"), "committed since");
    x.engine.recoverFromLimit(SYNTHETIC_OWNER, "P-1", x.id);
    assert.equal(x.engine.completedWork("P-1", x.id, true).length, 1);
    writeFileSync(join(work, "a.md"), "changed since\n");
    assert.equal(x.engine.completedWork("P-1", x.id, true).length, 0);
  } finally { await after.close(); t.cleanup(); }
});

// LQ-2: ending an unfinished assignment never happens under a run.
test("an assignment is not ended while a run of it is under way, even once it is paused", async () => {
  // What the agent finds is asserted afterwards: an assertion that threw inside it would be taken for the run's own failure.
  let found: { code: string | undefined; refused: string } | undefined;
  const r = rig({ impl: { override: () => {
    if (!found) {
      const id = r.engine.listAssignments(r.projectId)[0]!.id;
      r.engine.pause(SYNTHETIC_OWNER, r.projectId, id);
      let refused = "";
      try { r.engine.abandon(SYNTHETIC_OWNER, r.projectId, id); } catch (e) { refused = (e as Error).message; }
      found = { code: r.engine.abandonRefusal(r.projectId, id)?.code, refused };
    }
    return undefined;
  } } });
  const id = await toWait(r);
  assert.equal(found?.code, "RUN_IN_FLIGHT");
  assert.match(found!.refused, /under way/);
  assert.equal(stateOf(r, id), "PAUSED");
});
