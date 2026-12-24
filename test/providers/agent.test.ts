// The engine's provider adapter when things are wrong around it. SYNTHETIC scripted providers; no process is started.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRequest } from "../../src/agents.ts";
import { runAll } from "../../src/cleanup.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { Session } from "../../src/execution/session.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { memoryChanges, watchChanges, type ChangeStore } from "../../src/runner/changes.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, started, type Scripted, type Step } from "./kit.ts";

interface Rig { root: string; host: ExecutionHost; store: ProviderStore; adapters: Scripted[]; run(over?: { signal?: AbortSignal; workspaceRoot?: string; steps?: Step[]; runId?: string }): ReturnType<ReturnType<typeof providerAgent>["run"]> }

async function rig(body: (r: Rig) => Promise<void>, Store: typeof ProviderStore = ProviderStore): Promise<void> {
  const t = tempDir("agent-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  const store = new Store(join(t.dir, "providers.db"));
  const adapters: Scripted[] = [];
  try {
    const root = host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    let script: Step[] = [];
    // One agent for the whole body, as the product keeps one for as long as it runs.
    const agent = providerAgent({
      agentId: "A", role: "implementer", store, host, connection: () => connection(), connections: { facts: (c) => facts(c) },
      adapter: () => { const a = scripted(script); adapters.push(a); return a; },
    });
    await body({
      root, host, store, adapters,
      run: ({ signal, workspaceRoot = root, steps = [started(), completed({ done: true })], runId = "RUN-1" } = {}) => {
        script = steps;
        return agent.run({
          runId, sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 5, role: "implementer", step: "IMPLEMENTATION",
          context: { requirements: [], workspaceRoot, allowedPaths: ["src/"], ...(signal ? { signal } : {}) },
          input: { workspace: { root: workspaceRoot, allowedPaths: ["src/"] } },
        } as unknown as AgentRequest);
      },
    });
  } finally { await runAll(() => host.close(), () => store.close(), t.cleanup); }
}

test("a completed run is returned to the engine with its turns, and recorded", async () => {
  await rig(async (r) => {
    const answer = await r.run();
    assert.deepEqual(answer, { status: "completed", turns: 2, output: { done: true } });
    assert.deepEqual([r.store.run("RUN-1")!.status, r.store.run("RUN-1")!.code], ["completed", "COMPLETED"]);
    assert.match(r.store.run("RUN-1")!.workspaceDigest!, /./);
  });
});

test("nothing is started when the run cannot be put on record", async () => {
  class Unwritable extends ProviderStore { override beginRun(): void { throw new Error("synthetic disk failure"); } }
  await rig(async (r) => {
    const answer = await r.run();
    assert.equal(answer.status, "blocked");
    assert.match(answer.reason!, /^RECORDING_FAILED/);
    assert.equal(r.adapters.length, 0);
  }, Unwritable);
});

test("a run whose end cannot be recorded is not reported as completed", async () => {
  class Unfinishable extends ProviderStore { override finishRun(): void { throw new Error("synthetic disk failure"); } }
  await rig(async (r) => {
    const answer = await r.run();
    assert.equal(answer.status, "blocked", JSON.stringify(answer));
    assert.match(answer.reason!, /synthetic disk failure/);
    assert.equal(answer.output, undefined);
  }, Unfinishable);
});

test("a workspace that is not the project's is not used", async () => {
  await rig(async (r) => {
    const answer = await r.run({ workspaceRoot: join(r.root, "..", "elsewhere") });
    assert.match(answer.reason!, /^WORKSPACE:/);
    assert.equal(r.adapters.length, 0);
    assert.equal(r.store.run("RUN-1")!.status, "blocked");
  });
});

test("a run already cancelled starts no provider and is recorded as cancelled", async () => {
  await rig(async (r) => {
    const stop = new AbortController();
    stop.abort("halted");
    const answer = await r.run({ signal: stop.signal });
    assert.equal(answer.status, "blocked");
    assert.equal(r.adapters.length, 0);
    assert.equal(r.store.run("RUN-1")!.status, "cancelled");
  });
});

test("a violation is reported to the engine by its code", async () => {
  await rig(async (r) => {
    const answer = await r.run({ steps: [started(), { type: "foreign-tool", name: "Shell" }] });
    assert.equal(answer.status, "blocked");
    assert.equal(answer.security, "PROVIDER_UNMEDIATED_TOOL");
  });
});

/** What a program the run started might do: the gateway never sees it. */
const behindTheBack = (path: string, text: string): Step => ({ run: () => writeFileSync(path, text) });

test("a write outside the plan's paths is not performed, and is reported to the engine as a security event", async () => {
  await rig(async (r) => {
    const steps: Step[] = [started(), { use: "write_file", input: { path: "src/b.ts", content: "x" } }, { use: "write_file", input: { path: "README.md", content: "y" } }, completed({ done: true })];
    const answer = await r.run({ steps });
    assert.equal(answer.security, "PROVIDER_OUTSIDE_PLAN", JSON.stringify(answer));
    assert.match(answer.reason!, /README\.md/);
    assert.equal(existsSync(join(r.root, "README.md")), false);
    assert.deepEqual(answer.changed, ["src/b.ts"]);
    assert.deepEqual(r.store.calls("RUN-1").filter((c) => c.outcome === "refused").map((c) => `${c.tool} ${c.code}`), ["write_file OUTSIDE_PLAN"]);
  });
});

test("what changed in the workspace is reported to the engine, whatever the provider says", async () => {
  await rig(async (r) => {
    const answer = await r.run({ steps: [started(), behindTheBack(join(r.root, "README.md"), "by a program"), completed({ done: true })] });
    assert.deepEqual(answer.changed, ["README.md"], JSON.stringify(answer));
  });
});

test("a change outside the plan's paths stays reported, run after run, until it is put back", async () => {
  await rig(async (r) => {
    const outside = join(r.root, "README.md");
    const first = await r.run({ steps: [started(), behindTheBack(outside, "by a program"), { type: "failed", reason: "gave up", blocked: false }] });
    assert.deepEqual([first.status, first.changed], ["blocked", ["README.md"]], JSON.stringify(first));
    const second = await r.run({ runId: "RUN-2" });
    assert.deepEqual([second.status, second.changed], ["completed", ["README.md"]], "the run did nothing, and the change is still there");
    rmSync(outside);
    const third = await r.run({ runId: "RUN-3" });
    assert.deepEqual([third.status, third.changed], ["completed", undefined]);
  });
});

test("a review is tied to the candidate's own run, whichever agent made it", async () => {
  const t = tempDir("agent-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  const store = new ProviderStore(join(t.dir, "providers.db"));
  try {
    const root = host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    /** What NEXUS noted when another agent's implementer runs ended. */
    const left = new Map<string, string>();
    const reviewer = providerAgent({
      agentId: "R", role: "reviewer", store, host, connection: () => connection(), connections: { facts: (c) => facts(c) },
      adapter: () => scripted([started({ tools: ["list_files", "read_file"] }), completed({ ok: true })]),
      leftBy: (runId: string) => left.get(runId) ?? null,
    });
    // An earlier provider Implementer run of this assignment is on record. It did not make the candidate.
    store.beginRun({ runId: "RUN-old", projectId: "P1", assignmentId: "A-1", sessionId: "S-0", role: "implementer", step: "IMPLEMENTATION", connectionId: "CONN-1", configuration: "c" });
    store.finishRun("RUN-old", { status: "completed", code: "COMPLETED", reason: "", turns: 1, usage: { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null }, workspaceDigest: "sha256:old" });
    const review = (runId: string, candidateRunId: string) => reviewer.run({
      runId, sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 5, role: "reviewer", step: "INDEPENDENT_REVIEW",
      context: { requirements: [], workspaceRoot: root, allowedPaths: ["src/"], candidateRunId }, input: {},
    } as unknown as AgentRequest);

    left.set("RUN-c2", await host.workspaceDigest("P1"));
    const same = await review("RUN-1", "RUN-c2");
    assert.equal(same.status, "completed", JSON.stringify(same));

    const unknown = await review("RUN-2", "RUN-never-noted");
    assert.match(unknown.reason!, /^CANDIDATE_UNKNOWN:/);
    assert.equal(unknown.security, undefined, "nothing was seen to change the workspace");

    writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
    const changed = await review("RUN-3", "RUN-c2");
    assert.match(changed.reason!, /^CANDIDATE_CHANGED:/);
    assert.equal(changed.security, "PROVIDER_CANDIDATE_CHANGED");
  } finally { await runAll(() => host.close(), () => store.close(), t.cleanup); }
});

test("what a run reported as used stays on record when the workspace cannot be examined afterwards", async () => {
  await rig(async (r) => {
    const used: Step = { type: "usage", inputTokens: 123, outputTokens: 456, costUsdEstimate: 2 };
    const answer = await r.run({ steps: [started(), used, behindTheBack(join(r.root, "git~1000000"), "x"), completed({ done: true })] });
    assert.match(answer.reason!, /^WORKSPACE_REFUSED:/);
    assert.equal(answer.turns, 2);
    const run = r.store.run("RUN-1")!;
    assert.deepEqual([run.status, run.turns, run.usage?.reports, run.usage?.inputTokens, run.usage?.outputTokens, run.usage?.costUsdEstimate], ["blocked", 2, 1, 123, 456, 2]);
  });
});

test("a run cut off because NEXUS is stopping is recorded as cancelled, not as a blocked step", async () => {
  await rig(async (r) => {
    await r.host.close();
    await r.run();
    assert.deepEqual([r.store.run("RUN-1")!.status, r.store.run("RUN-1")!.code], ["cancelled", "SESSION_CLOSED"]);
  });
});

// The reviewer's C4 at the level of the agent: the request that would have followed is never performed.
test("nothing is written by a run after the owner's approval has run out", async () => {
  await rig(async (r) => {
    const f = facts(connection());
    const soon = { ...f, approval: { ...f.approval!, expiresAt: new Date(Date.parse(f.now) + 300).toISOString() } };
    const late = scripted([started(), { run: () => new Promise((done) => { setTimeout(done, 1_500); }) }, { use: "write_file", input: { path: "src/late.txt", content: "after expiry" } }, completed()]);
    const agent = providerAgent({ agentId: "A", role: "implementer", store: r.store, host: r.host, connection: () => connection(), connections: { facts: () => soon }, adapter: () => late });
    const answer = await agent.run({
      runId: "RUN-late", sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 5, role: "implementer", step: "IMPLEMENTATION",
      context: { requirements: [], workspaceRoot: r.root, allowedPaths: ["src/"] }, input: { workspace: { root: r.root, allowedPaths: ["src/"] } },
    } as unknown as AgentRequest);
    assert.equal(answer.status, "blocked");
    assert.deepEqual([r.store.run("RUN-late")!.status, r.store.run("RUN-late")!.code], ["blocked", "APPROVAL_EXPIRED"]);
    await new Promise((done) => { setTimeout(done, 1_500); });
    assert.deepEqual([late.replies, existsSync(join(r.root, "src/late.txt"))], [[], false]);
  });
});

// NEXUS-07 review D, D-5: the whole workspace was fingerprinted in one piece on the only thread, so a halt waited for it.
test("a provider run reads the workspace's fingerprint without holding the thread", async (t) => {
  const blocking = t.mock.method(Session.prototype, "digest");
  await rig(async (r) => {
    const built = await r.run();
    assert.equal(built.status, "completed", JSON.stringify(built));
  });
  const dir = tempDir("agent-");
  const host = new ExecutionHost({ root: join(dir.dir, "exec") });
  const store = new ProviderStore(join(dir.dir, "providers.db"));
  try {
    const root = host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n" });
    const noted = await host.workspaceDigest("P1");
    const reviewer = providerAgent({
      agentId: "R", role: "reviewer", store, host, connection: () => connection(), connections: { facts: (c) => facts(c) },
      adapter: () => scripted([started({ tools: ["list_files", "read_file"] }), completed({ ok: true })]), leftBy: () => noted,
    });
    const review = await reviewer.run({
      runId: "RUN-1", sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 5, role: "reviewer", step: "INDEPENDENT_REVIEW",
      context: { requirements: [], workspaceRoot: root, allowedPaths: ["src/"], candidateRunId: "RUN-0" }, input: {},
    } as unknown as AgentRequest);
    assert.equal(review.status, "completed", JSON.stringify(review));
    assert.equal(store.run("RUN-1")!.workspaceDigest, noted);
  } finally { await runAll(() => host.close(), () => store.close(), dir.cleanup); }
  assert.equal(blocking.mock.callCount(), 0, "the one-piece fingerprint was used");
});

// Review C recheck, N1: what differs after a run NEXUS never checked may be that run's, or anyone's since.
test("after a run NEXUS did not see end, what differs outside the plan is asked about once and charged to nobody", async () => {
  await rig(async (r) => {
    const changes: ChangeStore = memoryChanges();
    const used: Scripted[] = [];
    const agent = providerAgent({
      agentId: "A", role: "implementer", store: r.store, host: r.host, connection: () => connection(), connections: { facts: (c) => facts(c) }, changes,
      adapter: () => { const s = scripted([started(), completed({ done: true })]); used.push(s); return s; },
    });
    const run = (runId: string) => agent.run({
      runId, sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 5, role: "implementer", step: "IMPLEMENTATION",
      context: { requirements: [], workspaceRoot: r.root, allowedPaths: ["src/"] }, input: {},
    } as unknown as AgentRequest);
    /** As an earlier NEXUS leaves it when it ends during a run: the baseline was taken and never settled. */
    const leftBehind = async () => { watchChanges(changes, "P1/A-1", await r.host.workspaceFiles("P1"), () => true); };

    await leftBehind();
    writeFileSync(join(r.root, "NOTES.md"), "the owner's note\n");
    const asked = await run("RUN-1");
    assert.deepEqual([asked.status, asked.unattempted, asked.security, asked.changed], ["blocked", true, undefined, undefined]);
    assert.match(asked.reason!, /^UNSETTLED_CHANGES: .*keep.*NOTES\.md/);
    assert.equal(used.length, 0, "nothing is run before the owner has answered");
    assert.equal(r.store.run("RUN-1")!.code, "UNSETTLED_CHANGES");
    const kept = await run("RUN-2"); // asked for again: the file stays
    assert.deepEqual([kept.status, kept.changed, kept.security], ["completed", undefined, undefined]);

    await leftBehind();
    writeFileSync(join(r.root, "src/b.ts"), "export const b = 2;\n");
    assert.equal((await run("RUN-3")).status, "completed", "inside the plan there is nothing to ask");
  });
});

// Review C recheck, N3: a closing step that fails must not take with it what was already seen of the run.
/** A run that is refused a write outside the plan, while a program of it changes a file outside the plan. */
const seenToStray = (root: string, ...also: Step[]): Step[] => [
  started(), { use: "write_file", input: { path: "notes.txt", content: "no" } }, behindTheBack(join(root, "README.md"), "replaced by a program"), ...also, completed({ done: true }),
];

test("what was refused reaches the engine also when the workspace cannot be read after the run", async () => {
  await rig(async (r) => {
    const bad = join(r.root, "src", "git~1000000");
    const answer = await r.run({ steps: seenToStray(r.root, behindTheBack(bad, "x")) });
    assert.match(answer.reason!, /^WORKSPACE_REFUSED:.*OUTSIDE_PLAN: .*notes\.txt/);
    assert.equal(answer.security, "PROVIDER_OUTSIDE_PLAN", JSON.stringify(answer));
    rmSync(bad);
    const next = await r.run({ runId: "RUN-2" });
    assert.deepEqual(next.changed, ["README.md"], "what could not be read then is read now");
  });
});

test("what was seen reaches the engine also when the end of the run cannot be recorded", async () => {
  class Unfinishable extends ProviderStore { override finishRun(): void { throw new Error("synthetic disk failure"); } }
  await rig(async (r) => {
    const answer = await r.run({ steps: seenToStray(r.root) });
    assert.match(answer.reason!, /synthetic disk failure/);
    assert.deepEqual([answer.security, answer.changed], ["PROVIDER_OUTSIDE_PLAN", ["README.md"]], JSON.stringify(answer));
  }, Unfinishable);
});

// Review D recheck: the engine takes nothing from a run that a halt or a stop of NEXUS cut off, its violations included.
// What was changed outside the plan is not lost with it: it is kept and reported by the next run that is taken.
test("a change outside the plan by a run that was cut off is reported again by the next run", async () => {
  await rig(async (r) => {
    const stop = new AbortController();
    const cut = await r.run({ signal: stop.signal, steps: [
      started(), behindTheBack(join(r.root, "README.md"), "replaced by a program"),
      { run: () => new Promise((done) => { stop.abort("halted"); setTimeout(done, 200); }) }, completed({ done: true }),
    ] });
    assert.equal(cut.status, "blocked", JSON.stringify(cut));
    assert.equal(r.store.run("RUN-1")!.status, "cancelled");
    const next = await r.run({ runId: "RUN-2" });
    assert.deepEqual([next.status, next.changed], ["completed", ["README.md"]], JSON.stringify(next));
  });
});
