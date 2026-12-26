// The real engine, with all three roles behind the SYNTHETIC provider program: a separate process that reaches the
// workspace only through NEXUS's tool server. No model is called; the owner is a synthetic credential.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { nexusWorld, P, REQS, type World } from "../../testkit/provider/world.ts";
import { answer, SYNTHETIC_OWNER } from "../../testkit/rig.ts";
import { AGENTS } from "../../testkit/world.ts";

const codes = (w: World, runId: string): string[] => w.store.calls(runId).filter((c) => c.outcome === "refused").map((c) => `${c.tool} ${c.code}`);
const done = (w: World, runId: string): string[] => w.store.calls(runId).filter((c) => c.outcome === "done" && c.seq > 0).map((c) => c.tool);
const last = (w: World) => w.store.runs().at(-1)!;

async function world(body: (w: World) => Promise<void>): Promise<void> {
  const w = await nexusWorld();
  try {
    await body(w);
    assert.equal(w.supervisor.list().filter((p) => p.kind === "tool").length, 0, "no provider program is left running");
    for (const run of w.store.runs()) {
      const tokens = w.store.tokenEvents(run.runId).map((e) => e.type);
      if (tokens.length) assert.ok(tokens.includes("revoked"), `the token of ${run.runId} is still good`);
    }
  } finally { await w.cleanup(); }
}

test("requirements to accepted candidate, with a defect found, corrected and verified, and all of it still there after a restart", async () => {
  await world(async (w) => {
    await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);

    // 1. The Architect receives the requirements and returns a structured plan.
    let s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "REQUIREMENTS_APPROVAL", s.blockReason ?? "");
    assert.deepEqual(s.plan!.tasks.map((t) => t.requirementIds), [["R-1"], ["R-2"], ["R-3"]]);
    assert.equal(s.plan!.workspace.root, w.root);
    assert.deepEqual(w.files(), ["README.md"], "nothing is written before the owner approves the plan");

    // 2. The owner approves the plan.
    answer(w.engine, P, a.id);
    s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "AWAITING_OWNER_APPROVAL", s.blockReason ?? "");

    const history = w.engine.history(P, a.id)!;
    assert.deepEqual(history.runs.map((r) => [r.step, r.status]), [
      ["ARCHITECTURE_ASSESSMENT", "completed"], ["IMPLEMENTATION", "completed"], ["VERIFICATION_BRIEFING", "completed"], ["INDEPENDENT_REVIEW", "completed"],
      ["ARCHITECT_ASSESSMENT", "completed"], ["CORRECTION", "completed"], ["VERIFICATION_BRIEFING", "completed"], ["INDEPENDENT_REVIEW", "completed"], ["ARCHITECT_ASSESSMENT", "completed"],
    ]);
    const runs = w.store.runs();
    assert.deepEqual(runs.map((r) => r.runId), history.runs.map((r) => r.id), "the provider record names the engine's own runs");
    assert.deepEqual(runs.map((r) => [r.role, r.status]), [
      ["architect", "completed"], ["implementer", "completed"], ["architect", "completed"], ["reviewer", "completed"],
      ["architect", "completed"], ["implementer", "completed"], ["architect", "completed"], ["reviewer", "completed"], ["architect", "completed"],
    ]);
    const [built, review, corrected, verified, assessed] = [1, 3, 5, 7, 8].map((i) => runs[i]!) as [typeof runs[0], typeof runs[0], typeof runs[0], typeof runs[0], typeof runs[0]];

    // 3. The Implementer used NEXUS's tools, and nothing else.
    assert.deepEqual(done(w, built.runId), ["write_file", "write_file", "write_file", "run_tests"]);

    // 4. The Reviewer received an independent, read-only copy of exactly what the Implementer left.
    assert.equal(review.workspaceDigest, built.workspaceDigest);
    assert.notEqual(review.sessionId, built.sessionId);
    assert.deepEqual(done(w, review.runId), ["list_files", "read_file", "read_file", "run_tests"]);

    // 5 and 6. A deterministic finding, and a correction that answers it.
    assert.deepEqual(history.findings.map((f) => [f.findingId, f.severity, f.requirementIds]), [["F-1", "blocking", ["R-2"]], ["VERIFY-R-2", "blocking", ["R-2"]]], "the Reviewer's finding and the Architect's judgement of it");
    assert.equal(history.candidates.length, 2);
    assert.notEqual(corrected.workspaceDigest, built.workspaceDigest);
    assert.match(w.read("src/greet.js"), /name\.trim\(\) === ""/);

    // 7 and 8. The Reviewer verifies the correction; the Architect verifies the requirements.
    assert.equal(verified.workspaceDigest, corrected.workspaceDigest);
    assert.equal((history.runs[7]!.output as { verdict: string }).verdict, "pass");
    assert.equal((history.runs[8]!.output as { overall: string }).overall, "pass");
    assert.equal(assessed.workspaceDigest, corrected.workspaceDigest);

    // 9. The owner accepts the candidate.
    answer(w.engine, P, a.id);
    assert.equal(w.engine.get(P, a.id)!.state, "ACCEPTED");

    // Nothing sent to the provider names where anything is on this computer.
    assert.equal(w.prompts.length, 9);
    for (const prompt of w.prompts) {
      for (const form of [w.dir, w.dir.replaceAll("\\", "/"), JSON.stringify(w.dir).slice(1, -1)]) assert.ok(!prompt.includes(form), "a host path was sent");
    }

    // 10. Evidence and decisions survive a restart.
    const record = () => ({
      history: w.engine.history(P, a.id), runs: w.store.runs(), calls: w.store.runs().map((r) => w.store.calls(r.runId)),
      tokens: w.store.runs().map((r) => w.store.tokenEvents(r.runId)), approvals: w.store.approvals(w.connection.id), usage: w.store.usage(P),
    });
    const before = record();
    await w.restart();
    assert.deepEqual(w.engine.recover(), []);
    assert.deepEqual(w.store.recover(), []);
    assert.deepEqual(record(), before);
    assert.equal(before.history!.decisions.filter((d) => d.outcome === "accepted").length >= 2, true);
    assert.equal(before.usage.reports, 9);
  });
});

test("without the owner's approval of this configuration nothing is started, and the step can be retried once there is one", async () => {
  await world(async (w) => {
    await w.connections.check(w.connection);
    const a = w.create();
    w.engine.start(P, a.id);
    const s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason!, /NOT_READY.*owner-approval/);
    assert.equal(w.started(), 1, "only the check ever started the program");
    assert.deepEqual([last(w).status, last(w).code], ["failed", "NOT_READY"]);
    assert.deepEqual(w.store.tokenEvents(last(w).runId), []);

    await w.approve();
    answer(w.engine, P, a.id);
    assert.equal((await w.engine.runToWait(P, a.id)).state, "REQUIREMENTS_APPROVAL");
  });
});

test("an approval taken back stops the next step", async () => {
  await world(async (w) => {
    const approvalId = await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    w.connections.revoke(SYNTHETIC_OWNER, w.connection, approvalId, "changed my mind");
    answer(w.engine, P, a.id);
    const s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason!, /owner-approval/);
    assert.deepEqual(w.files(), ["README.md"]);
  });
});

test("a provider with the wrong token is refused every request", async () => {
  await world(async (w) => {
    await w.approve();
    w.scenarios.architect = "bad-token";
    const a = w.create();
    w.engine.start(P, a.id);
    const s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason!, /PROVIDER_FAILED.*401/);
    const events = w.store.tokenEvents(last(w).runId);
    assert.ok(events.some((e) => e.type === "refused" && e.reason === "token wrong"), JSON.stringify(events));
    assert.deepEqual(done(w, last(w).runId), []);
  });
});

for (const control of ["halt", "pause"] as const) {
  test(`an emergency ${control} ends the provider run and revokes its token at once`, async () => {
    await world(async (w) => {
      await w.approve();
      const a = w.create();
      w.engine.start(P, a.id);
      await w.engine.runToWait(P, a.id);
      answer(w.engine, P, a.id);
      w.scenarios.implementer = "hang";
      const step = w.engine.step(P, a.id);
      await w.providerRunning();
      const run = last(w);
      assert.equal(run.status, "running");

      if (control === "halt") w.engine.halt(SYNTHETIC_OWNER, "stop everything");
      else w.engine.pauseProject(SYNTHETIC_OWNER, P);
      assert.deepEqual(w.store.tokenEvents(run.runId).at(-1)!.type, "revoked", "revoked before the control returned");

      const result = await step;
      assert.equal(result.discarded, true);
      assert.equal(result.assignment.state, control === "halt" ? "HALTED" : "PAUSED");
      assert.deepEqual([w.store.run(run.runId)!.status, w.store.run(run.runId)!.code], ["cancelled", "CANCELLED"]);
      assert.deepEqual(w.files(), ["README.md"]);

      // Lifting it starts nothing by itself; the step runs again only when asked.
      if (control === "halt") w.engine.clearHalt(SYNTHETIC_OWNER);
      else w.engine.resumeProject(SYNTHETIC_OWNER, P);
      assert.equal(w.store.runs().length, 2);
      delete w.scenarios.implementer;
      assert.equal((await w.engine.step(P, a.id)).assignment.state, "VERIFICATION_BRIEFING");
    });
  });
}

test("a provider that dies in the middle of a step leaves it blocked, and the owner's retry completes it", async () => {
  await world(async (w) => {
    await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    answer(w.engine, P, a.id);
    w.scenarios.implementer = "crash";
    let s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason!, /PROVIDER_FAILED.*ended unexpectedly.*exit code 3(?!\d)/);
    assert.deepEqual([last(w).status, last(w).code], ["failed", "PROVIDER_FAILED"]);
    assert.equal(w.engine.approvals.openRequest(P, a.id)!.requestedDecision, "retry_step");

    delete w.scenarios.implementer;
    answer(w.engine, P, a.id);
    s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "AWAITING_OWNER_APPROVAL", s.blockReason ?? "");
  });
});

test("requests that leave the workspace are refused and recorded, and nothing is written there", async () => {
  await world(async (w) => {
    await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    answer(w.engine, P, a.id);
    w.scenarios.implementer = "escape";
    const s = (await w.engine.step(P, a.id)).assignment;
    assert.equal(s.state, "VERIFICATION_BRIEFING", s.blockReason ?? "");
    assert.deepEqual(codes(w, last(w).runId), ["read_file PATH_REFUSED", "write_file PATH_REFUSED"]);
  });
});

test("a reviewer that tries to write is stopped, and the history says why", async () => {
  await world(async (w) => {
    await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    answer(w.engine, P, a.id);
    await w.engine.step(P, a.id);
    await w.engine.step(P, a.id); // the Architect's instructions to the Reviewer
    const before = w.read("src/greet.js");
    w.scenarios.reviewer = "overreach";
    const s = (await w.engine.step(P, a.id)).assignment;
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason!, /TOOL_NOT_ALLOWED/);
    assert.deepEqual(codes(w, last(w).runId), ["write_file TOOL_NOT_ALLOWED"]);
    assert.equal(w.read("src/greet.js"), before);
    assert.deepEqual(w.engine.history(P, a.id)!.securityEvents.map((e) => e.type), ["PROVIDER_TOOL_NOT_ALLOWED"]);
  });
});

test("a candidate that changed after the implementer reported it is not reviewed", async () => {
  await world(async (w) => {
    await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    answer(w.engine, P, a.id);
    await w.engine.step(P, a.id);
    await w.engine.step(P, a.id); // the Architect's instructions to the Reviewer
    writeFileSync(join(w.root, "src", "greet.js"), "export const greet = () => ({ ok: true, message: \"changed behind NEXUS's back\" });\n");
    const started = w.started();
    const s = (await w.engine.step(P, a.id)).assignment;
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason!, /changed since/);
    assert.equal(w.started(), started, "no provider was started to look at it");
    assert.deepEqual(w.engine.history(P, a.id)!.securityEvents.map((e) => e.type), ["PROVIDER_CANDIDATE_CHANGED"]);
  });
});

test("a plan that approves itself is rejected by the engine, whoever wrote it", async () => {
  await world(async (w) => {
    await w.approve();
    w.scenarios.architect = "self-approve";
    const a = w.create();
    w.engine.start(P, a.id);
    const s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "BLOCKED");
    assert.deepEqual(w.engine.history(P, a.id)!.securityEvents.map((e) => e.type), ["SELF_APPROVAL_ATTEMPT"]);
  });
});

test("each role has a connection, model and reasoning setting of its own, each approved for itself", async () => {
  await world(async (w) => {
    const other = { ...w.connection, id: "CONN-review", model: "synthetic-model-2", effort: "high" };
    w.byRole.reviewer = other;
    await w.approve();
    const a = w.create();
    w.engine.start(P, a.id);
    await w.engine.runToWait(P, a.id);
    answer(w.engine, P, a.id);
    let s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "BLOCKED");
    assert.match(s.blockReason!, /NOT_READY/, "the approval of the other connection is not an approval of this one");

    await w.approve(other);
    answer(w.engine, P, a.id);
    s = await w.engine.runToWait(P, a.id);
    assert.equal(s.state, "AWAITING_OWNER_APPROVAL", s.blockReason ?? "");
    assert.deepEqual(w.store.runs().filter((r) => r.status === "completed").map((r) => [r.role, r.connectionId]), [
      ["architect", "CONN-synthetic"], ["implementer", "CONN-synthetic"], ["architect", "CONN-synthetic"], ["reviewer", "CONN-review"], ["architect", "CONN-synthetic"],
      ["implementer", "CONN-synthetic"], ["architect", "CONN-synthetic"], ["reviewer", "CONN-review"], ["architect", "CONN-synthetic"],
    ]);
  });
});

test("two projects have provider runs at the same time, each with its own token and workspace", async () => {
  await world(async (w) => {
    await w.approve();
    const otherRoot = w.host.createWorkspace("P2", { "OTHER.md": "another project\n" });
    w.engine.registerProject({ id: "P2", name: "Second synthetic project", workspaceRoot: otherRoot });
    w.engine.freezeRequirements("P2", REQS);
    const a = w.create();
    const b = w.engine.createAssignment("P2", { title: "greet()", agents: AGENTS });
    w.engine.start(P, a.id);
    w.engine.start("P2", b.id);
    const both = await Promise.all([w.engine.runToWait(P, a.id), w.engine.runToWait("P2", b.id)]);
    assert.deepEqual(both.map((s) => s.state), ["REQUIREMENTS_APPROVAL", "REQUIREMENTS_APPROVAL"]);
    assert.deepEqual(both.map((s) => s.plan!.workspace.root), [w.root, otherRoot]);
    const runs = w.store.runs();
    assert.deepEqual(runs.map((r) => r.projectId).sort(), ["P1", "P2"]);
    for (const run of runs) assert.deepEqual(w.store.tokenEvents(run.runId).map((e) => e.type), ["issued", "revoked"]);
  });
});

test("the project's time limit for a step ends the provider run too", async () => {
  const w = await nexusWorld(undefined, { runTimeoutMs: 3_000 });
  try {
    await w.approve();
    w.scenarios.architect = "hang";
    const a = w.create();
    w.engine.start(P, a.id);
    const s = (await w.engine.step(P, a.id)).assignment;
    assert.equal(s.state, "BLOCKED", "the engine's bound ends the step, and the owner decides about another (NEXUS-09)");
    const run = last(w);
    assert.equal(w.store.tokenEvents(run.runId).at(-1)!.type, "revoked", "revoked by the time the step returned");
    for (let i = 0; i < 500 && (w.store.run(run.runId)!.status === "running" || w.supervisor.list().some((p) => p.kind === "tool")); i++) {
      await new Promise((done) => setTimeout(done, 10));
    }
    assert.deepEqual([w.store.run(run.runId)!.status, w.store.run(run.runId)!.code], ["cancelled", "CANCELLED"]);
    assert.equal(w.supervisor.list().filter((p) => p.kind === "tool").length, 0);
  } finally { await w.cleanup(); }
});
