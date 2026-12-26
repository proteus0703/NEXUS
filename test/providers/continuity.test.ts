// BO-4 and BO-1: what a role's provider conversation can still be relied on to know, and what is sent when it cannot. SYNTHETIC
// scripted providers; no model is called and no process is started.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { AgentRequest } from "../../src/agents.ts";
import { runAll } from "../../src/cleanup.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import type { ProviderRequest } from "../../src/providers/types.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { followUpTask, providerTask, sectionsOf } from "../../src/runner/task.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, started, type Step } from "./kit.ts";

const EVIDENCE = { observed: "e".repeat(400), log: "l".repeat(60_000) };
type Sent = ProviderRequest & { task: string };

async function rig(body: (run: (steps: Step[], evidence?: unknown) => Promise<{ answer: Awaited<ReturnType<ReturnType<typeof providerAgent>["run"]>>; sent: Sent | undefined }>) => Promise<void>): Promise<void> {
  const t = tempDir("cont-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  const store = new ProviderStore(join(t.dir, "providers.db"));
  try {
    const root = host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    let script: Step[] = [];
    let held: { id: string; told: string[] } | undefined;
    let refused: number | undefined;
    let n = 0;
    const agent = providerAgent({
      agentId: "A", role: "implementer", store, host, connection: () => connection(), connections: { facts: (c) => facts(c) },
      adapter: () => scripted(script),
      conversations: {
        held: () => held, keep: (_req, _as, id, _continued, told) => { held = { id, told }; }, forget: () => { held = undefined; },
        refused: () => refused, noteRefused: (_req, _as, chars) => { refused = chars; },
      },
    });
    await body(async (steps, evidence = EVIDENCE) => {
      let sent: Sent | undefined;
      script = [{ run: (r) => { sent = { ...r, task: r.resume === undefined ? r.prompt : r.followUp! }; } }, ...steps];
      const answer = await agent.run({
        runId: `RUN-${++n}`, sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 5, role: "implementer", step: "IMPLEMENTATION",
        context: { requirements: [], workspaceRoot: root, allowedPaths: ["src/"], evidence },
        input: { workspace: { root, allowedPaths: ["src/"] } },
      } as unknown as AgentRequest);
      return { answer, sent };
    });
  } finally { await runAll(() => host.close(), () => store.close(), t.cleanup); }
}

const begun = (conversation = "conversation-1", over: Record<string, unknown> = {}): Step => started({ conversation, ...over });
const full: Step = { type: "failed", blocked: true, reason: "Prompt is too long", limit: "context" };

test("a continued conversation is told what is new, and everything again after the program compacted it", async () => {
  await rig(async (run) => {
    await run([begun(), completed({})]);
    const second = await run([begun(), { type: "context", kind: "compaction" }, completed({})]);
    assert.equal(second.sent!.resume, "conversation-1");
    assert.ok(!second.sent!.task.includes("e".repeat(400)), "what was given earlier is not repeated");
    const third = await run([begun(), completed({})]);
    assert.equal(third.sent!.resume, "conversation-1", "the conversation is kept");
    assert.ok(third.sent!.task.includes("e".repeat(400)), "what it may have lost is given again");
  });
});

test("a conversation reported under another identity is kept, and given everything", async () => {
  await rig(async (run) => {
    await run([begun(), completed({})]);
    await run([begun("conversation-2", { diverted: true }), completed({})]);
    const third = await run([begun("conversation-2"), completed({})]);
    assert.equal(third.sent!.resume, "conversation-2");
    assert.ok(third.sent!.task.includes("e".repeat(400)));
  });
});

test("an exhausted conversation is set aside, and a new one is given the record", async () => {
  await rig(async (run) => {
    await run([begun(), completed({})]);
    const refusedRun = await run([begun(), full]);
    assert.equal(refusedRun.answer.status, "blocked");
    assert.equal(refusedRun.answer.limit, "context");
    assert.match(refusedRun.answer.reason!, /a retry begins a new one/);
    const next = await run([begun("conversation-3"), completed({})]);
    assert.equal(next.sent!.resume, undefined);
    assert.ok(next.sent!.task.includes("l".repeat(60_000)), "a follow-up that was refused says nothing of the size of a whole task");
  });
});

test("a whole task that was refused for its size is not sent again as it was", async () => {
  await rig(async (run) => {
    const first = await run([begun(), full]);
    const second = await run([begun(), completed({})]);
    assert.ok(second.sent!.task.length < first.sent!.task.length / 2 + 1);
    assert.match(second.sent!.task, /characters are left out here/);
    assert.ok(second.sent!.task.includes("e".repeat(100)));
  });
});

test("where nothing can be left out of a refused task, nothing is started", async () => {
  await rig(async (run) => {
    await run([begun(), full], { observed: "short" });
    const again = await run([begun(), completed({})], { observed: "short" });
    assert.equal(again.sent, undefined, "the provider was not called");
    assert.equal(again.answer.unattempted, true);
    assert.match(again.answer.reason!, /^CONTEXT_EXHAUSTED/);
  });
});

test("a usage limit before the program reports anything does not cost the conversation; an unexplained failure does", async () => {
  await rig(async (run) => {
    await run([begun(), completed({})]);
    await run([{ type: "failed", blocked: true, reason: "the usage limit has been reached", limit: "usage" }]);
    const kept = await run([{ type: "failed", blocked: false, reason: "something else" }]);
    assert.equal(kept.sent!.resume, "conversation-1");
    const fresh = await run([begun(), completed({})]);
    assert.equal(fresh.sent!.resume, undefined);
  });
});

test("a correction carries the approved plan, once, so that a conversation begun again has it", () => {
  const plan = { summary: "s".repeat(300), tasks: [{ id: "T-1", description: "d", requirementIds: ["R-1"] }], workspace: { root: "C:/w", allowedPaths: ["src/"] } };
  const ask = (step: string, input: unknown, context: Record<string, unknown>) => providerTask({ step, role: "implementer", runId: "R", sessionId: "S", projectId: "P", assignmentId: "A-1", maxTurns: 5, input, context: { requirements: [], allowedPaths: [], ...context } } as unknown as AgentRequest, true);
  const correction = ask("CORRECTION", { blockingFindings: [] }, { plan });
  assert.match(correction, /approvedPlan/);
  assert.ok(correction.includes("s".repeat(300)) && !correction.includes("C:/w"));
  const told = new Set(sectionsOf(ask("IMPLEMENTATION", plan, {})));
  assert.ok(!followUpTask(correction, told).includes("s".repeat(300)), "the conversation that implemented it is not told it again");
});
