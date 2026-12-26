// NEXUS-08: what the owner is shown about finished work that was kept, about what stopped a run, about time limits, about
// chargeable models and about what a selected agent is held to. SYNTHETIC agents and owner; a fake DOM, so how it looks
// can only be checked in a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { byTag, installFakeDom, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import type { AgentAdapter } from "../../src/agents.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { buildAssignmentModel, buildOverview } from "../../src/ui/readmodel.ts";
import { disabledModel } from "../../src/execution/service.ts";
import { buildConfig } from "../../src/ui/projects.ts";
import { saveTeam } from "../../src/workspace/config.ts";
import { controlData, renderControl } from "../../ui/public/normal.js";
import { renderExpert } from "../../ui/public/expert.js";
import { limitsSheet, projectSheet } from "../../ui/public/sheets.js";
import { popRow } from "../../ui/public/execution-view.js";
import { choiceEditor } from "../../ui/public/config-editor.js";
import { answer } from "../../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../../testkit/world.ts";

installFakeDom();

const sonnet = { providerId: "anthropic", connectionId: "anthropic-personal", modelId: "claude-sonnet", effort: "medium" };
const fable = { providerId: "anthropic", connectionId: "anthropic-personal", modelId: "claude-fable", effort: "high" };

/** An implementer that has done its work and keeps the answer until released. */
function held(unconfirmed = false) {
  const real = new SimulatedImplementer(AGENTS.implementer);
  let release = () => {};
  let begun = () => {};
  const started = new Promise<void>((r) => { begun = r; });
  const agent: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req) => {
      const response = await real.run(req);
      req.context.record?.completed(response);
      if (unconfirmed) req.context.record?.stillRunning("the provider program did not confirm that it ended");
      const gate = new Promise<void>((r) => { release = r; });
      begun();
      await gate;
      return response;
    },
  };
  return { agent, started, release: () => release() };
}

async function world(implementer: AgentAdapter = new SimulatedImplementer(AGENTS.implementer)) {
  const db = openDb(":memory:");
  const engine = new Engine({ db, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})] });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id);
  const context = { engine, db, inFlight: new Set<string>(), confirmable: () => true };
  const model = () => buildAssignmentModel(context, "P-1", id)!;
  return { db, engine, id, model, overview: () => buildOverview(context) };
}

const ui = () => {
  const calls: string[] = [];
  return { calls, openDetails: new Set<string>(), exclusive: false, decide: () => {}, open: () => {}, finished: (a: string, run: string) => { calls.push(`${a} ${run}`); } };
};
const button = (nodes: unknown, label: string): FakeElement => {
  const b = byTag(nodes, "button").find((x) => x.textContent === label);
  assert.ok(b, `button ${label}; have ${byTag(nodes, "button").map((x) => x.textContent).join(" | ")}`);
  return b;
};
const normal = (w: Awaited<ReturnType<typeof world>>, u = ui()) => renderControl(controlData(w.model(), w.overview()), u).decision;

/** A run whose finished work was kept when NEXUS stopped, seen by the next start. */
async function cutOff() {
  const h = held();
  const w = await world(h.agent);
  const running = w.engine.step("P-1", w.id);
  await h.started;
  w.engine.shutDown();
  h.release();
  await running;
  const engine = new Engine({ db: w.db, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), h.agent, new SimulatedReviewer(AGENTS.reviewer, {})] });
  engine.recover();
  const context = { engine, db: w.db, inFlight: new Set<string>(), confirmable: () => true };
  return { db: w.db, engine, id: w.id, model: () => buildAssignmentModel(context, "P-1", w.id)!, overview: () => buildOverview(context) };
}

test("kept work is offered in both modes, with what each choice means, and no step is offered beside it", async () => {
  const w = await cutOff();
  let c = w.model().panels.control;
  assert.equal(c.finishedWork.length, 1);
  assert.equal(c.finishedWork[0]!.cannot, "Resume the assignment first.");
  assert.equal(button(normal(w), "Use the finished work").disabled, true);
  answer(w.engine, "P-1", w.id);
  c = w.model().panels.control;
  assert.equal(c.finishedWork[0]!.cannot, null);
  assert.deepEqual([c.controls.step, c.controls.run], [false, false]);
  const u = ui();
  const nodes = normal(w, u);
  assert.match(textOf(nodes), /Finished work is waiting/);
  assert.match(textOf(nodes), /had finished when it was cut off.*counted once.*Nothing is repeated until you choose/);
  button(nodes, "Use the finished work").click();
  button(nodes, "Allow running it again (may be charged again)").click();
  const run = c.finishedWork[0]!.runId;
  assert.deepEqual(u.calls, [`take ${run}`, `run-again ${run}`]);
  assert.match(textOf(renderExpert("control", w.model(), ui())), /Finished work is waiting/);
  w.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", w.id, run);
  assert.doesNotMatch(textOf(normal(w)), /Finished work is waiting/);
});

test("a halt says what stopped, whether the run has ended, and how to go on", async () => {
  const h = held();
  const w = await world(h.agent);
  const running = w.engine.step("P-1", w.id);
  await h.started;
  w.engine.halt(SYNTHETIC_OWNER, "something looks wrong");
  let words = textOf(normal(w));
  assert.match(words, /Why it is stopped/);
  assert.match(words, /All work is halted: something looks wrong/);
  assert.match(words, /Clear the halt.*Nothing restarts by itself/);
  assert.match(words, /asked run \S+ to stop because you halted all work\. It has not reported that it ended/);
  h.release();
  await running;
  words = textOf(normal(w));
  // What is shown after a stop says what NEXUS looked for and found, not that nothing runs: a detached program is not found.
  assert.match(words, /The run has ended\. .*NEXUS found no remaining processes of it\. A program that detached itself may have been missed\./);
  assert.doesNotMatch(words, /Nothing of it is still running/);
  assert.deepEqual(w.model().panels.control.finishedWork.map((x) => x.cannot), ["Clear the halt first."]);
});

// NEXUS-14 (Astra A1): a run whose program could not be shown to have ended is never described as having nothing still running.
const WARNING = /NEXUS could not confirm that its program, and everything it started, has ended.*Treat its program as possibly still running until you have checked/;

test("a halted run whose program could not be confirmed to have ended is NOT said to have nothing still running", async () => {
  const h = held(true);
  const w = await world(h.agent);
  const running = w.engine.step("P-1", w.id);
  await h.started;
  w.engine.halt(SYNTHETIC_OWNER, "something looks wrong");
  h.release();
  await running;
  const words = textOf(normal(w));
  assert.match(words, WARNING);
  assert.match(words, /asked run \S+ to stop because you halted all work\. NEXUS could not confirm/);
  assert.doesNotMatch(words, /found no remaining processes/, "unconfirmed takes precedence over the stop's returnedAt");
  assert.ok(w.engine.history("P-1", w.id)!.runs.at(-1)!.stop?.returnedAt, "the stop did return: that alone is not the answer");
});

test("a COMPLETED run whose program could not be confirmed to have ended shows the same warning, and one that is confirmed shows none", async () => {
  const w = await world(new (class extends SimulatedImplementer {
    override async run(req: Parameters<SimulatedImplementer["run"]>[0]) { req.context.record?.stillRunning("x"); return super.run(req); }
  })(AGENTS.implementer));
  await w.engine.step("P-1", w.id);
  const last = w.engine.history("P-1", w.id)!.runs.at(-1)!;
  assert.equal(last.status, "completed");
  assert.match(textOf(normal(w)), WARNING);
  assert.match(textOf(normal(w)), /Run \S+ completed\./);
  const clean = await world();
  await clean.engine.step("P-1", clean.id);
  assert.doesNotMatch(textOf(normal(clean)), /could not confirm that its program/);
});

test("a run stopped by its time limit says so, with the limit and what to change", async () => {
  const w = await world({ agentId: AGENTS.implementer, role: "implementer", kind: "simulated", run: () => new Promise(() => {}) });
  w.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { implementer: 1000 });
  await w.engine.step("P-1", w.id);
  const words = textOf(normal(w));
  assert.match(words, /the implementer's time limit of 1 s, set for this role in this project/);
  assert.match(words, /raise the limit under the project's time limits/);
  assert.match(words, /may have been charged; retrying may be charged again/);
  assert.match(words, /Retry the blocked step/);
});

test("rejecting says beside the button that it is final, and what stops work without ending it", async () => {
  const h = held();
  const db = await world(h.agent);
  db.engine.createAssignment("P-1", { title: "second", agents: AGENTS });
  const second = db.engine.listAssignments("P-1").at(-1)!;
  db.engine.start("P-1", second.id);
  await db.engine.runToWait("P-1", second.id);
  const context = { engine: db.engine, db: db.db, inFlight: new Set<string>(), confirmable: () => true };
  const m = buildAssignmentModel(context, "P-1", second.id)!;
  const words = /Rejecting is final\. To stop without ending the assignment, use Pause or Halt\./;
  assert.match(textOf(renderControl(controlData(m, buildOverview(context)), ui()).decision), words);
  assert.match(textOf(renderExpert("control", m, ui())), words);
});

function sheet(w: Awaited<ReturnType<typeof world>>, draft: Record<string, unknown>) {
  const posts: Array<[string, unknown]> = [];
  const value = {
    execution: null, draft, refusal: "", config: buildConfig(w.db), overview: w.overview(), projectId: "P-1", resources: undefined,
    post: async (path: string, body: unknown) => { posts.push([path, body]); return {}; },
    show: () => {}, redraw: () => {}, close: () => {}, selectProject: () => {},
  };
  return { value: value as never, posts };
}
const box = (nodes: unknown, label: string): FakeElement & { value: string } => {
  const found = byTag(nodes, "input").find((i) => i.getAttribute("aria-label") === label);
  assert.ok(found, `box ${label}; have ${byTag(nodes, "input").map((i) => i.getAttribute("aria-label")).join(" | ")}`);
  return found as FakeElement & { value: string };
};
const type = (input: FakeElement & { value: string }, value: string) => { input.value = value; input.dispatch("input"); };

test("project settings show each role's step limit and send only what was changed", async () => {
  const w = await world();
  w.engine.setTimeLimits(SYNTHETIC_OWNER, "P-1", { reviewer: 120_000 });
  const { value, posts } = sheet(w, { projectId: "P-1", name: "P-1" });
  const { body } = projectSheet(value);
  assert.match(textOf(body), /Time limit for one step/);
  assert.match(textOf(body), /Reviewer\s*2 min, set for this role/);
  assert.match(textOf(body), /Implementer\s*4 h, no time set, so the installation's longest/);
  assert.match(textOf(body), /No limit can pass 4 h/);
  button(body, "Save time limits").click();
  assert.deepEqual(posts, [], "nothing was changed");
  type(box(body, "Implementer only, in minutes"), "30");
  type(box(body, "Reviewer only, in minutes"), "");
  button(body, "Save time limits").click();
  assert.deepEqual(posts, [["/api/time-limits", { projectId: "P-1", implementer: 1_800_000, reviewer: null }]]);
});

test("the limits dialog shows and changes the longest step", async () => {
  const w = await world();
  const { value, posts } = sheet(w, { ...w.overview().limits });
  const { body } = limitsSheet(value);
  assert.equal(box(body, "Longest time limit for one step, in minutes").value, "240");
  type(box(body, "Longest time limit for one step, in minutes"), "60");
  button(body, "Save longest step").click();
  assert.deepEqual(posts, [["/api/time-limits", { maxMs: 3_600_000 }]]);
});

test("a chargeable model is marked before it is chosen and after", async () => {
  const w = await world();
  const config = buildConfig(w.db);
  const warned = textOf(choiceEditor(config, fable, "Reviewer", () => {}));
  assert.match(warned, /Claude Fable is chargeable \(paid credits\)\. Choosing it is recorded as your decision; live execution stays refused\./);
  assert.doesNotMatch(textOf(choiceEditor(config, sonnet, "Reviewer", () => {})), /chargeable/);
  assert.equal(w.overview().projects[0]!.team.reviewer.cost, null);
  saveTeam(w.db, "P-1", { architect: sonnet, implementer: sonnet, reviewer: fable });
  assert.match(w.overview().projects[0]!.team.reviewer.cost ?? "", /Chargeable \(paid usage credits\)\. No decision of yours is recorded for it\. Live execution stays refused\./);
});

test("a selected agent says which stage it is at and what holds for it", async () => {
  const w = await world();
  const team = w.overview().projects[0]!.team;
  const view = (model: ReturnType<typeof disabledModel>) => ({ model, openDetails: new Set<string>(), post: async () => ({}), picture: () => null as never, openEvidence: () => {}, openAccess: () => {}, openSettings: () => {} });
  const simulated = textOf(popRow(view(disabledModel("P-1")), "reviewer", team.reviewer));
  assert.match(simulated, /Simulation\. What applies to this choice now:/);
  assert.match(simulated, /No model is called: the reply is built from the request\./);
  assert.match(simulated, /Activation: none\. No real model can be called in this version\./);
  const standIn = textOf(popRow(view(disabledModel("P-1")), "reviewer", { ...team.reviewer, note: "SYNTHETIC: this role uses a provider connection, not the team's choice." }));
  assert.match(standIn, /stands in for a provider and runs on this computer/);
  // As src/runner/boundary.ts holds it: in a job on Windows where that can be set up, and never its reading or its network.
  assert.match(standIn, /On Windows it also runs inside a job that holds it to the memory, processor and process limits of its assignment/);
  assert.match(standIn, /Where that job cannot be set up, and on other systems, it runs without these/);
  assert.match(standIn, /The operating system does not restrict its reading of files or its network/);
  assert.doesNotMatch(standIn, /not held to the memory, processor and process limits/);
  assert.doesNotMatch(standIn, /No file, program or browser/);
});

