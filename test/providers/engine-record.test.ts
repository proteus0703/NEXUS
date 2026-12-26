// NEXUS-08: the provider's side of what must survive an interruption (see the record of work, violations and ends that
// did not happen), the engine's time limit, and refusals that must not count as attempts. SYNTHETIC: the provider is
// NEXUS's own stand-in program or a script of this test; no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentRequest, AgentResponse } from "../../src/agents.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import { superviseRun, type SuperviseOptions } from "../../src/providers/supervise.ts";
import type { ProviderContext, RunRecorder } from "../../src/runner/engine-context.ts";
import { providerHooks, type ProviderService } from "../../src/runner/service.ts";
import { runAll } from "../../src/cleanup.ts";
import { join } from "node:path";
import { CONNECTION, nexusWorld, P, REQS, type World } from "../../testkit/provider/world.ts";
import { SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { AGENTS } from "../../testkit/world.ts";
import { answer } from "../../testkit/rig.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, sink, started, type Step } from "./kit.ts";

type Told = [what: string, value: unknown, runStatus: string];

/** Gives every request a recorder, as the engine of NEXUS-08 does, and keeps what each run told it and answered. */
function listen(w: World, extra: Partial<ProviderContext> = {}) {
  const told: Told[] = [];
  const answers: Array<{ step: string; response: AgentResponse }> = [];
  w.around = async (req, next) => {
    const status = (): string => w.store.run(req.runId)?.status ?? "none";
    const record: RunRecorder = {
      spent: (turns) => { told.push(["spent", turns, status()]); },
      completed: (response) => { told.push(["completed", structuredClone(response), status()]); },
      violation: (security) => { told.push(["violation", security, status()]); },
      stillRunning: (reason) => { told.push(["stillRunning", reason, status()]); },
    };
    const response = await next({ ...req, context: { ...req.context, ...extra, record } } as unknown as AgentRequest);
    answers.push({ step: req.step, response });
    return response;
  };
  return { told, answers };
}

/** Up to and including the step that is asked for. */
async function upTo(w: World, step: "architecture" | "implementation" | "review"): Promise<string> {
  const a = w.create();
  w.engine.start(P, a.id);
  await w.engine.runToWait(P, a.id);
  if (step === "architecture") return a.id;
  answer(w.engine, P, a.id);
  await w.engine.step(P, a.id);
  // The Architect's briefing, then the review.
  if (step === "review") { await w.engine.step(P, a.id); await w.engine.step(P, a.id); }
  return a.id;
}

test("the work is told as spent when the provider is done, then handed over whole before it is read", async () => {
  const w = await nexusWorld();
  try {
    await w.approve();
    const heard = listen(w);
    await upTo(w, "architecture");
    assert.deepEqual(heard.told.map(([what, , status]) => [what, status]), [["spent", "running"], ["completed", "completed"]]);
    assert.equal(heard.told[0]![1], 1);
    assert.deepEqual(heard.told[1]![1], heard.answers[0]!.response);
  } finally { await w.cleanup(); }
});

for (const [name, role, scenario, step, security] of [
  ["a tool that does not go through NEXUS", "implementer", "foreign", "implementation", "PROVIDER_UNMEDIATED_TOOL"],
  ["a reviewer asking to write", "reviewer", "overreach", "review", "PROVIDER_TOOL_NOT_ALLOWED"],
] as const) {
  test(`a violation is told at once, while the run is still open: ${name}`, async () => {
    const w = await nexusWorld();
    try {
      await w.approve();
      const heard = listen(w);
      w.scenarios[role] = scenario;
      await upTo(w, step);
      const violations = heard.told.filter(([what]) => what === "violation");
      assert.deepEqual(violations, [["violation", security, "running"]]);
      assert.equal(heard.answers.at(-1)!.response.security, security);
    } finally { await w.cleanup(); }
  });
}

test("a refusal that started nothing says so, and one after a program was started does not", async () => {
  const w = await nexusWorld();
  try {
    const heard = listen(w);
    await upTo(w, "architecture"); // never approved: nothing is started
    assert.deepEqual([w.started(), heard.answers[0]!.response.status, heard.answers[0]!.response.unattempted], [0, "blocked", true]);
  } finally { await w.cleanup(); }
  const live = await nexusWorld();
  try {
    await live.approve();
    live.byRole.architect = { ...CONNECTION, transport: "live" };
    const heard = listen(live);
    const before = live.started();
    await upTo(live, "architecture");
    assert.match(heard.answers[0]!.response.reason ?? "", /LIVE_NOT_AUTHORISED/);
    assert.deepEqual([live.started() - before, heard.answers[0]!.response.unattempted], [0, true]);
  } finally { await live.cleanup(); }
  const ran = await nexusWorld();
  try {
    await ran.approve();
    ran.scenarios.architect = "garbage";
    const heard = listen(ran);
    await upTo(ran, "architecture");
    assert.equal(heard.answers[0]!.response.status, "blocked");
    assert.equal(heard.answers[0]!.response.unattempted, undefined);
    assert.deepEqual(heard.told.map(([what, value]) => [what, value]), [["violation", "PROVIDER_PROTOCOL"]], "nothing is told as spent for a run that did not complete");
  } finally { await ran.cleanup(); }
});

test("the engine's time limit for the run is the one that applies, to the run and to its program", async () => {
  const w = await nexusWorld();
  try {
    await w.approve();
    w.scenarios.architect = "hang";
    const heard = listen(w, { timeLimitMs: 1_500 });
    await upTo(w, "architecture");
    assert.match(heard.answers[0]!.response.reason ?? "", /TIMEOUT: no result within 1500 ms/);
    assert.equal(w.limits.at(-1), 1_500);
  } finally { await w.cleanup(); }
});

async function supervised(steps: Step[], over: Partial<SuperviseOptions> = {}) {
  const t = tempDir("flags-");
  const supervisor = new ProcessSupervisor();
  const host = new ExecutionHost({ root: join(t.dir, "exec"), supervisor });
  try {
    host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    const session = await host.openSession({ projectId: "P1", assignmentId: "A-1", runId: "RUN-1", role: "implementer" });
    const c = connection();
    return await superviseRun({
      runId: "RUN-1", adapter: scripted(steps), connection: c, facts: facts(c), session, record: sink().record, prompt: "{}", timeoutMs: 30_000, ...over,
    });
  } finally { await runAll(() => host.close(), () => supervisor.terminateAll(), t.cleanup); }
}

test("the report says whether a program was started, and whether an answer had already arrived when it was stopped", async () => {
  const refused = await supervised([started(), completed()], { connection: connection({ transport: "live" }) });
  assert.equal(refused.started, false);
  const stop = new AbortController();
  const cut = await supervised([started(), completed(), { run: () => stop.abort("halted") }], { signal: stop.signal });
  assert.deepEqual([cut.status, cut.started, cut.answered, cut.turns], ["cancelled", true, true, 2]);
  const early = new AbortController();
  const before = await supervised([started(), { run: () => early.abort("halted") }, completed()], { signal: early.signal });
  assert.deepEqual([before.status, before.started, before.answered], ["cancelled", true, false]);
});

test("a provider that does not confirm it ended is said so", { timeout: 30_000 }, async () => {
  const c = connection();
  const stubborn = scripted([started(), { type: "foreign-tool", name: "Shell" }]);
  const report = await supervised([], { connection: c, adapter: { ...stubborn, start: (request, tools) => ({ ...stubborn.start(request, tools), cancel: () => new Promise<void>(() => undefined) }) } });
  assert.deepEqual([report.code, report.unconfirmed], ["UNMEDIATED_TOOL", true]);
});

test("the engine is told that a run is finished when the provider record says it completed", async () => {
  const t = tempDir("hooks-");
  const db = openDb(join(t.dir, "nexus.db"));
  try {
    const service = { store: { run: (id: string) => ({ status: id === "RUN-done" ? "completed" : "interrupted" }) } } as unknown as ProviderService;
    const hooks = providerHooks(db, {}, service);
    assert.deepEqual([hooks.finished!("RUN-done"), hooks.finished!("RUN-other")], [true, false]);
    assert.equal(providerHooks(db, {}).finished!("RUN-done"), false);
    assert.equal(providerHooks(db, { finished: () => true } as never).finished!("RUN-x"), true, "what the base hooks say is kept");
  } finally { db.close(); t.cleanup(); }
});

// The answer is in, the program has not yet ended, and NEXUS dies: the work may have been charged, and that is on record.
test("a crash after the provider answered and before its run ended: running the step again takes the owner's word", { timeout: 60_000 }, async () => {
  const t = tempDir("cut-");
  const db = openDb(join(t.dir, "nexus.db"));
  const again = openDb(join(t.dir, "nexus.db"));
  const store = new ProviderStore(join(t.dir, "providers.db"));
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  const authenticator = new SyntheticAuthenticator();
  const c = connection({ tools: ["list_files", "read_file"] });
  let answered: () => void = () => {};
  const arrived = new Promise<void>((resolve) => { answered = resolve; });
  const agents = (["architect", "implementer", "reviewer"] as const).map((role) => providerAgent({
    agentId: AGENTS[role], role, connection: () => c, connections: { facts: () => facts(c) }, store, host,
    adapter: () => scripted([started({ tools: ["list_files", "read_file"] }), completed(), { run: () => answered() }, { hang: true }]),
  }));
  const engine = new Engine({ db, agents, authenticator });
  let running: Promise<unknown> = Promise.resolve();
  try {
    engine.registerProject({ id: P, name: "p", workspaceRoot: host.createWorkspace(P, { "README.md": "x\n" }) });
    engine.freezeRequirements(P, REQS);
    const id = engine.createAssignment(P, { title: "t", agents: AGENTS }).id;
    engine.start(P, id);
    running = engine.step(P, id);
    await arrived;
    // Another NEXUS opens the same records while the first never gets further.
    const next = new Engine({ db: again, agents, authenticator });
    const [cut] = next.recover();
    const waiting = next.completedWork(P, id);
    assert.deepEqual(waiting.map((w) => [w.runId, w.usable]), [[cut!.runId, false]]);
    assert.match(next.approvals.openRequest(P, id)!.payload.summary, /had finished its work.*may be charged again/);
  } finally {
    // The first NEXUS stops its run before anything it uses is closed.
    engine.shutDown();
    await running.catch(() => undefined);
    await runAll(() => host.close(), () => store.close(), () => again.close(), () => db.close(), t.cleanup);
  }
});
