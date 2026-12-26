// NORMAL mode shows the persistent record as conversations. These tests build it from a real (simulated) engine record.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { activityFeed, conversationFor, friendlyError, headline, newlyCompleted, panelStatus, workSummary } from "../../ui/public/conversation.js";
import { buildAssignmentModel, buildOverview } from "../../src/ui/readmodel.ts";
import type { AssignmentModel, Role } from "../../src/ui/model.ts";
import type { DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

after(cleanupScratch);

const context = (env: DemoEnv) => ({ engine: env.engine, db: env.db, inFlight: new Set<string>(), confirmable: () => true });
const model = (env: DemoEnv, id: string, projectId = "DEMO-1"): AssignmentModel => {
  const m = buildAssignmentModel(context(env), projectId, id);
  assert.ok(m);
  return m;
};
const ROLES: Role[] = ["architect", "implementer", "reviewer"];
const kinds = (m: AssignmentModel, role: Role) => conversationFor(role, m, []).map((i) => `${i.kind}:${i.from}`);

function accept(env: DemoEnv, id: string): void {
  const req = env.engine.approvals.openRequest("DEMO-1", id)!;
  const binding = { requestId: req.id, projectId: "DEMO-1", assignmentId: id, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision };
  const r = env.engine.approvals.submitDecision(env.credential, { ...binding, verdict: "approve" });
  assert.equal(r.outcome, "awaiting_confirmation");
  if (r.outcome === "awaiting_confirmation") env.engine.approvals.confirmDecision(env.credential, { ...binding, token: r.confirmationToken });
}

test("a full cycle reads as three conversations with handovers between the roles, in order", async () => {
  const env = await demoEnv();
  const m = model(env, "A-2");
  assert.deepEqual(kinds(m, "implementer"), [
    "handover:architect", "agent:implementer", "handover:architect", "agent:implementer",
  ]);
  assert.deepEqual(kinds(m, "reviewer"), [
    "handover:implementer", "agent:reviewer", "handover:implementer", "agent:reviewer",
  ]);
  assert.deepEqual(kinds(m, "architect"), [
    // The plan, then for each candidate: the report in, the review brief out, the review in, the judgement.
    "handover:nexus", "agent:architect", "owner:owner",
    "handover:implementer", "agent:architect", "handover:reviewer", "agent:architect",
    "handover:implementer", "agent:architect", "handover:reviewer", "agent:architect", "system:nexus",
  ]);
  const review = conversationFor("reviewer", m, []);
  assert.match(review[1]!.text, /blocking/i);
  assert.match(review[1]!.text, /R-1/);
  assert.match(conversationFor("implementer", m, [])[2]!.title, /correct/i);
  assert.match(conversationFor("architect", m, []).at(-1)!.text, /waiting for you/i);
  for (const role of ROLES) {
    const items = conversationFor(role, m, []);
    assert.deepEqual(items.map((i) => i.at), [...items.map((i) => i.at)].sort(), `${role} is chronological`);
    assert.equal(new Set(items.map((i) => i.key)).size, items.length, `${role} keys are unique`);
    for (const i of items) assert.doesNotMatch(i.text, /\{"|nexus\.[a-z-]+\/1|sha256:|SESS-|RUN-/, `${role}: no raw documents or identifiers in NORMAL mode`);
  }
});

test("acceptance appears as the owner's message and a completion notice in every panel", async () => {
  const env = await demoEnv();
  const before = buildOverview(context(env));
  accept(env, "A-2");
  const m = model(env, "A-2");
  assert.ok(conversationFor("architect", m, []).some((i) => i.kind === "owner" && /accepted/i.test(i.text)));
  for (const role of ROLES) assert.ok(conversationFor(role, m, []).some((i) => i.kind === "system" && /complete/i.test(i.text)), role);
  assert.deepEqual(newlyCompleted(before, buildOverview(context(env))), [{ projectId: "DEMO-1", assignmentId: "A-2", title: "Exit codes" }]);
  assert.deepEqual(newlyCompleted(null, buildOverview(context(env))), [], "what was already complete at load is not announced");
});

test("panel status says who is working, who is waiting for the owner, and when everything is stopped", async () => {
  const env = await demoEnv();
  const waiting = model(env, "A-1");
  assert.equal(panelStatus("architect", waiting).label, "Waiting for you");
  assert.equal(panelStatus("implementer", waiting).label, "Idle");
  const ready = model(env, "A-3");
  env.engine.start("DEMO-1", "A-3");
  assert.equal(panelStatus("architect", ready).label, "Idle");
  assert.equal(panelStatus("architect", model(env, "A-3")).label, "Up next");
  const busy = buildAssignmentModel({ ...context(env), inFlight: new Set(["DEMO-1/A-3"]) }, "DEMO-1", "A-3")!;
  assert.deepEqual(panelStatus("architect", busy), { label: "Working", tone: "working", busy: true });
  env.engine.pause(env.credential, "DEMO-1", "A-3");
  assert.equal(panelStatus("architect", model(env, "A-3")).label, "Paused");
  env.engine.halt(env.credential, "test");
  for (const role of ROLES) assert.equal(panelStatus(role, model(env, "A-3")).label, "Halted");
  env.close();
});

test("the headline names what is happening and whether the owner is needed", async () => {
  const env = await demoEnv();
  assert.deepEqual(headline(model(env, "A-1")), { title: "Your decision is needed", detail: "Approve the requirements and the architect's plan.", tone: "waiting", holder: "owner" });
  assert.equal(headline(model(env, "A-2")).holder, "owner");
  assert.match(headline(model(env, "A-4")).title, /decision/i);
  assert.deepEqual([headline(model(env, "A-3")).title, headline(model(env, "A-3")).holder], ["Not started", null]);
  env.engine.start("DEMO-1", "A-3");
  assert.equal(headline(model(env, "A-3")).holder, "architect");
  assert.match(headline(model(env, "A-3")).title, /architect/i);
  env.engine.pause(env.credential, "DEMO-1", "A-3");
  assert.equal(headline(model(env, "A-3")).title, "Paused");
  env.engine.halt(env.credential, "test");
  assert.equal(headline(model(env, "A-3")).title, "Halted");
  env.close();
  const done = await demoEnv();
  accept(done, "A-2");
  assert.deepEqual([headline(model(done, "A-2")).title, headline(model(done, "A-2")).holder], ["Complete", null]);
  done.close();
});

test("the activity feed and work summary are plain sentences drawn from the record", async () => {
  const env = await demoEnv();
  const m = model(env, "A-2");
  const feed = activityFeed(m);
  assert.ok(feed.length >= 8);
  assert.deepEqual(feed.map((f) => f.at), [...feed.map((f) => f.at)].sort());
  const all = feed.map((f) => f.text).join("\n");
  assert.match(all, /Reviewer found 1 blocking issue/);
  assert.match(all, /You approved the requirements and the plan/);
  assert.doesNotMatch(all, /->|_|RUN-|REQ-|sha256/);
  assert.deepEqual(workSummary(m), [
    { label: "Implementation", value: "Candidate 2, 1 file changed" },
    { label: "Review", value: "Passed after 1 correction" },
    { label: "Verification", value: "3 of 3 requirements met" },
  ]);
  assert.deepEqual(workSummary(model(env, "A-3")), [
    { label: "Implementation", value: "Nothing yet" },
    { label: "Review", value: "Not reviewed yet" },
    { label: "Verification", value: "Not verified yet" },
  ]);
  env.close();
});

// NEXUS-07 review B, F3.
test("a halt given without signing in is not said to be the owner's", async () => {
  const env = await demoEnv();
  const m = model(env, "A-2");
  const halted = (actor: string) => activityFeed({ ...m, panels: { ...m.panels, control: { ...m.panels.control, transitions: [{ seq: 1, from: "REVIEW", to: "HALTED", event: "HALT", actor, reason: null, at: "2026-12-19T00:00:00.000Z" }] } } }).map((f) => f.text);
  assert.deepEqual(halted("owner:local-owner"), ["You halted all work."]);
  assert.deepEqual(halted("owner:halt-without-sign-in"), ["All work was halted without signing in."]);
  env.close();
});

test("notes typed by the owner stay demonstration messages: shown last, marked, and never a decision", async () => {
  const env = await demoEnv();
  const m = model(env, "A-1");
  const open = env.engine.approvals.openRequest("DEMO-1", "A-1")!;
  const items = conversationFor("architect", m, [{ role: "architect", at: "2999-01-01T00:00:00.000Z", text: "approve" }, { role: "reviewer", at: "2999-01-01T00:00:00.000Z", text: "other panel" }]);
  assert.equal(items.filter((i) => i.kind === "note").length, 1);
  assert.equal(items.at(-1)!.kind, "note");
  assert.equal(items.at(-1)!.title, "Not sent. Demonstration only.");
  assert.equal(env.engine.approvals.openRequest("DEMO-1", "A-1")?.status, open.status);
  assert.equal(env.engine.get("DEMO-1", "A-1")!.state, "REQUIREMENTS_APPROVAL");
  env.close();
});

test("hostile or missing agent output still produces a readable message, never an exception", async () => {
  const env = await demoEnv();
  const m = model(env, "A-2");
  for (const role of ROLES) for (const r of m.panels[role].runs) r.output = "not an object";
  for (const role of ROLES) assert.ok(conversationFor(role, m, []).length > 0);
  for (const role of ROLES) for (const r of m.panels[role].runs) r.output = null;
  for (const role of ROLES) assert.ok(conversationFor(role, m, []).length > 0);
  env.close();
});

test("refusals are explained in words, without codes or raw responses", () => {
  const e = (code: string, message = "internal detail") => friendlyError({ ok: false, error: { code, message } });
  assert.equal(e("HALTED"), "Everything is halted. Clear the halt first.");
  assert.equal(e("ILLEGAL_TRANSITION"), "That isn't possible in the assignment's current state.");
  assert.equal(e("RUN_IN_FLIGHT"), "An agent is already working on this assignment.");
  // Said the same way in both modes: an operational installation is not a demonstration (NEXUS-07, Stream H).
  assert.equal(e("GATE_CLOSED"), "Controls are disabled: NEXUS could not confirm that this is its own data folder. Restart NEXUS: if it will not start, it prints why.");
  assert.equal(e("SOMETHING_NEW", "a readable message"), "The request was refused: a readable message");
  assert.equal(friendlyError(null), "The request was refused.");
});
