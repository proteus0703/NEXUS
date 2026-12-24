// The same behavioural expectations, run against the existing SIMULATED adapters and against ClaudeCodeAdapter-over-a-fake,
// so that both satisfy the AgentAdapter contract in src/agents.ts. Nothing here starts a process.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentAdapter, AgentRequest, Role } from "../../src/agents.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { ClaudeCodeAdapter } from "../../src/adapters/claude-code/adapter.ts";
import { trialImplementerPolicy, trialReviewerPolicy } from "../../src/adapters/claude-code/policy.ts";
import { validate } from "../../src/schemas.ts";
import { FakeLauncher, exited, fromFixture, type Script } from "../../testkit/adapters/fake-process.ts";
import { architectRequest, CLI_SESSION, DISPOSABLE_ROOT, implementationRequest, reviewRequest } from "../../testkit/adapters/requests.ts";

const STATUSES = ["completed", "blocked", "failed"];
const claude = (role: "implementer" | "reviewer", script: Script): AgentAdapter => new ClaudeCodeAdapter({
  agentId: `claude-${role}`, role, launcher: new FakeLauncher([script]), ledger: { recordLaunch: () => undefined }, envSource: () => ({}), newSessionId: () => CLI_SESSION,
  policy: role === "implementer" ? trialImplementerPolicy(DISPOSABLE_ROOT) : trialReviewerPolicy(DISPOSABLE_ROOT),
});

interface Subject { name: string; make: () => AgentAdapter; role: Role }
const subjects: Subject[] = [
  { name: "simulated architect", role: "architect", make: () => new SimulatedArchitect("sim-a") },
  { name: "simulated implementer", role: "implementer", make: () => new SimulatedImplementer("sim-i") },
  { name: "simulated reviewer", role: "reviewer", make: () => new SimulatedReviewer("sim-r") },
  { name: "claude-code implementer (fake)", role: "implementer", make: () => claude("implementer", fromFixture("synthetic-implementer-completed.jsonl")) },
  { name: "claude-code reviewer (fake)", role: "reviewer", make: () => claude("reviewer", fromFixture("synthetic-reviewer-completed.jsonl")) },
];
const ownRequest = (role: Role): AgentRequest => (role === "implementer" ? implementationRequest() : role === "reviewer" ? reviewRequest() : architectRequest());
const otherRequest = (role: Role): AgentRequest => (role === "implementer" ? reviewRequest() : implementationRequest());

for (const s of subjects) {
  test(`contract: ${s.name} exposes identity and answers a request with a valid, serialisable AgentResponse`, async () => {
    const a = s.make();
    assert.ok(typeof a.agentId === "string" && a.agentId.length > 0);
    assert.equal(a.role, s.role);
    assert.ok(typeof a.kind === "string" && a.kind.length > 0);
    const req = ownRequest(s.role);
    const before = JSON.stringify(req);
    const res = await a.run(req);
    assert.ok(STATUSES.includes(res.status), String(res.status));
    assert.ok(Number.isInteger(res.turns) && res.turns >= 0);
    assert.ok(res.reason === undefined || typeof res.reason === "string");
    assert.equal(JSON.stringify(req), before, "the request is not mutated");
    assert.doesNotThrow(() => JSON.stringify(res), "the response can be stored as JSON");
    assert.equal(res.status, "completed");
    assert.notEqual(res.output, undefined, "a completed response carries output");
  });

  test(`contract: ${s.name} output validates against the NEXUS schema of its step`, async () => {
    const res = await s.make().run(ownRequest(s.role));
    const name = s.role === "implementer" ? "implementationReport" : s.role === "reviewer" ? "reviewFindings" : null;
    if (name === null) return; // the architect's documents are validated by the engine tests; the Claude adapter has no architect
    assert.equal(validate(name, res.output).ok, true);
  });

  test(`contract: ${s.name} reports a step it does not handle as a failed response, not an exception`, async () => {
    const res = await s.make().run(otherRequest(s.role));
    assert.equal(res.status, "failed");
    assert.ok(Number.isInteger(res.turns) && res.turns >= 0);
    assert.ok(typeof res.reason === "string" && res.reason.length > 0);
    assert.equal(res.output, undefined);
  });
}

test("contract: ClaudeCodeAdapter reports unexpected termination, malformed output and timeout-free failures as responses, never exceptions", async () => {
  const bad: Script[] = [
    { lines: [], exit: exited(143, "SIGTERM") }, { lines: ["garbage"], exit: exited(0) }, fromFixture("synthetic-error-max-turns.jsonl", exited(1)), fromFixture("synthetic-implementer-blocked.jsonl"),
  ];
  for (const script of bad) {
    const res = await claude("implementer", script).run(implementationRequest());
    assert.ok(STATUSES.includes(res.status));
    assert.ok(Number.isInteger(res.turns) && res.turns >= 0);
    assert.notEqual(res.status, "completed");
  }
});
