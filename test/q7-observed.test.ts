// Q7, as observed: a live Implementer's report named several files and a remark in one "file" evidence reference, and was refused as a path
// outside the workspace. The reference is now read path by path, each judged in full; and a refused implementation whose changes were judged
// and whose workspace is untouched since can be used without running the Implementer again. SYNTHETIC agents and owner; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentResponse } from "../src/agents.ts";
import { openDb } from "../src/db.ts";
import { Engine, type EngineHooks } from "../src/engine.ts";
import { evidenceFiles, isInsideBoundary, type Requirement } from "../src/registry.ts";
import { parseAssignmentText } from "../src/requirements.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { EVIDENCE_REF_RULE, documentSchemaFor } from "../src/adapters/claude-code/envelope.ts";
import { answer } from "../testkit/rig.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";

const ROOT = "C:/synthetic/P-1";
/** The three "file" references of the refused Q7 report, word for word. */
const OBSERVED = [
  "src/index.html, src/styles.css, src/app.js: plain files, relative script tags, no module imports, no server needed",
  "src/styles.css: fluid grid, 56px buttons, focus-visible, media queries for under 340px and over 600px",
  "src/app.js: keyboard handling",
];
const allInside = (ref: string) => evidenceFiles(ref)?.every((p) => isInsideBoundary(ROOT, p)) ?? false;

test("Q7: a file reference is read as its paths, a remark after a colon and a space names no file, and every path is judged", () => {
  assert.deepEqual(evidenceFiles(OBSERVED[0]!), ["src/index.html", "src/styles.css", "src/app.js"]);
  assert.deepEqual(evidenceFiles(OBSERVED[1]!), ["src/styles.css"]);
  assert.deepEqual(evidenceFiles(OBSERVED[2]!), ["src/app.js"]);
  for (const ref of OBSERVED) assert.equal(allInside(ref), true, ref);
  // The forms that were read before are read as before.
  assert.deepEqual(evidenceFiles("src/calculator.js"), ["src/calculator.js"]);
  assert.deepEqual(evidenceFiles("src/calculator.js:8-10"), ["src/calculator.js"]);
  assert.deepEqual(evidenceFiles("src/a.js:8, test/a.test.js:3-9: both cover it"), ["src/a.js", "test/a.test.js"]);
  assert.deepEqual(evidenceFiles("src/a,b.js"), ["src/a,b.js"], "a comma with no space after it is part of a name");
});

test("Q7: one path outside the workspace refuses the whole reference, wherever it stands, with or without a remark", () => {
  for (const bad of [
    "src/index.html, ../outside.css, src/app.js: plain files",
    "../outside.html, src/styles.css: plain files",
    "src/index.html, src/styles.css, C:/Windows/win.ini: plain files",
    "src/index.html, //server/share/a.js",
    "src/index.html, /rooted.js: note",
    "..\\..\\x.js: note",
    "C:/other/a.js: note",
    "src/index.html, D:/synthetic/P-1/a.js: note",
    "src/a.js:stream: note", "src/a.js :8: note",
    "src/tally.js:stream", "src/tally.js::8", "C:tally.js:8", "src/a.: note",
  ]) assert.equal(allInside(bad), false, bad);
  // The remark is only words: a path inside it is not a file the reference names, and a path before it is still judged.
  assert.equal(allInside("src/a.js: unlike ../outside.js, this one is ours"), true);
  assert.equal(allInside("../outside.js: unlike src/a.js"), false);
});

// Astra R1: a compound reference is never judged as one string. A part that cannot be told to be one path makes the reference malformed.
test("Q7 R1: a malformed compound reference is refused outright, and its parts never hide each other", () => {
  const malformed = [
    // An empty part, alone and beside traversal, a drive-relative path, an absolute path and valid paths.
    "src/a.js, , src/b.js", "src/a.js, , src/b.js: note", "src/a.js, , ../../x", "src/a.js, , ../../x: note", "src/a.js, , C:x.js", "src/a.js, , C:/Windows/win.ini",
    ", src/a.js", ", ../x", "src/a.js, ", "src/a.js,  : note", ": a remark and no file", ":  ",
    // A part with a space at an end, or a comma inside it.
    " src/a.js, src/b.js", "src/a.js , src/b.js", "src/a.js,src/b.js, src/c.js", "src/a.js,../x, src/c.js", " src/a.js: note", "src/a.js : note", "src/a.js,../x: note",
    // A single letter, or a drive letter with no separator: a drive, not a file.
    "C: a drive, not a file called C", "C, src/a.js", "src/a.js, C", "src/a.js, c: note", "C:x.js, src/a.js", "src/a.js, C:..\\x.js: note", "C:8, src/a.js", "Z:1: note",
    // A colon with a space after it and nothing said.
    "src/a.js: ", "src/a.js:\t", "src/a.js, src/b.js: ",
  ];
  for (const bad of malformed) {
    assert.equal(evidenceFiles(bad), null, JSON.stringify(bad));
    assert.equal(allInside(bad), false, JSON.stringify(bad));
  }
  // The observation behind R1: judged as ONE path this string resolves to a place inside the workspace, and one of its parts is outside.
  const hiding = "src/a/b, x/../../y";
  assert.equal(isInsideBoundary(ROOT, hiding), true, "which is why the whole string is never what is judged");
  assert.equal(isInsideBoundary(ROOT, "x/../../y"), false);
  assert.deepEqual(evidenceFiles(hiding), ["src/a/b", "x/../../y"]);
  assert.equal(allInside(hiding), false, "read part by part, it is refused");
  assert.equal(allInside(`${hiding}, , src/c.js`), false, "and an empty part beside it does not bring the whole string back");
  // Well-formed, and refused all the same, because each part is judged: traversal, another drive, a share, a rooted path, among valid ones.
  for (const outside of ["src/a.js, ../x.js, src/b.js", "src/a.js, src/../../x.js", "src/a.js, D:/x.js: note", "src/a.js, C:/synthetic/P-10/a.js", "//server/share/a.js, src/a.js: note", "src/a.js, /x.js", "src/a.js, src/b.js:stream", "src/a.js, src/b.: note"]) {
    assert.notEqual(evidenceFiles(outside), null, outside);
    assert.equal(allInside(outside), false, outside);
  }
  // What was legitimate stays so: one file, a line or a range, a name with a comma and no space, the observed references, an absolute path inside.
  for (const ok of ["src/a.js", "src/a.js:8", "src/a.js:8-10", "src/a,b.js", "C/a.js:8", "C", "src/a.js, test/a.test.js:3-9", "C:/synthetic/P-1/src/a.js, src/b.js: both", ...OBSERVED]) assert.equal(allInside(ok), true, ok);
  assert.deepEqual(evidenceFiles("C"), ["C"], "a plain reference to a file really named C is one path, as before");
  assert.equal(evidenceFiles(42 as unknown as string), null);
});

test("Q7: the provider is told the plain form of a file reference, in the report and in the findings", () => {
  assert.match(EVIDENCE_REF_RULE, /exactly ONE path of a file inside the workspace/);
  for (const role of ["implementer", "reviewer"] as const) assert.ok(JSON.stringify(documentSchemaFor(role)).includes(JSON.stringify(EVIDENCE_REF_RULE).slice(1, -1)), role);
});

/** An implementer whose report cites the given references as "file" evidence of the first requirement; `changed` is what its run really changed. */
function implementerCiting(refs: () => string[], changed?: string[]) {
  const real = new SimulatedImplementer(AGENTS.implementer);
  const state = { calls: 0 };
  const agent: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req): Promise<AgentResponse> => {
      state.calls++;
      const r = await real.run(req);
      const output = r.output as { requirementCoverage: Array<{ evidence: unknown[] }> };
      output.requirementCoverage[0]!.evidence = refs().map((ref) => ({ kind: "file", ref }));
      return changed ? { ...r, changed } : r;
    },
  };
  return { agent, state };
}
async function toImplementation(implementer: AgentAdapter, hooks: EngineHooks = {}, own?: Requirement[]) {
  const db = openDb(":memory:");
  const reviewer = { calls: 0 };
  const real = new SimulatedReviewer(AGENTS.reviewer, {});
  const engine = new Engine({ db, hooks, authenticator: new SyntheticAuthenticator(), now: fixedClock(),
    agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, { agentId: AGENTS.reviewer, role: "reviewer", kind: "simulated", run: async (req) => { reviewer.calls++; return real.run(req); } }] });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: ROOT });
  engine.freezeRequirements("P-1", REQS);
  const id = engine.createAssignment("P-1", { title: "t", agents: AGENTS, ...(own ? { requirements: own } : {}) }).id;
  engine.start("P-1", id);
  await engine.runToWait("P-1", id);
  answer(engine, "P-1", id); // the plan
  const a = await engine.step("P-1", id);
  return { db, engine, id, state: a.assignment.state, reviewer };
}
const lastRun = (engine: Engine, id: string, step: string) => engine.history("P-1", id)!.runs.filter((r) => r.step === step).at(-1)!;

test("Q7: a report with the observed references is accepted; the same report with one file outside is refused", async () => {
  const ok = await toImplementation(implementerCiting(() => OBSERVED).agent);
  assert.equal(ok.state, "VERIFICATION_BRIEFING");
  assert.equal(lastRun(ok.engine, ok.id, "IMPLEMENTATION").status, "completed");
  const bad = await toImplementation(implementerCiting(() => [OBSERVED[0]!.replace("src/styles.css", "../styles.css")]).agent);
  assert.equal(bad.state, "BLOCKED");
  assert.match(lastRun(bad.engine, bad.id, "IMPLEMENTATION").error ?? "", /^BOUNDARY_VIOLATION@requirementCoverage: evidence file .* is outside the workspace$/);
  assert.ok(bad.engine.history("P-1", bad.id)!.securityEvents.some((e) => e.type === "BOUNDARY_VIOLATION"));
});

/** The Q7 record as it stood: an implementation refused for its evidence alone, whose kept answer the judgement as it is now accepts. */
async function refusedImplementation(hooks: EngineHooks, changed?: string[]) {
  const implementer = implementerCiting(() => ["../outside.js"], changed);
  const r = await toImplementation(implementer.agent, hooks);
  assert.equal(r.state, "BLOCKED");
  const run = lastRun(r.engine, r.id, "IMPLEMENTATION");
  const kept = (r.db.prepare("SELECT output_json FROM agent_runs WHERE id=?").get(run.id) as { output_json: string }).output_json;
  r.db.prepare("UPDATE agent_runs SET output_json=? WHERE id=?").run(kept.replace("../outside.js", OBSERVED[0]!), run.id);
  return { ...r, implementer, runId: run.id };
}

test("Q7: a refused implementation is offered when its changes were judged and the workspace is as the run left it, and using it runs no Implementer", async () => {
  const asked: Array<[string, boolean]> = [];
  const r = await refusedImplementation({ leftAsItWas: (run, fresh) => { asked.push([run.runId, fresh]); return true; } }, ["src/index.html", "src/app.js"]);
  const times = () => ({ run: r.db.prepare("SELECT started_at s, ended_at e FROM agent_runs WHERE id=?").get(r.runId) as { s: string; e: string }, session: r.db.prepare("SELECT ended_at e FROM agent_sessions WHERE id=(SELECT session_id FROM agent_runs WHERE id=?)").get(r.runId) as { e: string } });
  const original = times();
  assert.ok(original.run.e && original.session.e);
  const [work] = r.engine.completedWork("P-1", r.id);
  assert.deepEqual([work?.runId, work?.usable, work?.step], [r.runId, true, "IMPLEMENTATION"]);
  assert.match(work?.refused ?? "", /outside the workspace/);
  assert.deepEqual(asked.at(-1), [r.runId, false]);
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId), /resume it to IMPLEMENTATION first/);
  assert.throws(() => r.engine.takeCompletedWork("not-the-owner", "P-1", r.id, r.runId));
  // The retry is approved, and that alone starts nothing.
  answer(r.engine, "P-1", r.id);
  const waiting = await r.engine.step("P-1", r.id);
  assert.equal(waiting.ran, false);
  assert.match(waiting.deferred?.reason ?? "", /^COMPLETED_WORK_WAITING: the answer of run .* was refused/);
  assert.equal(r.implementer.state.calls, 1);

  const after = r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId);
  assert.equal(after.state, "VERIFICATION_BRIEFING");
  assert.deepEqual(asked.at(-1), [r.runId, true], "the workspace was looked at afresh when the answer was taken");
  assert.equal(r.implementer.state.calls, 1, "the Implementer was not run again");
  assert.equal(r.reviewer.calls, 0, "taking it starts nothing by itself");
  const runs = r.engine.history("P-1", r.id)!.runs.filter((x) => x.step === "IMPLEMENTATION");
  assert.deepEqual(runs.map((x) => [x.id, x.status]), [[r.runId, "completed"]]);
  // What happened first stays on record.
  const noted = JSON.parse((r.db.prepare("SELECT value v FROM meta WHERE key=?").get(`run_rejudged:${r.runId}`) as { v: string }).v) as { refused: string; at: string; endedAt: string };
  assert.match(noted.refused, /outside the workspace/);
  // Astra R2: the run and its session ended when they ended. When the answer was judged again is in the rejudgement record only.
  assert.deepEqual(times(), original, "the execution timestamps are what they were");
  assert.equal(noted.endedAt, original.run.e);
  assert.ok(Date.parse(noted.at) > Date.parse(original.run.e), `${noted.at} is later than ${original.run.e}`);
  const h = r.engine.history("P-1", r.id)!;
  assert.ok(h.securityEvents.some((e) => e.type === "BOUNDARY_VIOLATION"));
  assert.ok(h.transitions.some((t) => t.event === "OUTPUT_INVALID"));
  assert.equal((r.db.prepare("SELECT count(*) c FROM candidates").get() as { c: number }).c, 1);
  assert.equal((await r.engine.runToWait("P-1", r.id)).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(r.reviewer.calls, 1);
});

test("Q7: it is not offered when the workspace is not known to be as the run left it, or changed before the answer is taken", async () => {
  for (const hooks of [{}, { leftAsItWas: () => false }] as EngineHooks[]) {
    const r = await refusedImplementation(hooks);
    assert.deepEqual(r.engine.completedWork("P-1", r.id), []);
    answer(r.engine, "P-1", r.id);
    assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId), /no such finished work/);
  }
  // As it was when the page showed it, and changed by the time the owner presses the button: refused then, and nothing is judged.
  const r = await refusedImplementation({ leftAsItWas: (_run, fresh) => !fresh });
  assert.equal(r.engine.completedWork("P-1", r.id).length, 1);
  answer(r.engine, "P-1", r.id);
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, r.runId), /no such finished work/);
  assert.equal(lastRun(r.engine, r.id, "IMPLEMENTATION").status, "invalid");
});

test("Q7: an implementation that changed a file outside the plan's paths is never offered, whatever its report and the workspace say", async () => {
  const real = new SimulatedImplementer(AGENTS.implementer);
  const implementer: AgentAdapter = { agentId: AGENTS.implementer, role: "implementer", kind: "simulated", run: async (req): Promise<AgentResponse> => ({ ...(await real.run(req)), changed: ["../outside.txt"] }) };
  const r = await toImplementation(implementer, { leftAsItWas: () => true });
  assert.equal(r.state, "BLOCKED");
  assert.match(lastRun(r.engine, r.id, "IMPLEMENTATION").error ?? "", /changes outside the authorised paths/);
  assert.deepEqual(r.engine.completedWork("P-1", r.id), []);
  // Both at once: a change outside and a refused report. The change is on record, and that alone keeps it from being offered.
  const both = await refusedImplementation({ leftAsItWas: () => true }, ["../outside.txt"]);
  assert.deepEqual(both.engine.completedWork("P-1", both.id), []);
});

// AR-F2: work done for requirements that have since been changed is never recovered, although its requirement ids and the workspace are the same.
test("a refused implementation is not offered once the requirements were revised; one refused under the revision still is", async () => {
  // Each run cites a file outside and is refused; its kept answer is then made one the judgement accepts, as in the Q7 record.
  const implementer = implementerCiting(() => ["../outside.js"], ["src/index.html"]);
  const r = await toImplementation(implementer.agent, { leftAsItWas: () => true }, parseAssignmentText("Export the contacts as CSV."));
  const accepted = (runId: string): void => {
    const kept = (r.db.prepare("SELECT output_json FROM agent_runs WHERE id=?").get(runId) as { output_json: string }).output_json;
    r.db.prepare("UPDATE agent_runs SET output_json=? WHERE id=?").run(kept.replace("../outside.js", OBSERVED[0]!), runId);
  };
  const old = lastRun(r.engine, r.id, "IMPLEMENTATION").id;
  accepted(old);
  assert.equal(r.engine.completedWork("P-1", r.id)[0]?.runId, old, "offered while its requirements stand");
  const record = () => r.db.prepare("SELECT status, error, output_json, started_at, ended_at FROM agent_runs WHERE id=?").get(old);
  const before = record();
  const ids = () => r.engine.registry.getSnapshot("P-1", r.engine.get("P-1", r.id)!.snapshotId)!.requirements.map((q) => q.id);
  const wasIds = ids();

  r.engine.reviseRequirements(SYNTHETIC_OWNER, "P-1", r.id, { requirements: parseAssignmentText("Export the contacts as JSON instead.") });
  assert.deepEqual(ids(), wasIds, "the same requirement identifiers");
  assert.deepEqual(r.engine.completedWork("P-1", r.id), [], "not offered to the Architect's step");
  await r.engine.runToWait("P-1", r.id);
  answer(r.engine, "P-1", r.id); // the new plan
  assert.equal(r.engine.get("P-1", r.id)!.state, "IMPLEMENTATION");
  assert.deepEqual(r.engine.completedWork("P-1", r.id), []);
  assert.throws(() => r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, old), /no such finished work/);
  assert.throws(() => r.engine.discardCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, old), /no such finished work/);

  // The step runs again for the new plan, and that run's refused answer is recoverable as before.
  assert.equal((await r.engine.step("P-1", r.id)).ran, true);
  assert.equal(implementer.state.calls, 2);
  const current = lastRun(r.engine, r.id, "IMPLEMENTATION").id;
  accepted(current);
  assert.deepEqual(r.engine.completedWork("P-1", r.id).map((w) => w.runId), [current]);
  answer(r.engine, "P-1", r.id); // the retry
  assert.equal(r.engine.takeCompletedWork(SYNTHETIC_OWNER, "P-1", r.id, current).state, "VERIFICATION_BRIEFING");
  assert.equal(implementer.state.calls, 2, "taken without running the Implementer");
  assert.deepEqual(record(), before, "the earlier run stays on record as it was");
});
