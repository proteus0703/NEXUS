// BO-3: an assignment converges on work that is fit for its approved purpose. What is judged is the Architect's to decide; these check
// that the engine gives it what it needs, carries out what it decides, asks for its reasons where it departs from the Reviewer, and
// takes work that is going nowhere to the owner. The agents here are scripted: no model's judgment is tested.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig, answer, drive, SYNTHETIC_OWNER, type Rig, type RigOptions } from "../testkit/rig.ts";
import type { AgentRequest, AgentResponse } from "../src/agents.ts";
import * as b from "../testkit/builders.ts";
import { providerTask } from "../src/runner/task.ts";

type Step = AgentRequest["step"];
type Script = (req: AgentRequest, nth: number) => Record<string, unknown> | undefined;
function scripted(script: Script, more: RigOptions = {}): { r: Rig; asked: AgentRequest[] } {
  const asked: AgentRequest[] = [];
  const counts = new Map<Step, number>();
  const override = (req: AgentRequest): AgentResponse | undefined => {
    asked.push(req);
    const nth = counts.get(req.step) ?? 0;
    counts.set(req.step, nth + 1);
    const output = script(req, nth);
    return output === undefined ? undefined : { status: "completed", turns: 1, output };
  };
  return { r: rig({ arch: { override }, impl: { override }, rev: { override }, ...more }), asked };
}
const of = (asked: AgentRequest[], step: Step) => asked.filter((x) => x.step === step);
const bound = (req: AgentRequest) => ({ assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: (req.input as { candidateId: string }).candidateId });
const note = (ref: string) => [{ kind: "note", ref }];
const met = (id: string) => ({ requirementId: id, result: "met", evidence: note("read") });
const unmet = (id: string, why: string) => ({ requirementId: id, result: "unmet", cause: "implementation", evidence: note(why) });
const assessed = (req: AgentRequest, over: Record<string, unknown>) => ({ ...b.verification(), ...bound(req), delivery: { result: "met", evidence: note("checked") }, results: [met("R-1"), met("R-2")], overall: "pass", ...over });
const failing = (req: AgentRequest, ids: string[], why: string, over: Record<string, unknown> = {}) =>
  assessed(req, { overall: "fail", instructions: why, reviewDisagreement: `${why}: the requirement's own words are not met.`, results: ["R-1", "R-2"].map((id) => (ids.includes(id) ? unmet(id, why) : met(id))), ...over });
const reviewed = (req: AgentRequest, verdict: "pass" | "fail", findings: Array<[string, "blocking" | "non_blocking", string]>) => ({
  ...b.review(), ...bound(req), verdict, findings: findings.map(([id, severity, description]) => ({ id, severity, requirementIds: ["R-1"], description, evidence: note("n") })),
  checks: ["R-1", "R-2"].map((requirementId) => ({ requirementId, result: verdict === "fail" && requirementId === "R-1" ? "unmet" : "met", method: "read", evidence: note("n") })),
});
const summary = (r: Rig, id: string): string => (JSON.parse((r.db.prepare("SELECT payload_json p FROM approval_requests WHERE id=?").get(r.engine.approvals.openRequest(r.projectId, id)!.id) as { p: string }).p) as { summary: string }).summary;
const unlimited = (r: Rig) => r.engine.setExecutionPolicy(SYNTHETIC_OWNER, r.projectId, { maxCorrectionCycles: null });

test("1: a passing review's minor findings are carried to the owner with the candidate, and nothing is corrected", async () => {
  const { r, asked } = scripted((req) => (req.step === "INDEPENDENT_REVIEW" ? reviewed(req, "pass", [["N-1", "non_blocking", "A heading could be shorter."]])
    : req.step === "ARCHITECT_ASSESSMENT" ? assessed(req, { carried: [{ kind: "optional_improvement", note: "Shorten the heading when the page is next edited." }] }) : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(asked, "CORRECTION").length, 0);
  assert.match(summary(r, a.id), /Carried forward.*optional improvement: Shorten the heading/s);
  assert.match(summary(r, a.id), /Reviewer's non-blocking findings.*N-1: A heading could be shorter/s);
});

test("2: a requirement left unmet by work that passed review is corrected once the Architect says why it blocks", async () => {
  const { r, asked } = scripted((req, nth) => (req.step === "INDEPENDENT_REVIEW" && nth === 0
    ? { ...reviewed(req, "pass", []), findings: [{ id: "N-1", severity: "non_blocking", requirementIds: ["R-2"], description: "exits 1", evidence: note("n") }] }
    : req.step === "ARCHITECT_ASSESSMENT" && nth < 2 ? failing(req, ["R-2"], "It exits 1", nth === 0 ? { reviewDisagreement: undefined } : {}) : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(asked, "ARCHITECT_ASSESSMENT").length, 3, "asked for its reasons, then the correction, then the next candidate");
  assert.match(of(asked, "ARCHITECT_ASSESSMENT")[1]!.context.repair?.errors ?? "", /reviewDisagreement/);
  assert.equal(of(asked, "CORRECTION").length, 1);
});

test("3: a failed review the Architect disputes is not corrected, and the owner is given both positions", async () => {
  const { r, asked } = scripted((req) => (req.step === "INDEPENDENT_REVIEW" ? reviewed(req, "fail", [["B-1", "blocking", "Wants a colour."]])
    : req.step === "ARCHITECT_ASSESSMENT" ? assessed(req, { reviewDisagreement: "No requirement asks for a colour." }) : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(asked, "CORRECTION").length, 0);
  assert.match(summary(r, a.id), /Wants a colour/);
  assert.match(summary(r, a.id), /No requirement asks for a colour/);
});

test("4: the Architect is shown how each earlier candidate fared, so that shrinking findings can be seen as one matter", async () => {
  const { r, asked } = scripted((req, nth) => (req.step === "INDEPENDENT_REVIEW" ? reviewed(req, "pass", [[`N-${nth}`, "non_blocking", `detail ${nth}`]])
    : req.step === "ARCHITECT_ASSESSMENT" ? (nth < 2 ? failing(req, ["R-1"], `refine ${nth}`, nth === 1 ? { progress: "nearly" } : {}) : assessed(req, { carried: [{ kind: "future_stage", note: "The fixtures belong to stage 1." }] })) : undefined));
  unlimited(r);
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  const third = of(asked, "ARCHITECT_ASSESSMENT")[2]! as Extract<AgentRequest, { step: "ARCHITECT_ASSESSMENT" }>;
  const history = (third.input.record as { candidateHistory: Array<Record<string, unknown>> }).candidateHistory;
  assert.deepEqual(history.map((h) => [h.reviewVerdict, h.blockingFindings, h.nonBlockingFindings, h.architectFoundUnmet]), [["pass", 0, 1, ["R-1"]], ["pass", 0, 1, ["R-1"]]]);
  assert.equal(history[1]!.architectReportedProgress, "nearly");
});

test("5: corrections that do not succeed reach the owner, however the findings are worded and grouped", async () => {
  const sets = [["R-1", "R-2"], ["R-1"], ["R-1"], ["R-1"]];
  const { r, asked } = scripted((req, nth) => (req.step === "ARCHITECT_ASSESSMENT" && nth < sets.length ? failing(req, sets[nth]!, `a new way of putting it, ${"abcd"[nth]}`) : undefined));
  unlimited(r);
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "BLOCKED");
  assert.match(cur.blockReason ?? "", /no progress: R-1/);
  assert.equal(of(asked, "CORRECTION").length, 2);
  assert.match(summary(r, a.id), /Your options:/);
});

test("5: work the Architect says is stuck is put to the owner with what can be chosen", async () => {
  const { r } = scripted((req) => (req.step === "ARCHITECT_ASSESSMENT" ? failing(req, ["R-1"], "Still wrong", { ownerDecision: "The same section has been rewritten three times." }) : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "BLOCKED");
  assert.match(summary(r, a.id), /rewritten three times.*Your options:.*reject/s);
  assert.equal(r.engine.correctable(r.projectId, a.id), true, "the first option is real");
});

test("6: a plan is assessed as a plan, and is accepted with future-stage details carried forward", async () => {
  for (const step of ["ARCHITECT_ASSESSMENT", "INDEPENDENT_REVIEW"] as const) {
    const task = providerTask({ step, role: step === "INDEPENDENT_REVIEW" ? "reviewer" : "architect", runId: "R", sessionId: "S", projectId: "P", assignmentId: "A-1", maxTurns: 5, input: {}, context: { requirements: [], allowedPaths: [] } } as unknown as AgentRequest, true);
    assert.match(task, /plan or design is judged as one/, step);
    assert.match(task, /non.blocking/, step);
  }
  const { r, asked } = scripted((req) => (req.step === "ARCHITECT_ASSESSMENT" ? assessed(req, { carried: [{ kind: "future_stage", note: "Exact test fixtures are chosen when stage 1 is built." }] }) : undefined));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(asked, "CORRECTION").length, 0);
  assert.match(summary(r, a.id), /future stage: Exact test fixtures/);
});

test("7: corrections that keep making progress go on, however many there are", async () => {
  const sets = [["R-1", "R-2"], ["R-1", "R-2"], ["R-1"], ["R-1"], ["R-1"]];
  const { r, asked } = scripted((req, nth) => (req.step === "ARCHITECT_ASSESSMENT" && nth < sets.length ? failing(req, sets[nth]!, `left ${nth}`, nth ? { progress: `part ${nth} now holds` } : {}) : undefined));
  unlimited(r);
  const a = r.create();
  const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL", cur.blockReason ?? "");
  assert.equal(of(asked, "CORRECTION").length, 5);
});

test("8: the owner's own correction limit holds, and only the owner accepts", async () => {
  const stuck = scripted((req, nth) => (req.step === "ARCHITECT_ASSESSMENT" ? failing(req, ["R-1"], `left ${nth}`, { progress: "some" }) : undefined));
  stuck.r.engine.setExecutionPolicy(SYNTHETIC_OWNER, stuck.r.projectId, { maxCorrectionCycles: 1 });
  const s = stuck.r.create();
  assert.match((await drive(stuck.r, s.id, "AWAITING_OWNER_APPROVAL")).blockReason ?? "", /correction limit/);
  const { r } = scripted(() => undefined);
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "AWAITING_OWNER_APPROVAL");
  assert.equal((await r.engine.runToWait(r.projectId, a.id)).state, "AWAITING_OWNER_APPROVAL", "it waits");
  answer(r.engine, r.projectId, a.id);
  assert.equal((await r.engine.runToWait(r.projectId, a.id)).state, "ACCEPTED");
});

/** An Architect that rejects for ever while reporting progress, over whichever requirements `sets` names in turn. */
const endless = (sets: string[][], until = Number.POSITIVE_INFINITY): Script => (req, nth) => (req.step === "ARCHITECT_ASSESSMENT" && nth < until
  ? failing(req, sets[nth % sets.length]!, `still ${nth}`, { progress: `part ${nth} now holds` }) : undefined);

/** Drives on past the scheduler's batch of steps, until the work waits for someone. */
async function settle(r: Rig, id: string) {
  let a = await drive(r, id, "AWAITING_OWNER_APPROVAL");
  while (a.state !== "BLOCKED" && a.state !== "AWAITING_OWNER_APPROVAL") a = await r.engine.runToWait(r.projectId, id);
  return a;
}

test("limit: with nothing set, declared progress and changing requirements stop at five corrections, accepting nothing", async () => {
  for (const sets of [[["R-1"]], [["R-1"], ["R-2"]]]) {
    const { r, asked } = scripted(endless(sets));
    const a = r.create();
    const cur = await drive(r, a.id, "AWAITING_OWNER_APPROVAL");
    assert.equal(cur.state, "BLOCKED");
    assert.deepEqual([cur.correctionCycle, cur.maxCorrectionCycles, of(asked, "CORRECTION").length, of(asked, "INDEPENDENT_REVIEW").length], [5, 5, 5, 6]);
    assert.match(cur.blockReason ?? "", /correction limit reached \(5 cycle/);
    assert.match(summary(r, a.id), new RegExp(`Current candidate ${cur.currentCandidateId}, not accepted\\. Outstanding: R-[12] unmet`));
    assert.equal(r.engine.approvals.openRequest(r.projectId, a.id)!.requestedDecision, "extend_correction_limit");
  }
});

test("limit: the owner extends it and only the correction, its review and its assessment follow", async () => {
  const { r, asked } = scripted(endless([["R-1"]], 6));
  const a = r.create();
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).state, "BLOCKED");
  const before = asked.length;
  answer(r.engine, r.projectId, a.id);
  const cur = await r.engine.runToWait(r.projectId, a.id);
  assert.equal(cur.state, "AWAITING_OWNER_APPROVAL", "a sound candidate reaches the ordinary acceptance");
  assert.equal(cur.maxCorrectionCycles, 6);
  assert.deepEqual(asked.slice(before).map((q) => q.step), ["CORRECTION", "VERIFICATION_BRIEFING", "INDEPENDENT_REVIEW", "ARCHITECT_ASSESSMENT"]);
});

test("limit: none when the owner chooses none, and the owner's own number where one is set", async () => {
  const free = scripted(endless([["R-1"]], 8));
  unlimited(free.r);
  const u = free.r.create();
  assert.equal((await settle(free.r, u.id)).state, "AWAITING_OWNER_APPROVAL");
  assert.equal(of(free.asked, "CORRECTION").length, 8);
  const set = scripted(endless([["R-1"]]));
  set.r.engine.setExecutionPolicy(SYNTHETIC_OWNER, set.r.projectId, { maxCorrectionCycles: 7 });
  const s = set.r.create();
  assert.equal((await settle(set.r, s.id)).correctionCycle, 7);
  const recorded = scripted(endless([["R-1"]]), { config: { maxCorrectionCycles: 3 } });
  const c = recorded.r.create();
  assert.equal((await drive(recorded.r, c.id, "AWAITING_OWNER_APPROVAL")).correctionCycle, 3);
});

test("limit: an assignment made while there was none gets the default, not the number then stored for it", async () => {
  const { r } = scripted(endless([["R-1"]]));
  const a = r.create();
  for (const stored of [0, 2]) {
    r.db.prepare("UPDATE assignments SET max_correction_cycles=? WHERE project_id=? AND id=?").run(stored, r.projectId, a.id);
    assert.equal(r.engine.get(r.projectId, a.id)!.maxCorrectionCycles, 5);
  }
  assert.equal((await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).correctionCycle, 5);
  answer(r.engine, r.projectId, a.id);
  assert.equal(r.engine.get(r.projectId, a.id)!.maxCorrectionCycles, 6);
});

test("repeat: an unbroken rejection is told apart from one that had been resolved and came back", async () => {
  const stop = async (sets: string[][]) => {
    const { r } = scripted((req, nth) => (req.step === "ARCHITECT_ASSESSMENT" && nth < sets.length ? failing(req, sets[nth]!, `again ${nth}`) : undefined));
    const a = r.create();
    return (await drive(r, a.id, "AWAITING_OWNER_APPROVAL")).blockReason ?? "";
  };
  assert.match(await stop([["R-1"], ["R-1"], ["R-1"]]), /no progress: R-1 unmet on 3 candidates in a row\./);
  assert.match(await stop([["R-1"], ["R-2"], ["R-1", "R-2"], ["R-1"]]), /no progress: R-1 unmet again after having been resolved \(3 candidates in all\)\./);
});
