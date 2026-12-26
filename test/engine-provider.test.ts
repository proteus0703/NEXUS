// What the engine does with what a provider-backed adapter tells it. SYNTHETIC adapters and owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentResponse } from "../src/agents.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { providerHooks, type ProviderService } from "../src/runner/service.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../src/simulated.ts";
import { writeJson } from "../src/workspace/config.ts";
import { answer } from "../testkit/rig.ts";
import { SyntheticAuthenticator } from "../testkit/synthetic.ts";
import { AGENTS, fixedClock, REQS } from "../testkit/world.ts";

async function implementing(response: AgentResponse | AgentAdapter["run"]) {
  const db = openDb(":memory:");
  const implementer: AgentAdapter = { agentId: AGENTS.implementer, role: "implementer", kind: "simulated", run: typeof response === "function" ? response : async () => response };
  const engine = new Engine({
    db, authenticator: new SyntheticAuthenticator(), now: fixedClock(),
    agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})],
  });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  engine.freezeRequirements("P-1", REQS);
  const a = engine.createAssignment("P-1", { title: "t", agents: AGENTS });
  engine.start("P-1", a.id);
  await engine.runToWait("P-1", a.id);
  answer(engine, "P-1", a.id);
  const after = await engine.runToWait("P-1", a.id);
  const history = engine.history("P-1", a.id)!;
  db.close();
  return { after, events: history.securityEvents, runs: history.runs };
}

// Review C recheck, N1.
test("a run that could not begin, and has a question for the owner, is not counted against the step", async () => {
  const db = openDb(":memory:");
  let questions = 3;
  const real = new SimulatedImplementer(AGENTS.implementer);
  const implementer: AgentAdapter = {
    agentId: AGENTS.implementer, role: "implementer", kind: "simulated",
    run: async (req) => questions-- > 0 ? { status: "blocked", turns: 0, reason: "UNSETTLED_CHANGES: keep them?", unattempted: true } : real.run(req),
  };
  const engine = new Engine({ db, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})] });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  engine.freezeRequirements("P-1", REQS);
  const a = engine.createAssignment("P-1", { title: "t", agents: AGENTS });
  engine.start("P-1", a.id);
  await engine.runToWait("P-1", a.id);
  answer(engine, "P-1", a.id);
  for (let i = 0; i < 3; i++) { // more than the two attempts a step has
    assert.equal((await engine.runToWait("P-1", a.id)).state, "BLOCKED", `question ${i + 1}`);
    assert.equal(engine.approvals.openRequest("P-1", a.id)!.requestedDecision, "retry_step");
    answer(engine, "P-1", a.id);
  }
  await engine.step("P-1", a.id);
  const history = engine.history("P-1", a.id)!;
  assert.equal(history.assignment.state, "VERIFICATION_BRIEFING", history.assignment.blockReason ?? "");
  assert.deepEqual(history.runs.filter((r) => r.step === "IMPLEMENTATION").map((r) => [r.status, r.attempt]), [["blocked", 1], ["blocked", 1], ["blocked", 1], ["completed", 1]]);
  db.close();
});

test("a violation an adapter reports with its outcome is kept as a security event", async () => {
  const r = await implementing({ status: "blocked", turns: 1, reason: "TOOL_NOT_ALLOWED: asked for run_script", security: "PROVIDER_TOOL_NOT_ALLOWED" });
  assert.equal(r.after.state, "BLOCKED");
  const [event, ...rest] = r.events;
  assert.equal(rest.length, 0);
  assert.equal(event!.type, "PROVIDER_TOOL_NOT_ALLOWED");
  const detail = event!.detail as Record<string, unknown>;
  assert.deepEqual([detail.role, detail.agentId, detail.reason], ["implementer", AGENTS.implementer, "TOOL_NOT_ALLOWED: asked for run_script"]);
  assert.match(String(detail.runId), /^RUN-/);
});

test("an outcome without one records none, and a malformed one is ignored", async () => {
  assert.equal((await implementing({ status: "blocked", turns: 1, reason: "r" })).events.length, 0);
  for (const security of ["lower_case", "PROVIDER_x", "CONTROL_REJECTED", "PROVIDER_".padEnd(80, "X"), 7]) {
    const r = await implementing({ status: "blocked", turns: 1, reason: "r", security } as unknown as AgentResponse);
    assert.equal(r.events.length, 0, String(security));
  }
});

test("what a run changed in the workspace is judged, whatever its report says", async () => {
  const honest = new SimulatedImplementer(AGENTS.implementer, {});
  const outside = await implementing(async (req) => ({ ...(await honest.run(req)), changed: ["src/a.ts", "README.md"] }));
  assert.equal(outside.after.state, "BLOCKED", outside.after.blockReason ?? "");
  assert.match(outside.after.blockReason!, /outside the authorised paths: README\.md/);
  assert.deepEqual(outside.events.map((x) => x.type), ["BOUNDARY_VIOLATION"]);
  assert.deepEqual((outside.events[0]!.detail as Record<string, unknown>).paths, ["README.md"]);

  const inside = await implementing(async (req) => ({ ...(await honest.run(req)), changed: ["src/a.ts", "test/a.test.ts"] }));
  assert.equal(inside.after.state, "AWAITING_OWNER_APPROVAL", inside.after.blockReason ?? "");
  assert.deepEqual(inside.events, []);
});

test("a run that was not completed records what it changed outside the plan too", async () => {
  const r = await implementing({ status: "blocked", turns: 1, reason: "PROVIDER_FAILED: gave up", changed: ["README.md"] });
  assert.equal(r.after.state, "BLOCKED");
  assert.deepEqual(r.events.map((x) => x.type), ["BOUNDARY_VIOLATION"]);
});

test("a provider implementer waits while another implementer run works in the project's workspace", async () => {
  const db = openDb(":memory:");
  const service = { blocker: () => null, heldBack: () => false, recordConfiguration: () => {}, store: { asked: () => false } } as unknown as ProviderService;
  const hooks = providerHooks(db, {}, service);
  const ask = () => hooks.admit!({ projectId: "P-1", assignmentId: "A-other", role: "implementer", step: "IMPLEMENTATION" });
  let during: unknown;
  const implementer: AgentAdapter = { agentId: AGENTS.implementer, role: "implementer", kind: "simulated", run: async () => { during = ask(); return { status: "blocked", turns: 0, reason: "enough" }; } };
  const engine = new Engine({ db, hooks, authenticator: new SyntheticAuthenticator(), now: fixedClock(), agents: [new SimulatedArchitect(AGENTS.architect, {}), implementer, new SimulatedReviewer(AGENTS.reviewer, {})] });
  engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/P-1" });
  engine.freezeRequirements("P-1", REQS);
  writeJson(db, "prov_role:P-1:implementer", "CONN-standin");
  const a = engine.createAssignment("P-1", { title: "t", agents: AGENTS });
  engine.start("P-1", a.id);
  await engine.runToWait("P-1", a.id);
  answer(engine, "P-1", a.id);
  await engine.step("P-1", a.id);
  assert.deepEqual(during, { ok: false, reason: "waiting for the other implementer run in this workspace", retryable: true });
  assert.deepEqual(ask(), { ok: true }, "and no longer once it has ended");
  db.close();
});

test("an output too deep to be written out again does not leave the engine's run unfinished", async () => {
  let output: unknown = [];
  for (let i = 0; i < 200_000; i++) output = [output];
  const r = await implementing({ status: "completed", turns: 1, output });
  assert.equal(r.after.state, "BLOCKED", r.after.blockReason ?? "");
  assert.deepEqual(r.runs.map((x) => x.status), ["completed", "invalid"]);
});

// Requirement B5: the one judgement that lets a run be repeated without the owner.
test("a run counts as never carried out only for a provider role that was never asked, or whose program never started", () => {
  const db = openDb(":memory:");
  const runs: Record<string, { code: string | null } | undefined> = {};
  const asked = new Set<string>();
  const service = { blocker: () => null, heldBack: () => false, store: { run: (id: string) => runs[id] ?? null, asked: (id: string) => asked.has(id) } } as unknown as ProviderService;
  const hooks = providerHooks(db, {}, service);
  const never = (runId: string, after: "interruption" | "refusal" = "interruption") => hooks.neverExecuted!({ projectId: "P-1", role: "implementer", runId }, after);
  assert.equal(never("RUN-a"), false, "a role on no provider connection is not judged");
  assert.equal(providerHooks(db, {}).neverExecuted!({ projectId: "P-1", role: "implementer", runId: "RUN-a" }, "interruption"), false, "nor anything without the providers");
  writeJson(db, "prov_role:P-1:implementer", "CONN-standin");
  assert.equal(never("RUN-a"), true, "cut off before the provider was asked");
  asked.add("RUN-b");
  runs["RUN-b"] = { code: null };
  assert.equal(never("RUN-b"), false, "asked: it may have run");
  for (const code of ["PROVIDER_FAILED", "TIMEOUT", "CANCELLED"]) {
    runs["RUN-b"] = { code };
    assert.equal(never("RUN-b"), false, code);
    assert.equal(never("RUN-b", "refusal"), false, code);
  }
  runs["RUN-b"] = { code: "START_REFUSED" };
  assert.equal(never("RUN-b"), true, "asked, but the program never started");
  assert.equal(never("RUN-b", "refusal"), true);
  assert.equal(never("RUN-a", "refusal"), false, "a refusal is retried only when it says the program did not start");
  db.close();
});
