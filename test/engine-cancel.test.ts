// NEXUS-05: the engine tells a running agent to stop. A halt, pause or time limit already discarded the result; with
// local execution the work itself (processes, browsers) must end as well.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rig, SYNTHETIC_OWNER } from "../testkit/rig.ts";
import type { AgentRequest } from "../src/agents.ts";

/** An implementer that stays busy until it is told to stop (or, failing that, finishes after a while). */
function stoppable() {
  const seen: AbortSignal[] = [];
  const override = (req: AgentRequest) => {
    const signal = req.context.signal;
    assert.ok(signal, "every run carries a cancellation signal");
    seen.push(signal);
    return new Promise<undefined>((resolve) => {
      const t = setTimeout(() => resolve(undefined), 1500);
      signal.addEventListener("abort", () => { clearTimeout(t); resolve(undefined); }, { once: true });
    });
  };
  const running = async () => {
    for (let i = 0; i < 400 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(seen.length, 1, "the run started and received a cancellation signal");
  };
  return { seen, override, running };
}

/** Takes an assignment to IMPLEMENTATION and starts that step without waiting for it. */
async function implementing(config: { runTimeoutMs?: number } = {}) {
  const busy = stoppable();
  const r = rig({ arch: {}, impl: { override: busy.override }, config });
  const a = r.create();
  r.engine.start(r.projectId, a.id);
  await r.engine.runToWait(r.projectId, a.id);
  const req = r.engine.approvals.openRequest(r.projectId, a.id)!;
  r.engine.approvals.submitDecision(SYNTHETIC_OWNER, { requestId: req.id, projectId: r.projectId, assignmentId: a.id, requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision, verdict: "approve" });
  const step = r.engine.step(r.projectId, a.id);
  await busy.running();
  return { r, a, busy, step };
}

const stops: Array<[string, (i: Awaited<ReturnType<typeof implementing>>) => void]> = [
  ["a global halt", ({ r }) => r.engine.halt(SYNTHETIC_OWNER, "stop")],
  ["a project halt", ({ r }) => r.engine.haltProject(SYNTHETIC_OWNER, r.projectId, "stop")],
  ["pausing the assignment", ({ r, a }) => { r.engine.pause(SYNTHETIC_OWNER, r.projectId, a.id); }],
  ["pausing the project", ({ r }) => r.engine.pauseProject(SYNTHETIC_OWNER, r.projectId)],
  ["pausing every project", ({ r }) => { r.engine.pauseAll(SYNTHETIC_OWNER); }],
];

for (const [name, stop] of stops) {
  test(`${name} cancels the run in flight, and its result is discarded`, async () => {
    const i = await implementing();
    assert.equal(i.busy.seen[0]!.aborted, false);
    stop(i);
    assert.equal(i.busy.seen[0]!.aborted, true);
    const out = await i.step;
    assert.equal(out.discarded, true);
  });
}

test("a run that exceeds its time limit is cancelled", async () => {
  const i = await implementing({ runTimeoutMs: 50 });
  const out = await i.step;
  assert.equal(out.assignment.state, "BLOCKED"); // recoverable: the owner decides whether it runs again (NEXUS-09)
  assert.equal(i.busy.seen[0]!.aborted, true);
});

test("a refused control cancels nothing", async () => {
  const i = await implementing();
  assert.throws(() => i.r.engine.halt("not the owner", "stop"));
  assert.throws(() => i.r.engine.pauseProject("not the owner", i.r.projectId));
  assert.equal(i.busy.seen[0]!.aborted, false);
  i.r.engine.halt(SYNTHETIC_OWNER, "stop");
  await i.step;
});

test("another project's halt leaves this run alone", async () => {
  const i = await implementing();
  i.r.engine.registerProject({ id: "P-other", name: "other", workspaceRoot: "C:/synthetic/P-other" });
  i.r.engine.pauseProject(SYNTHETIC_OWNER, "P-other");
  i.r.engine.haltProject(SYNTHETIC_OWNER, "P-other", "stop");
  assert.equal(i.busy.seen[0]!.aborted, false);
  i.r.engine.halt(SYNTHETIC_OWNER, "stop");
  await i.step;
});

test("a run that finishes normally is not cancelled afterwards", async () => {
  const signals: AbortSignal[] = [];
  const r = rig({ arch: { override: (req) => { signals.push(req.context.signal!); return undefined; } } });
  const a = r.create();
  r.engine.start(r.projectId, a.id);
  await r.engine.runToWait(r.projectId, a.id);
  r.engine.halt(SYNTHETIC_OWNER, "later");
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);
});
