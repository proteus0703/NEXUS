// The showcase demonstration (NEXUS-04): readable sample conversations and one assignment at each stage worth reviewing.
// Every agent is still simulated, and the sample text says so.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { checkGate } from "../../src/ui/gate.ts";
import { conversationFor } from "../../ui/public/conversation.js";
import { parseMarkdown } from "../../ui/public/markdown.js";
import { buildAssignmentModel, buildOverview } from "../../src/ui/readmodel.ts";
import { cleanupScratch, scratchDir } from "./harness.ts";
import { rmSync } from "node:fs";
import { readJson } from "../../src/workspace/config.ts";

const opened: DemoEnv[] = [];
const dirs: string[] = [];
async function showcase(dir = scratchDir(), delayMs = 0): Promise<DemoEnv> {
  dirs.push(dir);
  const env = await createDemoEnv({ dir, delayMs, showcase: true });
  opened.push(env);
  return env;
}
after(async () => {
  for (const e of opened) { try { e.close(); } catch { /* already closed */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await cleanupScratch();
});

const model = (env: DemoEnv, id: string) => buildAssignmentModel({ engine: env.engine, db: env.db, inFlight: new Set(), confirmable: () => false }, "DEMO-1", id)!;

test("the showcase holds every situation the owner asked to see, using simulated agents only", async () => {
  const env = await showcase();
  assert.deepEqual(env.engine.listAssignments("DEMO-1").map((a) => [a.title, a.state]), [
    ["Greeting output", "REQUIREMENTS_APPROVAL"],
    ["Exit codes", "AWAITING_OWNER_APPROVAL"],
    ["Empty-name handling", "ASSIGNED"],
    ["Argument parsing", "BLOCKED"],
    ["Farewell message", "ACCEPTED"],
    ["Help text", "IMPLEMENTATION"],
  ]);
  assert.deepEqual(checkGate(env.engine, env.db), { ok: true, reasons: [] });
  assert.ok(env.engine.agentKinds().every((k) => k.kind === "simulated"));
  const corrected = env.engine.history("DEMO-1", "A-2")!;
  assert.ok(corrected.runs.some((r) => r.step === "CORRECTION" && r.status === "completed"));
  assert.ok(corrected.findings.some((f) => f.severity === "blocking" && f.requirementIds.includes("R-3")));
  assert.ok(env.engine.history("DEMO-1", "A-5")!.decisions.every((d) => d.assurance === "synthetic"));
});

test("sample conversations are readable, show code, and say that they are simulated samples", async () => {
  const env = await showcase();
  const replies = conversationFor("implementer", model(env, "A-2"), []).filter((i) => i.kind === "agent");
  assert.equal(replies.length, 2);
  for (const r of replies) {
    assert.ok(parseMarkdown(r.text).some((b) => b.type === "code"), "a code block");
    assert.match(r.text, /simulated/i);
    assert.match(r.text, /no file was written/i);
    assert.doesNotMatch(r.text, /tests? pass|all tests|verified/i, "a sample must not claim verification");
  }
  assert.match(conversationFor("reviewer", model(env, "A-2"), []).map((i) => i.text).join("\n"), /only spaces/);
  assert.match(conversationFor("architect", model(env, "A-2"), []).find((i) => i.kind === "agent")!.text, /Exit codes/);
});

test("an assignment the owner creates in the showcase runs through the same simulated workflow", async () => {
  const env = await showcase();
  const a = env.engine.createAssignment("DEMO-2", { title: "Sorting", agents: { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" } });
  env.engine.start("DEMO-2", a.id);
  assert.equal((await env.engine.runToWait("DEMO-2", a.id)).state, "REQUIREMENTS_APPROVAL");
  const req = env.engine.approvals.openRequest("DEMO-2", a.id)!;
  env.engine.approvals.submitDecision(env.credential, { requestId: req.id, projectId: "DEMO-2", assignmentId: a.id, requirementsDigest: req.requirementsSnapshotDigest, candidateId: null, requestedDecision: req.requestedDecision, verdict: "approve" });
  assert.equal((await env.engine.runToWait("DEMO-2", a.id)).state, "AWAITING_OWNER_APPROVAL");
});

test("reopening the showcase keeps the record and does not seed it twice", async () => {
  const dir = scratchDir();
  const first = await showcase(dir);
  first.close();
  const again = await showcase(dir);
  assert.equal(again.seeded, false);
  assert.equal(again.engine.listAssignments("DEMO-1").length, 6);
});

const overviewOf = (env: DemoEnv) => buildOverview({ engine: env.engine, db: env.db, inFlight: env.scheduler.inFlight, confirmable: () => false });
const statuses = (env: DemoEnv) => overviewOf(env).projects.map((p) => [p.name, p.status]);

test("the showcase has projects waiting, ready, under review, paused and completed, each with its own team", async () => {
  const env = await showcase();
  assert.deepEqual(statuses(env), [
    ["Greeting tool", "waiting"], ["Report formatter", "idle"], ["Search service", "reviewing"], ["Config loader", "paused"], ["Log rotation", "completed"],
  ]);
  const teams = overviewOf(env).projects.map((p) => [p.team.architect.providerName, p.team.implementer.providerName, p.team.reviewer.providerName]);
  assert.deepEqual(teams[3], ["Ollama", "Ollama", "Ollama"]);
  assert.ok(new Set(teams.map((t) => t.join())).size >= 4, "the projects are configured differently");
  assert.ok(overviewOf(env).projects.every((p) => Object.values(p.team).every((r) => r.problem === null)));
  // Nobody made a decision in a demonstration, so none of its teams may hold anything that would need one (D9).
  assert.ok(overviewOf(env).projects.every((p) => Object.values(p.team).every((r) => r.cost === null)), "nothing chargeable is seeded");
});

test("demonstration activity runs two projects at once and stops at their decisions", async () => {
  const env = await showcase();
  assert.deepEqual(env.startActivity(), ["DEMO-2/A-1", "DEMO-3/A-1"]);
  await env.scheduler.idle();
  assert.deepEqual([env.engine.get("DEMO-2", "A-1")!.state, env.engine.get("DEMO-3", "A-1")!.state], ["AWAITING_OWNER_APPROVAL", "AWAITING_OWNER_APPROVAL"]);
  assert.deepEqual(env.startActivity(), [], "nothing is started twice and no decision is answered");
});

test("slow demonstration runs are visibly in flight and end as soon as their project is paused", { timeout: 15_000 }, async () => {
  const env = await showcase(scratchDir(), 5);
  env.startActivity();
  assert.deepEqual(statuses(env).slice(1, 3), [["Report formatter", "running"], ["Search service", "reviewing"]]);
  env.engine.pauseProject(env.credential, "DEMO-2");
  env.engine.pauseProject(env.credential, "DEMO-3");
  await env.scheduler.idle();
  assert.deepEqual(statuses(env).slice(1, 3), [["Report formatter", "paused"], ["Search service", "paused"]]);
});

test("demonstration work never appears to think longer than its project allows a run to take", async () => {
  const env = await showcase();
  const planned = readJson<Array<{ projectId: string; thinkMs: number }>>(env.db, "ws_demo_activity")!;
  assert.equal(planned.length, 2);
  for (const a of planned) assert.ok(a.thinkMs * 2 <= env.engine.registry.requireProject(a.projectId).config.runTimeoutMs!, `${a.projectId} would time out`);
});
