// Assignment requirements: kept apart from the project's, delivered to the roles, revised through the existing snapshots and approvals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig, answer, drive, SYNTHETIC_OWNER } from "../testkit/rig.ts";
import { AGENTS } from "../testkit/world.ts";
import { hasCode } from "../testkit/helpers.ts";
import { listTransitions } from "../src/assignments.ts";
import { providerTask } from "../src/runner/task.ts";
import { assignmentText, parseAssignmentText } from "../src/requirements.ts";
import type { AgentRequest } from "../src/agents.ts";

const TEXT = "Add a CSV export.\nIt writes one row for each contact.\n\nAcceptance: the tests cover an empty list.";

function setup() {
  const r = rig();
  const a = r.engine.createAssignment(r.projectId, { title: "CSV export", agents: AGENTS, requirements: parseAssignmentText(TEXT) });
  const snap = (id = a.id) => r.engine.registry.getSnapshot(r.projectId, r.engine.get(r.projectId, id)!.snapshotId)!;
  const revise = (text: string, title?: string) => r.engine.reviseRequirements(SYNTHETIC_OWNER, r.projectId, a.id, { requirements: parseAssignmentText(text), ...(title ? { title } : {}) });
  const state = () => r.engine.get(r.projectId, a.id)!.state;
  return { ...r, a, snap, revise, state };
}

test("an assignment's multiline text is kept whole, as requirements of its own beside the project's", () => {
  const { snap, a, engine, projectId, create } = setup();
  const reqs = snap().requirements;
  assert.deepEqual(reqs.map((q) => q.id), ["R-1", "R-2", "AR-1", "AR-2"]);
  assert.equal(assignmentText(reqs), TEXT);
  // Another assignment does not inherit them.
  const other = create("another");
  assert.deepEqual(engine.registry.getSnapshot(projectId, other.snapshotId)!.requirements.map((q) => q.id), ["R-1", "R-2"]);
  assert.notEqual(other.snapshotId, a.snapshotId);
});

test("the three roles are given both sets, told apart, and the plan must cover both", async () => {
  const s = setup();
  const seen: AgentRequest[] = [];
  for (const agent of [s.architect, s.implementer, s.reviewer]) {
    const run = agent.run.bind(agent);
    agent.run = (req) => { seen.push(req); return run(req); };
  }
  await drive(s, s.a.id, "AWAITING_OWNER_APPROVAL");
  for (const role of ["architect", "implementer", "reviewer"]) {
    const req = seen.find((x) => x.role === role)!;
    assert.deepEqual(req.context.requirements.map((q) => q.id), ["R-1", "R-2", "AR-1", "AR-2"], role);
    const task = JSON.parse(providerTask(req)) as { instructions: string; requirementSources: { project: string[]; assignment: string[] } };
    assert.deepEqual(task.requirementSources, { project: ["R-1", "R-2"], assignment: ["AR-1", "AR-2"] }, role);
    assert.match(task.instructions, /deliverables and acceptance criteria/);
  }
});

test("before execution an edit is free; the same text is no revision", () => {
  const s = setup();
  const was = s.engine.stopGeneration(s.projectId);
  assert.equal(s.revise(TEXT, "Renamed").revised, false);
  assert.equal(s.engine.get(s.projectId, s.a.id)!.title, "Renamed");
  assert.equal(s.snap().id, s.a.snapshotId);
  assert.equal(s.revise("Add a JSON export.").revised, true);
  assert.equal(assignmentText(s.snap().requirements), "Add a JSON export.");
  assert.equal(s.state(), "ASSIGNED");
  assert.equal(s.engine.stopGeneration(s.projectId), was, "nothing had been asked to run for it");
  assert.equal(assignmentText(s.engine.registry.getSnapshot(s.projectId, s.a.snapshotId)!.requirements), TEXT, "the earlier revision is as it was");
});

test("a material change after planning voids the plan, the approval and what was asked to run, and goes back to the Architect", async () => {
  const s = setup();
  await drive(s, s.a.id, "REQUIREMENTS_APPROVAL");
  const request = s.engine.approvals.openRequest(s.projectId, s.a.id)!;
  const was = s.engine.stopGeneration(s.projectId);
  s.revise("Add a JSON export.");
  const after = s.engine.get(s.projectId, s.a.id)!;
  assert.deepEqual([after.state, after.plan, after.currentCandidateId], ["ARCHITECTURE_ASSESSMENT", null, null]);
  assert.equal(s.engine.approvals.getRequest(request.id)!.status, "superseded");
  assert.notEqual(s.engine.stopGeneration(s.projectId), was);
  assert.match(listTransitions(s.db, s.projectId, s.a.id).at(-1)!.reason!, /P-1:S\d+ replaced by P-1:S\d+/);
  const planned = await s.engine.runToWait(s.projectId, s.a.id);
  assert.equal(planned.state, "REQUIREMENTS_APPROVAL");
  answer(s.engine, s.projectId, s.a.id);
});

test("with work already done the record of it stays, and every new plan has its attempts again", async () => {
  const s = setup();
  await drive(s, s.a.id, "AWAITING_OWNER_APPROVAL");
  const count = () => (s.db.prepare("SELECT count(*) c FROM candidates").get() as { c: number }).c;
  const made = count();
  for (let i = 0; i < 4; i += 1) {
    s.revise(`Change ${i}.`);
    assert.equal(s.state(), "ARCHITECTURE_ASSESSMENT");
    assert.equal((await s.engine.runToWait(s.projectId, s.a.id)).state, "REQUIREMENTS_APPROVAL", "not stopped by the attempts of the earlier plans");
  }
  assert.equal(count(), made);
});

test("while it runs it must be paused first; paused, it stays paused and returns to the Architect on resume", async () => {
  const s = setup();
  await drive(s, s.a.id, "REQUIREMENTS_APPROVAL");
  answer(s.engine, s.projectId, s.a.id);
  assert.equal(s.state(), "IMPLEMENTATION");
  assert.throws(() => s.revise("Other."), hasCode("PAUSE_FIRST"));
  s.engine.pause(SYNTHETIC_OWNER, s.projectId, s.a.id);
  s.revise("Other.");
  assert.equal(s.state(), "PAUSED");
  s.engine.resume(SYNTHETIC_OWNER, s.projectId, s.a.id);
  assert.equal(s.state(), "ARCHITECTURE_ASSESSMENT");
});

test("an accepted or rejected assignment cannot be changed, not even its title", async () => {
  const s = setup();
  await drive(s, s.a.id, "AWAITING_OWNER_APPROVAL");
  answer(s.engine, s.projectId, s.a.id);
  assert.equal(s.state(), "ACCEPTED");
  const before = s.engine.get(s.projectId, s.a.id)!;
  assert.throws(() => s.revise("Other."), hasCode("ASSIGNMENT_FINAL"));
  assert.throws(() => s.revise(TEXT, "New title"), hasCode("ASSIGNMENT_FINAL"));
  assert.deepEqual(s.engine.get(s.projectId, s.a.id), before);
});

test("the text is checked: empty, too long a paragraph, too many", () => {
  assert.throws(() => parseAssignmentText("  \n\n "), hasCode("INVALID_INPUT"));
  assert.throws(() => parseAssignmentText("x ".repeat(1100)), hasCode("INVALID_INPUT"));
  assert.throws(() => parseAssignmentText(Array.from({ length: 51 }, (_, i) => `p${i}`).join("\n\n")), hasCode("INVALID_INPUT"));
  assert.deepEqual(parseAssignmentText("One\r\ntwo\r\n\r\n\r\nthree").map((q) => q.text), ["One\ntwo", "three"]);
});
