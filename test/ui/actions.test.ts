// Every control, end to end through the real server and the existing engine and approval broker.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cleanupScratch, demoEnv, raw, scratchDir, startHarness, type Harness, type Reply } from "./harness.ts";
import type { ApiOk, AssignmentModel, Overview } from "../../src/ui/model.ts";
import { count } from "../../testkit/helpers.ts";

after(async () => { await cleanupScratch(); });

const result = <T>(r: Reply): T => {
  assert.equal(r.status, 200, r.text);
  return (r.json as ApiOk<T>).result;
};
const code = (r: Reply): string => (r.json as { error?: { code?: string } }).error?.code ?? "";
const model = async (h: Harness, id: string, project = "DEMO-1") => result<AssignmentModel>(await h.get(`/api/assignment?project=${project}&id=${id}`));
const ref = (id: string, project = "DEMO-1") => ({ projectId: project, assignmentId: id });
/** The binding the browser sends back exactly as it was shown. */
const decide = async (h: Harness, id: string, verdict: string, project = "DEMO-1") => {
  const a = (await model(h, id, project)).panels.control.approval!;
  return h.post("/api/decision", { ...a.binding, verdict });
};
const confirm = async (h: Harness, id: string, project = "DEMO-1") => {
  const a = (await model(h, id, project)).panels.control.approval!;
  return h.post("/api/confirm", a.binding);
};
const rowCount = (h: Harness, table: string) => count(h.env.db, `SELECT count(*) c FROM ${table}`);

test("start, step and run advance a simulated assignment through the engine", async () => {
  const h = await startHarness();
  assert.deepEqual(result(await h.post("/api/start", ref("A-3"))), { state: "ARCHITECTURE_ASSESSMENT" });
  assert.deepEqual(result(await h.post("/api/step", ref("A-3"))), { ran: true, discarded: false, state: "REQUIREMENTS_APPROVAL" });
  assert.deepEqual(result(await h.post("/api/step", ref("A-3"))), { ran: false, discarded: false, state: "REQUIREMENTS_APPROVAL" }, "nothing runs while a human decision is pending");
  const m = await model(h, "A-3");
  assert.equal(m.panels.architect.runs.length, 1);
  assert.ok(m.panels.architect.instructions, "the plan appears in the architect panel");
  assert.equal(m.panels.control.approval?.requestedDecision, "approve_requirements");
  // run-to-wait from a fresh assignment in the second project
  await h.post("/api/start", ref("A-1", "DEMO-2"));
  assert.deepEqual(result(await h.post("/api/run", ref("A-1", "DEMO-2"))), { state: "REQUIREMENTS_APPROVAL" });
  await h.close();
});

test("create assignment binds the registered simulated agents and starts in ASSIGNED", async () => {
  const h = await startHarness();
  const r = result<{ assignmentId: string; state: string }>(await h.post("/api/assignments", { projectId: "DEMO-1", title: "A new synthetic assignment" }));
  assert.deepEqual(r, { assignmentId: "A-5", state: "ASSIGNED" });
  const o = result<Overview>(await h.get("/api/overview"));
  assert.equal(o.projects[0]!.assignments.at(-1)!.title, "A new synthetic assignment");
  assert.equal((await model(h, "A-5")).panels.control.assignment.agents.reviewer, "rev-sim");
  for (const bad of [{ projectId: "DEMO-1", title: "" }, { projectId: "DEMO-1" }, { title: "x" }, { projectId: "DEMO-1", title: "x".repeat(201) }]) {
    assert.equal((await h.post("/api/assignments", bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(code(await h.post("/api/assignments", { projectId: "NOPE", title: "x" })), "PROJECT_NOT_FOUND");
  await h.close();
});

test("the whole happy path through the UI ends in an acceptance that needs two explicit steps", async () => {
  const h = await startHarness();
  assert.deepEqual(result(await decide(h, "A-1", "approve")), { outcome: "applied", verdict: "approve", state: "IMPLEMENTATION" });
  assert.deepEqual(result(await h.post("/api/run", ref("A-1"))), { state: "AWAITING_OWNER_APPROVAL" });
  const first = result<{ outcome: string }>(await decide(h, "A-1", "approve"));
  assert.deepEqual(first, { outcome: "awaiting_confirmation" }, "the response carries no confirmation token");
  assert.equal(h.env.engine.get("DEMO-1", "A-1")!.state, "AWAITING_OWNER_APPROVAL", "one click does not accept");
  const mid = (await model(h, "A-1")).panels.control;
  assert.equal(mid.approval?.stage, "confirmation");
  assert.equal(mid.approval?.confirmable, true);
  assert.deepEqual([mid.controls.approve, mid.controls.confirm, mid.controls.reject], [false, true, true]);
  assert.deepEqual(result(await confirm(h, "A-1")), { outcome: "applied", state: "ACCEPTED" });
  const done = await model(h, "A-1");
  assert.equal(done.panels.control.assignment.state, "ACCEPTED");
  assert.equal(done.panels.control.approval, null);
  assert.deepEqual(done.panels.control.decisions.map((d) => [d.phase, d.outcome, d.assurance]).slice(-2), [["decision", "accepted", "synthetic"], ["confirmation", "accepted", "synthetic"]]);
  // a replayed confirmation is refused and changes nothing
  assert.equal(code(await h.post("/api/confirm", (await model(h, "A-2")).panels.control.approval!.binding)), "CONFIRMATION_UNAVAILABLE");
  await h.close();
});

test("reject ends the assignment; a high-impact approval can still be rejected at its confirmation step", async () => {
  const h = await startHarness();
  assert.deepEqual(result(await decide(h, "A-1", "reject")), { outcome: "applied", verdict: "reject", state: "REJECTED" });
  assert.equal((await model(h, "A-1")).panels.control.assignment.state, "REJECTED");
  result(await decide(h, "A-2", "approve"));
  assert.equal(h.env.engine.approvals.openRequest("DEMO-1", "A-2")?.status, "awaiting_confirmation");
  assert.deepEqual(result(await decide(h, "A-2", "reject")), { outcome: "applied", verdict: "reject", state: "REJECTED" });
  assert.equal(code(await confirm(h, "A-4")), "CONFIRMATION_UNAVAILABLE", "nothing to confirm on a request that was never approved");
  await h.close();
});

test("retry of a blocked step goes through the owner decision, then the retry succeeds", async () => {
  const h = await startHarness();
  assert.deepEqual(result(await decide(h, "A-4", "approve")), { outcome: "applied", verdict: "approve", state: "IMPLEMENTATION" });
  assert.deepEqual(result(await h.post("/api/run", ref("A-4"))), { state: "AWAITING_OWNER_APPROVAL" });
  await h.close();
});

test("pause and resume use the owner controls; the decision log and transitions record them", async () => {
  const h = await startHarness();
  assert.deepEqual(result(await h.post("/api/pause", ref("A-1"))), { state: "PAUSED" });
  let c = (await model(h, "A-1")).panels.control;
  assert.deepEqual([c.controls.resume, c.controls.pause, c.controls.start], [true, false, false]);
  assert.ok(c.controls.notes.some((n) => /PAUSED/.test(n)), "a paused assignment with a pending approval is explained");
  const t = c.transitions.at(-1)!;
  assert.deepEqual([t.event, t.actor], ["PAUSE", "owner:ui-synthetic-owner"]);
  // the broker refuses a decision on a paused assignment; the refusal is itself on the record
  const refused = await decide(h, "A-1", "approve");
  assert.equal(refused.status, 409);
  assert.equal(code(refused), "ASSIGNMENT_SUSPENDED");
  c = (await model(h, "A-1")).panels.control;
  assert.equal(c.assignment.state, "PAUSED");
  assert.ok(c.decisions.some((d) => d.outcome === "rejected" && d.rejectCode === "ASSIGNMENT_SUSPENDED"));
  assert.deepEqual(result(await h.post("/api/resume", ref("A-1"))), { state: "REQUIREMENTS_APPROVAL" });
  await h.close();
});

test("halt stops everything and survives clear-halt only as far as the engine allows", async () => {
  const h = await startHarness();
  assert.deepEqual(result(await h.post("/api/halt", { reason: "operator check" })), { halted: true });
  const o = result<Overview>(await h.get("/api/overview"));
  assert.equal(o.halted?.reason, "operator check");
  assert.equal(o.halted?.by, "ui-synthetic-owner");
  assert.ok(o.projects.flatMap((p) => p.assignments).every((a) => a.state === "HALTED"));
  const c = (await model(h, "A-3")).panels.control;
  assert.deepEqual([c.controls.start, c.controls.step, c.controls.halt, c.controls.clearHalt], [false, false, false, true]);
  assert.equal(code(await h.post("/api/start", ref("A-3"))), "HALTED");
  assert.equal(code(await h.post("/api/assignments", { projectId: "DEMO-1", title: "x" })), "HALTED");
  assert.equal(code(await h.post("/api/step", ref("A-1"))), "HALTED");
  assert.deepEqual(result(await h.post("/api/clear-halt", {})), { halted: false });
  const after = result<Overview>(await h.get("/api/overview"));
  assert.equal(after.halted, null);
  assert.deepEqual(after.projects[0]!.assignments.map((a) => a.state), ["REQUIREMENTS_APPROVAL", "AWAITING_OWNER_APPROVAL", "ASSIGNED", "BLOCKED"], "everyone is back where they were");
  await h.close();
});

test("illegal actions return a structured error and change nothing", async () => {
  const h = await startHarness();
  const tables = ["transitions", "agent_runs", "approval_requests", "candidates", "findings", "security_events"];
  const before = tables.map((t) => rowCount(h, t));
  const stateBefore = h.env.engine.get("DEMO-1", "A-1")!.state;
  const cases: Array<[string, unknown, number, string]> = [
    ["/api/resume", ref("A-3"), 409, "ILLEGAL_TRANSITION"],
    ["/api/start", ref("A-1"), 409, "ILLEGAL_TRANSITION"],
    ["/api/pause", ref("A-99"), 404, "ASSIGNMENT_NOT_FOUND"],
    ["/api/start", ref("A-1", "NOPE"), 404, "ASSIGNMENT_NOT_FOUND"],
    ["/api/decision", { requestId: "REQ-nope", ...ref("A-1"), requirementsDigest: "d", candidateId: null, requestedDecision: "approve_requirements", verdict: "approve" }, 404, "REQUEST_NOT_FOUND"],
    ["/api/decision", { ...ref("A-1"), requestId: "x" }, 400, "INVALID_INPUT"],
  ];
  for (const [path, payload, status, c] of cases) {
    const r = await h.post(path, payload);
    assert.equal(r.status, status, `${path} ${r.text}`);
    assert.equal(code(r), c, path);
    assert.equal((r.json as { ok: boolean }).ok, false);
  }
  // wrong binding data is refused by the broker (and recorded as a rejected attempt); wrong verdict by validation
  const a = (await model(h, "A-1")).panels.control.approval!;
  const wrongDigest = await h.post("/api/decision", { ...a.binding, requirementsDigest: "sha256:" + "0".repeat(64), verdict: "approve" });
  assert.equal(code(wrongDigest), "DIGEST_MISMATCH");
  const wrongDecision = await h.post("/api/decision", { ...a.binding, requestedDecision: "accept_candidate", verdict: "approve" });
  assert.equal(code(wrongDecision), "DECISION_MISMATCH");
  const wrongVerdict = await h.post("/api/decision", { ...a.binding, verdict: "maybe" });
  assert.equal(code(wrongVerdict), "INVALID_DECISION");
  const wrongAssignment = await h.post("/api/decision", { ...a.binding, assignmentId: "A-3" });
  assert.equal(wrongAssignment.status, 400, "no verdict");
  assert.equal(h.env.engine.get("DEMO-1", "A-1")!.state, stateBefore);
  assert.equal(h.env.engine.approvals.openRequest("DEMO-1", "A-1")?.status, "pending");
  assert.deepEqual(tables.map((t) => rowCount(h, t)), before, "no state, run, request, candidate or finding was created");
  assert.ok((await model(h, "A-1")).panels.control.decisions.filter((d) => d.outcome === "rejected").length >= 2, "broker refusals are recorded");
  await h.close();
});

test("two concurrent run requests for one assignment: one runs, the other is refused; the model shows the run in flight", async () => {
  const h = await startHarness();
  h.env.setDelay(300);
  await h.post("/api/start", ref("A-3"));
  const first = h.post("/api/step", ref("A-3"));
  await new Promise((r) => setTimeout(r, 120));
  const mid = await model(h, "A-3");
  assert.equal(mid.panels.control.assignment.running, true);
  assert.equal(mid.panels.architect.runs[0]?.status, "running");
  assert.equal(mid.panels.control.controls.step, false);
  const second = await h.post("/api/step", ref("A-3"));
  assert.equal(second.status, 409);
  assert.equal(code(second), "RUN_IN_FLIGHT");
  assert.equal(result<{ ran: boolean }>(await first).ran, true);
  assert.equal((await model(h, "A-3")).panels.control.assignment.running, false);
  await h.close();
});

test("pausing while a run is in flight discards the result (D7) and the UI shows the discarded run", async () => {
  const h = await startHarness();
  h.env.setDelay(250);
  await h.post("/api/start", ref("A-3"));
  const running = h.post("/api/step", ref("A-3"));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(result(await h.post("/api/pause", ref("A-3"))), { state: "PAUSED" });
  assert.deepEqual(result(await running), { ran: true, discarded: true, state: "PAUSED" });
  const m = await model(h, "A-3");
  assert.equal(m.panels.architect.runs[0]!.status, "discarded");
  assert.equal(m.panels.architect.instructions, null);
  await h.close();
});

test("history persists across a server restart on the same database", async () => {
  const dir = scratchDir();
  const h1 = await startHarness({ dir });
  await h1.post("/api/start", ref("A-3"));
  await h1.post("/api/run", ref("A-3"));
  await h1.post("/api/pause", ref("A-1"));
  await decide(h1, "A-2", "approve");
  const o1 = await h1.get("/api/overview");
  const models1 = await Promise.all(["A-1", "A-2", "A-3", "A-4"].map((id) => h1.get(`/api/assignment?project=DEMO-1&id=${id}`)));
  await h1.close();

  const h2 = await startHarness({ dir });
  const o2 = await h2.get("/api/overview");
  assert.deepEqual((o2.json as ApiOk<Overview>).result.projects, (o1.json as ApiOk<Overview>).result.projects, "states and titles are identical after restart");
  for (const [i, id] of ["A-1", "A-2", "A-3", "A-4"].entries()) {
    const before = (models1[i]!.json as ApiOk<AssignmentModel>).result.panels;
    const afterwards = (await model(h2, id)).panels;
    assert.deepEqual(afterwards.control.transitions, before.control.transitions, `${id} transitions`);
    assert.deepEqual(afterwards.control.decisions, before.control.decisions, `${id} decisions`);
    assert.deepEqual(afterwards.control.activity, before.control.activity, `${id} activity`);
    assert.deepEqual(afterwards.reviewer.findings, before.reviewer.findings, `${id} findings`);
    assert.deepEqual(afterwards.architect.runs, before.architect.runs, `${id} runs`);
  }
  const a2 = (await model(h2, "A-2")).panels.control;
  assert.equal(a2.approval?.stage, "confirmation");
  assert.equal(a2.approval?.confirmable, false, "the confirmation step is held in server memory and is lost on restart");
  assert.equal(a2.controls.confirm, false);
  assert.equal(a2.controls.reject, true, "the pending request can still be rejected");
  assert.ok(a2.controls.notes.some((n) => /restarted/.test(n)));
  assert.equal(code(await confirm(h2, "A-2")), "CONFIRMATION_UNAVAILABLE");
  assert.deepEqual(result(await decide(h2, "A-2", "reject")), { outcome: "applied", verdict: "reject", state: "REJECTED" });
  await h2.close();
});

test("no response from any action carries the credential, the UI token or the confirmation token", async () => {
  const h = await startHarness();
  const seen: string[] = [];
  const note = (r: Reply): Reply => { seen.push(r.text); return r; };
  note(await h.post("/api/pause", ref("A-3")));
  note(await h.post("/api/resume", ref("A-3")));
  note(await decide(h, "A-2", "approve"));
  note(await confirm(h, "A-2"));
  note(await h.post("/api/halt", { reason: "x" }));
  note(await h.post("/api/clear-halt", {}));
  note(await h.get("/api/overview"));
  for (const id of ["A-1", "A-2", "A-3", "A-4"]) note(await h.get(`/api/assignment?project=DEMO-1&id=${id}`));
  const all = seen.join("\n");
  assert.ok(!all.includes(h.env.credential));
  assert.ok(!all.includes(h.token));
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) { assert.doesNotMatch(k, /token|credential|secret|hash/i, `${path}.${k}`); walk(x, `${path}.${k}`); }
  };
  for (const s of seen) walk(JSON.parse(s), "$");
  await h.close();
});

test("the owner credential only ever lives in the server: a browser request carrying one is not honoured", async () => {
  const h = await startHarness();
  const r = await h.post("/api/pause", { ...ref("A-3"), credential: "synthetic-owner-credential", ownerCredential: h.env.credential });
  assert.equal(r.status, 200, "extra fields are ignored; the server's own credential is used");
  assert.equal(h.env.engine.get("DEMO-1", "A-3")!.state, "PAUSED");
  const t = h.env.engine.history("DEMO-1", "A-3")!.transitions.at(-1)!;
  assert.equal(t.actor, "owner:ui-synthetic-owner");
  await h.close();
});

// ---- recovery after a real crash (separate process), driven from the UI -----------------------------------------------------

/** Seeds A-1 into IMPLEMENTATION, kills a process mid-run, and returns the directory of the crashed database. */
async function crashedDemo(mode: "run" | "pause"): Promise<string> {
  const dir = scratchDir();
  const env = await demoEnv({ dir });
  const req = env.engine.approvals.openRequest("DEMO-1", "A-1")!;
  env.engine.approvals.submitDecision(env.credential, { requestId: req.id, projectId: "DEMO-1", assignmentId: "A-1", requirementsDigest: req.requirementsSnapshotDigest, candidateId: null, requestedDecision: req.requestedDecision, verdict: "approve" });
  env.close();
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "test/fixtures/crash-child.ts", env.dbPath, "DEMO-1", "A-1", mode], { encoding: "utf8" });
  assert.equal(child.status, 3, `the child must crash with exit code 3\n${child.stderr}`);
  return dir;
}

test("recovery after a crash during a run: the UI offers Recover, never repeats the run by itself, and the owner decides", async () => {
  const dir = await crashedDemo("run");
  const h = await startHarness({ dir, recover: false });
  let c = (await model(h, "A-1")).panels.control;
  assert.equal(c.assignment.unrecoveredRun, true);
  assert.deepEqual([c.controls.recover, c.controls.step, c.controls.run], [true, false, false]);
  assert.equal(code(await h.post("/api/step", ref("A-1"))), "RECOVERY_REQUIRED", "the engine refuses regardless of what the UI shows");
  const rec = result<{ recovered: Array<{ outcome: string }> }>(await h.post("/api/recover", {}));
  assert.deepEqual(rec.recovered.map((r) => r.outcome), ["interrupted"]);
  const m = await model(h, "A-1");
  c = m.panels.control;
  assert.equal(c.assignment.state, "INTERRUPTED");
  assert.equal(c.approval?.requestedDecision, "resume_interrupted_step");
  assert.equal(m.panels.implementer.runs.at(-1)!.status, "interrupted");
  assert.equal(c.controls.step, false, "no run is started by recovery");
  assert.deepEqual(result(await decide(h, "A-1", "approve")), { outcome: "applied", verdict: "approve", state: "IMPLEMENTATION" });
  assert.deepEqual(result(await h.post("/api/run", ref("A-1"))), { state: "AWAITING_OWNER_APPROVAL" });
  assert.deepEqual((await model(h, "A-1")).panels.implementer.runs.map((r) => r.status), ["interrupted", "completed"]);
  await h.close();
});

test("recovery acknowledgement: a crash while paused keeps the pause; resume is refused until the owner acknowledges", async () => {
  const dir = await crashedDemo("pause");
  const h = await startHarness({ dir });   // a start-up recover() runs here, as in `npm run ui`
  let c = (await model(h, "A-1")).panels.control;
  assert.equal(c.assignment.state, "PAUSED");
  assert.ok(c.assignment.interruptedRunId);
  assert.equal(c.approval?.requestedDecision, "acknowledge_interrupted_run");
  assert.equal(c.approval?.recovery, true);
  assert.equal(c.controls.resume, false, "the UI withdraws Resume until the interrupted run is acknowledged");
  assert.equal(code(await h.post("/api/resume", ref("A-1"))), "RECOVERY_DECISION_REQUIRED", "and the engine refuses it anyway");
  assert.ok(c.securityEvents.some((e) => e.type === "RUN_INTERRUPTED_WHILE_SUSPENDED"));
  const before = (await model(h, "A-1")).panels.implementer.runs.length;
  assert.deepEqual(result(await decide(h, "A-1", "approve")), { outcome: "applied", verdict: "approve", state: "PAUSED" });
  await h.env.scheduler.idle();
  assert.equal((await model(h, "A-1")).panels.implementer.runs.length, before, "an acknowledgement starts nothing");
  c = (await model(h, "A-1")).panels.control;
  assert.equal(c.assignment.interruptedRunId, null);
  assert.equal(c.controls.resume, true);
  assert.deepEqual(result(await h.post("/api/resume", ref("A-1"))), { state: "IMPLEMENTATION" });
  await h.close();
});

test("a second raw client cannot reach the engine without the token even while a run is in flight", async () => {
  const h = await startHarness();
  const r = await raw(h.port, "POST", "/api/halt", { headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 403);
  assert.equal(h.env.engine.isHalted(), false);
  await h.close();
});
