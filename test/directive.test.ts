// Architect-driven orchestration (owner directive): the Architect briefs, judges every review and coordinates corrections; NEXUS carries the
// messages whole. Offline: scripted agents through the real engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig, answer, drive, type Rig, type RigOptions, SYNTHETIC_OWNER } from "../testkit/rig.ts";
import type { AgentRequest, AgentResponse } from "../src/agents.ts";
import { listTransitions } from "../src/assignments.ts";
import { validate } from "../src/schemas.ts";
import * as b from "../testkit/builders.ts";
import { providerTask } from "../src/runner/task.ts";
import { Scheduler } from "../src/workspace/scheduler.ts";
import { openDb } from "../src/db.ts";
import { readLimits, readProjectSettings, saveLimits, saveProjectSettings, setArchived } from "../src/workspace/config.ts";

type Step = AgentRequest["step"];
const seen: AgentRequest[] = [];
/** A rig whose agents answer as scripted where a script says something, and as the stand-ins do otherwise. Every request is kept. */
function scripted(script: (req: AgentRequest, nth: number) => Record<string, unknown> | string | undefined, verdicts: Array<"pass" | "fail"> = ["pass"], more: RigOptions = {}): { r: Rig; asked: AgentRequest[] } {
  const asked: AgentRequest[] = [];
  const counts = new Map<Step, number>();
  const override = (req: AgentRequest): AgentResponse | undefined => {
    asked.push(req); seen.push(req);
    const nth = counts.get(req.step) ?? 0;
    counts.set(req.step, nth + 1);
    const output = script(req, nth);
    return output === undefined ? undefined : { status: "completed", turns: 1, output };
  };
  const opts: RigOptions = { arch: { override }, impl: { override }, rev: { override, verdicts }, ...more };
  return { r: rig(opts), asked };
}
const of = (asked: AgentRequest[], step: Step) => asked.filter((x) => x.step === step);
const states = (r: Rig, id: string) => listTransitions(r.db, r.projectId, id).map((t) => t.to);
const verdictOf = (req: AgentRequest, over: Record<string, unknown>) => ({ ...b.verification(), assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: (req.input as { candidateId: string }).candidateId, delivery: { result: "met", evidence: [{ kind: "note", ref: "checked" }] }, ...over });
const met = (id: string) => ({ requirementId: id, result: "met", evidence: [{ kind: "note", ref: "read" }] });

test("engineering content has no length or count ceiling, and an extra field does not refuse a report", () => {
  const long = "x".repeat(50_000);
  const many = Array.from({ length: 800 }, (_, i) => ({ kind: "note", ref: `${i} ${long.slice(0, 900)}` }));
  assert.equal(validate("verificationResult", b.verification({ results: [{ requirementId: "R-1", result: "met", evidence: many }] })).ok, true);
  assert.equal(validate("reviewFindings", b.review({ verdict: "fail", findings: Array.from({ length: 600 }, (_, i) => b.finding({ id: `F-${i}`, description: long })) })).ok, true);
  assert.equal(validate("implementationReport", b.report({ summary: long, colour: "blue" })).ok, true);
  const self = validate("implementationReport", b.report({ ownerApproval: true }));
  assert.equal(self.ok, false, "claiming an approval is still refused");
});

test("the Architect briefs the Reviewer, judges the defect, instructs the correction and completes the work", async () => {
  const { r, asked } = scripted((req) => {
    if (req.step === "VERIFICATION_BRIEFING") return { schema: "nexus.review-brief/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId, instructions: `Check the punctuation of ${req.input.candidateId}.` };
    if (req.step === "ARCHITECT_ASSESSMENT" && req.input.candidateId.endsWith(":c1")) {
      return verdictOf(req, { overall: "fail", instructions: "Add the full stop in greet().", results: [{ requirementId: "R-1", result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: "no full stop" }] }, met("R-2")] });
    }
    return undefined;
  }, ["fail", "pass"]);
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL");
  assert.deepEqual(states(r, a.id).slice(2), ["IMPLEMENTATION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "CORRECTION",
    "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT", "AWAITING_OWNER_APPROVAL"]);
  const [first, second] = of(asked, "INDEPENDENT_REVIEW") as Array<Extract<AgentRequest, { step: "INDEPENDENT_REVIEW" }>>;
  assert.equal(first!.input.instructions, "Check the punctuation of A-1:c1.");
  assert.equal(second!.input.instructions, "Check the punctuation of A-1:c2.");
  const fix = of(asked, "CORRECTION")[0] as Extract<AgentRequest, { step: "CORRECTION" }>;
  assert.equal(fix.input.instructions, "Add the full stop in greet().");
  assert.ok(fix.input.blockingFindings.length >= 1);
  const judged = of(asked, "ARCHITECT_ASSESSMENT")[0] as Extract<AgentRequest, { step: "ARCHITECT_ASSESSMENT" }>;
  assert.match(JSON.stringify(judged.input), /Simulated blocking finding/);
  answer(r.engine, r.projectId, a.id);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "ACCEPTED");
});

test("an answer that cannot be read goes back to its author, who repairs it; nothing else runs again and the owner is not asked", async () => {
  const { r, asked } = scripted((req, nth) => (req.step === "INDEPENDENT_REVIEW" && nth === 0 ? "Looks fine to me, I passed it." : undefined));
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(asked, "IMPLEMENTATION").length, 1);
  assert.equal(of(asked, "INDEPENDENT_REVIEW").length, 2);
  const again = of(asked, "INDEPENDENT_REVIEW")[1]!;
  assert.equal(again.context.repair?.answer, "Looks fine to me, I passed it.");
  assert.match(again.context.repair?.errors ?? "", /TYPE/);
  assert.equal(r.engine.history(r.projectId, a.id)!.runs.filter((x) => x.status === "invalid").length, 1, "the unreadable answer stays on record");
});

test("an answer that comes back with the same fault is put to the owner instead of being asked for without end", async () => {
  const { r, asked } = scripted((req) => (req.step === "INDEPENDENT_REVIEW" ? "no" : undefined));
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.equal(of(asked, "INDEPENDENT_REVIEW").length, 2);
});

test("a requirement nobody could verify is disclosed for the owner to accept or not, never counted as met", async () => {
  const { r } = scripted((req) => (req.step === "ARCHITECT_ASSESSMENT"
    ? verdictOf(req, { overall: "pass", accessProblem: "No browser is available here.", results: [met("R-1"), { requirementId: "R-2", result: "unverified", evidence: [{ kind: "note", ref: "needs a browser" }] }] }) : undefined));
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL");
  const summary = JSON.stringify(r.db.prepare("SELECT * FROM approval_requests WHERE id=?").get(r.engine.approvals.openRequest(r.projectId, a.id)!.id));
  assert.match(summary, /NOT VERIFIED: R-2/);
  assert.match(summary, /No browser is available here/);
});

test("a preserved assessment that a removed length limit refused is used as it is, with no new run", async () => {
  const { r, asked } = scripted((req) => (req.step === "ARCHITECT_ASSESSMENT" ? "not yet" : undefined));
  const a = r.create();
  await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  const last = r.engine.history(r.projectId, a.id)!.runs.filter((x) => x.step === "ARCHITECT_ASSESSMENT").at(-1)!;
  const req = of(asked, "ARCHITECT_ASSESSMENT").at(-1)!;
  const kept = verdictOf(req, { sessionId: (r.db.prepare("SELECT session_id s FROM agent_runs WHERE id=?").get(last.id) as { s: string }).s,
    results: [met("R-1"), { requirementId: "R-2", result: "met", evidence: [{ kind: "note", ref: "e".repeat(900) }] }] });
  r.db.prepare("UPDATE agent_runs SET output_json=?, error=? WHERE id=?").run(JSON.stringify(kept), ["LENGTH", "results.1.evidence.0.ref: longer than 500"].join("@"), last.id);
  const work = r.engine.completedWork(r.projectId, a.id);
  assert.equal(work.length, 1);
  const before = asked.length;
  const after = r.engine.takeCompletedWork(SYNTHETIC_OWNER, r.projectId, a.id, last.id);
  assert.equal(after.state, "AWAITING_OWNER_APPROVAL");
  assert.equal(asked.length, before);
});

test("a Reviewer finding the Architect finds wrong is kept on record and not given to the Implementer to fix", async () => {
  const { r, asked } = scripted((req) => (req.step === "ARCHITECT_ASSESSMENT" && req.input.candidateId.endsWith(":c1")
    ? verdictOf(req, { overall: "fail", instructions: "Exit with code 0.", results: [met("R-1"), { requirementId: "R-2", result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: "exits 1" }] }] }) : undefined), ["fail", "pass"]);
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  const fix = of(asked, "CORRECTION")[0] as Extract<AgentRequest, { step: "CORRECTION" }>;
  assert.deepEqual(fix.input.blockingFindings.map((f) => f.id), ["VERIFY-R-2"], "the stand-in Reviewer's finding was about R-1, which the Architect found met");
  assert.equal(r.db.prepare("SELECT count(*) c FROM findings WHERE finding_id='F-1'").get()!.c, 1);
});

test("no run count ends work unless the owner set one; the old built-in 100 and 500 are not one", () => {
  const db = openDb(":memory:");
  assert.deepEqual([readLimits(db).maxRunsTotal, readProjectSettings(db, "P").maxRuns], [null, null]);
  // As an earlier NEXUS stored them when some other setting was saved: the built-in values, written beside it.
  const put = (key: string, value: object) => db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(key, JSON.stringify(value));
  put("ws_limits", { maxActiveProjects: 4, maxRunsTotal: 500 });
  put("ws_settings:P", { archived: false, agentSlots: 2, maxRuns: 100, budgetUnits: 25 });
  assert.deepEqual([readLimits(db).maxRunsTotal, readProjectSettings(db, "P").maxRuns], [null, null]);
  // One the owner sets is kept, the old default's number included, and can be taken away again.
  saveLimits(db, { maxRunsTotal: 500 });
  saveProjectSettings(db, "P", { maxRuns: 100 });
  setArchived(db, "P", false);
  assert.deepEqual([readLimits(db).maxRunsTotal, readProjectSettings(db, "P").maxRuns], [500, 100]);
  saveLimits(db, { maxRunsTotal: null });
  saveProjectSettings(db, "P", { maxRuns: null });
  assert.deepEqual([readLimits(db).maxRunsTotal, readProjectSettings(db, "P").maxRuns], [null, null]);
  assert.throws(() => saveProjectSettings(db, "P", { budgetUnits: null }), "a budget is not a run count");
});

// AO-1. The loop ends by what is left to fix, not by a count: a fault already pointed out and made again is not asked about a third time.
const without = (req: AgentRequest, field: string) => {
  const r = { ...b.report(), assignmentId: req.assignmentId, sessionId: req.sessionId } as Record<string, unknown>;
  delete r[field];
  return r;
};

test("faults that come back in turns end at the owner, however they alternate", async () => {
  const { r, asked } = scripted((req, nth) => (req.step === "IMPLEMENTATION" && nth < 20 ? without(req, nth % 2 === 0 ? "summary" : "status") : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "BLOCKED");
  assert.equal(of(asked, "IMPLEMENTATION").length, 3, "each fault is pointed out once");
});

test("the same fault at another place each time is the same fault", async () => {
  const good = { requirementId: "R-1", status: "satisfied", evidence: [{ kind: "note", ref: "seen" }] };
  const { r, asked } = scripted((req, nth) => (req.step === "IMPLEMENTATION" && nth < 20
    ? { ...without(req, ""), requirementCoverage: [...Array.from({ length: nth }, () => good), { requirementId: "R-1", status: "satisfied" }] } : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "BLOCKED");
  assert.equal(of(asked, "IMPLEMENTATION").length, 2);
});

test("an answer that fixes what was pointed out and has another fault is asked again", async () => {
  const { r, asked } = scripted((req, nth) => (req.step === "IMPLEMENTATION" && nth < 2 ? without(req, nth === 0 ? "summary" : "status") : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(asked, "IMPLEMENTATION").length, 3);
});

// AO-2. The Architect judges progress; the same requirements rejected again stop the work only where it reports none.
const rejecting = (rounds: number, progress: boolean) => (req: AgentRequest, nth: number) => (req.step === "ARCHITECT_ASSESSMENT" && nth < rounds
  ? verdictOf(req, { overall: "fail", instructions: "Again.", results: [{ requirementId: "R-1", result: "unmet", cause: "implementation", evidence: [{ kind: "note", ref: `case ${nth}` }] }, met("R-2")], ...(progress ? { progress: `case ${nth - 1} is fixed, case ${nth} is left` } : {}) })
  : undefined);
/** Every correction changes what is reported, as work that moves does. */
const moving = (more: ReturnType<typeof rejecting>) => (req: AgentRequest, nth: number) =>
  (req.step === "CORRECTION" ? undefined : more(req, nth));

test("the same requirement rejected again and again goes on while the Architect reports what advanced and the work changes", async () => {
  const { r, asked } = scripted(moving(rejecting(5, true)), ["pass"]);
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxCorrectionCycles: null });
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL", cur.blockReason ?? "");
  assert.equal(of(asked, "CORRECTION").length, 5);
});

test("a report of progress does not count for work that is back where it already was", async () => {
  let db: Rig["db"];
  // Every candidate left the folder in the same state: nothing was in fact changed.
  const hooks = { evidence: (projectId: string, id: string) => (db.prepare("SELECT run_id r FROM candidates WHERE project_id=? AND assignment_id=?").all(projectId, id) as Array<{ r: string }>).map((c) => ({ runId: c.r, folderAfter: "same", tools: {} })) };
  const { r } = scripted(moving(rejecting(5, true)), ["pass"], { hooks: hooks as unknown as RigOptions["hooks"] });
  db = r.db;
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxCorrectionCycles: null });
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.match(cur.blockReason ?? "", /no progress/);
});

test("an owner's correction limit holds whatever the Architect reports", async () => {
  const { r } = scripted(moving(rejecting(5, true)), ["pass"]);
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxCorrectionCycles: 2 });
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.match(cur.blockReason ?? "", /correction limit/);
});

test("the Architect is told to judge progress and to take stalled work to the owner", () => {
  const task = providerTask({ step: "ARCHITECT_ASSESSMENT", role: "architect", runId: "R", sessionId: "S", projectId: "P", assignmentId: "A-1", maxTurns: 5, input: {}, context: { requirements: [], allowedPaths: [] } } as unknown as AgentRequest, true);
  assert.match(task, /meaningful progress/);
  assert.match(task, /contradict/);
});

// AO-5. The Architect may disagree with the Reviewer. Both positions reach the owner.
test("passing work the Reviewer failed needs the Architect's reasons, and the owner is shown both", async () => {
  const unjustified = { overall: "pass", results: [met("R-1"), met("R-2")] };
  const { r, asked } = scripted((req, nth) => (req.step === "ARCHITECT_ASSESSMENT"
    ? verdictOf(req, nth === 0 ? unjustified : { ...unjustified, reviewDisagreement: "The punctuation the Reviewer wants is in no requirement." }) : undefined), ["fail"]);
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL", cur.blockReason ?? "");
  assert.equal(of(asked, "ARCHITECT_ASSESSMENT").length, 2);
  assert.match(of(asked, "ARCHITECT_ASSESSMENT")[1]!.context.repair?.errors ?? "", /reviewDisagreement/);
  assert.equal(of(asked, "CORRECTION").length, 0);
  const summary = (JSON.parse((r.db.prepare("SELECT payload_json p FROM approval_requests WHERE id=?").get(r.engine.approvals.openRequest(r.projectId, a.id)!.id) as { p: string }).p) as { summary: string }).summary;
  assert.match(summary, /Reviewer's verdict: FAIL/);
  assert.match(summary, /Simulated blocking finding/);
  assert.match(summary, /punctuation the Reviewer wants is in no requirement/);
  const review = r.engine.history(r.projectId, a.id)!.runs.find((x) => x.step === "INDEPENDENT_REVIEW")!;
  assert.equal((review.output as { verdict: string }).verdict, "fail", "the Reviewer's record is as it was given");
});

test("one request from the owner carries the work through more steps than one batch of the scheduler", async () => {
  const { r, asked } = scripted(moving(rejecting(10, true)), ["pass"]);
  r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxCorrectionCycles: null });
  const scheduler = new Scheduler(r.engine);
  const a = r.create();
  r.engine.start(r.projectId, a.id);
  await scheduler.drive(r.projectId, a.id);
  answer(r.engine, r.projectId, a.id);
  scheduler.kick(r.projectId, a.id);
  await scheduler.idle();
  assert.ok(of(asked, "CORRECTION").length === 10);
  assert.equal(r.engine.get(r.projectId, a.id)!.state, "AWAITING_OWNER_APPROVAL");
});

// BO-2: what is compared is what is wrong, not the words it is said in.
const coverage = (entries: unknown[]) => (req: AgentRequest) => ({ ...b.report(), assignmentId: req.assignmentId, sessionId: req.sessionId, requirementCoverage: entries });
const whole = (id: string) => ({ requirementId: id, status: "implemented", evidence: [{ kind: "note", ref: "seen" }] });

test("a fault under another identifier of the agent's own each time is the same fault", async () => {
  const names = ["first", "second", "third", "fourth", "fifth", "sixth"];
  const { r, asked } = scripted((req, nth) => (req.step === "INDEPENDENT_REVIEW" && nth < names.length
    ? { ...b.review(), assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: (req.input as { candidateId: string }).candidateId,
      findings: [{ id: `finding-${names[nth]}`, severity: "non_blocking", requirementIds: [`made-up-${names[nth]}`], description: "d", evidence: [{ kind: "note", ref: "n" }] }] } : undefined));
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.equal(of(asked, "INDEPENDENT_REVIEW").length, 2);
  assert.match(cur.blockReason ?? "", /came back after it was pointed out/);
});

test("repair goes on while fewer of the same faults are left, and ends when that stops", async () => {
  const bare = (n: number) => Array.from({ length: n }, (_, i) => ({ requirementId: i === 0 ? "R-1" : "R-2", status: "implemented" }));
  const { r, asked } = scripted((req, nth) => (req.step === "IMPLEMENTATION" && nth < 2 ? coverage(nth === 0 ? bare(2) : [bare(1)[0], whole("R-2")])(req) : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(asked, "IMPLEMENTATION").length, 3);
});
