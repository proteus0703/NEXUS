// Project-level and global pause, resume and halt (NEXUS-04A), and the admission hook. All agents are simulated.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { Engine, type RunInfo } from "../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { answer, drive, SYNTHETIC_OWNER } from "../testkit/rig.ts";
import { SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, REQS, fixedClock } from "../testkit/world.ts";
import { codeOf } from "../testkit/helpers.ts";

/** Two projects, P-1 and P-2, on one engine. */
function world(hooks?: ConstructorParameters<typeof Engine>[0]["hooks"], opts: { delayMs?: number } = {}) {
  const db = openDb(":memory:");
  const engine = new Engine({ db, hooks, authenticator: new SyntheticAuthenticator(), now: fixedClock(),
    agents: [new SimulatedArchitect(AGENTS.architect, opts), new SimulatedImplementer(AGENTS.implementer, opts), new SimulatedReviewer(AGENTS.reviewer, opts)] });
  for (const id of ["P-1", "P-2"]) {
    engine.registerProject({ id, name: id, workspaceRoot: `C:/synthetic/${id}` });
    engine.freezeRequirements(id, REQS);
  }
  const create = (projectId: string) => engine.createAssignment(projectId, { title: `work in ${projectId}`, agents: AGENTS }).id;
  const state = (projectId: string, id: string) => engine.get(projectId, id)!.state;
  const rigLike = (projectId: string) => ({ engine, projectId } as unknown as Parameters<typeof drive>[0]);
  return { db, engine, create, state, rigLike };
}
const code = (fn: () => unknown): string => { try { fn(); } catch (e) { return codeOf(e) ?? ""; } return "no error"; };

test("halting a project stops that project only and refuses further work in it", async () => {
  const w = world();
  const a = w.create("P-1"), b = w.create("P-2");
  w.engine.start("P-1", a); w.engine.start("P-2", b);
  w.engine.haltProject(SYNTHETIC_OWNER, "P-1", "stop this one");
  assert.equal(w.state("P-1", a), "HALTED");
  assert.equal(w.state("P-2", b), "ARCHITECTURE_ASSESSMENT", "the other project is untouched");
  assert.equal(w.engine.projectHaltInfo("P-1")?.reason, "stop this one");
  assert.equal(w.engine.projectHaltInfo("P-2"), null);
  await assert.rejects(w.engine.step("P-1", a), (e: unknown) => codeOf(e) === "PROJECT_HALTED");
  assert.equal(code(() => w.create("P-1")), "PROJECT_HALTED");
  assert.equal((await w.engine.step("P-2", b)).ran, true);
  assert.equal(code(() => w.engine.haltProject("not the owner", "P-2", "x")), "UNAUTHENTICATED");
});

test("clearing the global halt does not lift a project's own halt", async () => {
  const w = world();
  const a = w.create("P-1"), b = w.create("P-2");
  w.engine.start("P-1", a); w.engine.start("P-2", b);
  w.engine.haltProject(SYNTHETIC_OWNER, "P-1", "project stop");
  w.engine.halt(SYNTHETIC_OWNER, "everything");
  assert.equal(code(() => w.engine.clearProjectHalt(SYNTHETIC_OWNER, "P-1")), "HALTED", "a project cannot be released under a global halt");
  w.engine.clearHalt(SYNTHETIC_OWNER);
  assert.equal(w.state("P-1", a), "HALTED", "still halted by the project");
  assert.equal(w.state("P-2", b), "ARCHITECTURE_ASSESSMENT");
  w.engine.clearProjectHalt(SYNTHETIC_OWNER, "P-1");
  assert.equal(w.state("P-1", a), "ARCHITECTURE_ASSESSMENT");
});

test("a result that arrives after a project halt is discarded", async () => {
  const w = world(undefined, { delayMs: 20 });
  const a = w.create("P-1");
  w.engine.start("P-1", a);
  const running = w.engine.step("P-1", a);
  w.engine.haltProject(SYNTHETIC_OWNER, "P-1", "mid-run");
  assert.equal((await running).discarded, true);
  assert.equal(w.state("P-1", a), "HALTED");
});

test("pausing and resuming a project keeps pending decisions pending and leaves other projects alone", async () => {
  const w = world();
  const waiting = w.create("P-1"), ready = w.create("P-1"), alone = w.create("P-1"), other = w.create("P-2");
  await drive(w.rigLike("P-1"), waiting, "REQUIREMENTS_APPROVAL");
  w.engine.start("P-1", ready); w.engine.start("P-2", other);
  w.engine.pause(SYNTHETIC_OWNER, "P-1", alone); // paused on its own, before the project pause
  w.engine.pauseProject(SYNTHETIC_OWNER, "P-1");
  assert.deepEqual([w.state("P-1", waiting), w.state("P-1", ready), w.state("P-2", other)], ["PAUSED", "PAUSED", "ARCHITECTURE_ASSESSMENT"]);
  assert.equal(w.engine.projectPauseInfo("P-1")?.scope, "project");
  await assert.rejects(w.engine.step("P-1", ready), (e: unknown) => codeOf(e) === "PROJECT_PAUSED");
  assert.equal(code(() => w.engine.resume(SYNTHETIC_OWNER, "P-1", ready)), "PROJECT_PAUSED");
  w.engine.resumeProject(SYNTHETIC_OWNER, "P-1");
  assert.deepEqual([w.state("P-1", waiting), w.state("P-1", ready), w.state("P-1", alone)], ["REQUIREMENTS_APPROVAL", "ARCHITECTURE_ASSESSMENT", "PAUSED"]);
  assert.ok(w.engine.approvals.openRequest("P-1", waiting), "the decision is still required");
});

test("resume eligible lifts only what pause all paused, never a halted project", () => {
  const w = world();
  const a = w.create("P-1"), b = w.create("P-2");
  w.engine.start("P-1", a); w.engine.start("P-2", b);
  w.engine.registerProject({ id: "P-3", name: "P-3", workspaceRoot: "C:/synthetic/P-3" });
  w.engine.freezeRequirements("P-3", REQS);
  const c = w.create("P-3");
  w.engine.pauseProject(SYNTHETIC_OWNER, "P-3"); // paused by the owner on purpose
  assert.deepEqual(w.engine.pauseAll(SYNTHETIC_OWNER).sort(), ["P-1", "P-2"]);
  w.engine.haltProject(SYNTHETIC_OWNER, "P-2", "stop");
  const r = w.engine.resumeEligible(SYNTHETIC_OWNER);
  assert.deepEqual(r.resumed, ["P-1"]);
  assert.deepEqual(r.skipped, [{ projectId: "P-2", reason: "halted" }]);
  assert.deepEqual([w.state("P-1", a), w.state("P-2", b), w.state("P-3", c)], ["ARCHITECTURE_ASSESSMENT", "HALTED", "PAUSED"]);
  w.engine.halt(SYNTHETIC_OWNER, "all");
  assert.equal(code(() => w.engine.resumeEligible(SYNTHETIC_OWNER)), "HALTED");
});

test("the admission hook can defer a run before anything is recorded, and sees each run that starts", async () => {
  let open = false;
  const seen: RunInfo[] = [];
  const w = world({ admit: () => (open ? { ok: true } : { ok: false, reason: "no free agent slot", retryable: true }), runPrepared: (i) => { seen.push(i); } });
  const a = w.create("P-1");
  w.engine.start("P-1", a);
  const held = await w.engine.step("P-1", a);
  assert.deepEqual([held.ran, held.deferred], [false, { reason: "no free agent slot", retryable: true }]);
  assert.equal(w.engine.history("P-1", a)!.runs.length, 0);
  assert.equal(w.engine.get("P-1", a)!.runCount, 0);
  open = true;
  await w.engine.step("P-1", a);
  assert.deepEqual([seen.length, seen[0]!.role, seen[0]!.step, seen[0]!.projectId], [1, "architect", "ARCHITECTURE_ASSESSMENT", "P-1"]);
  assert.equal(seen[0]!.runId, w.engine.history("P-1", a)!.runs[0]!.id);
  answer(w.engine, "P-1", a);
});
