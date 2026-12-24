// The limit on browsers makes a run that asks to wait, wait; a project's limit counts that project's browsers (review D,
// D-4). The browser is a stand-in object: nothing is launched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { fixtureAgent, GREETING_REQUIREMENTS } from "../../src/execution/fixtures.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import type { BrowserLauncher, BrowserSession, Owner } from "../../src/execution/types.ts";
import { combineLimits, effectiveLimits, writeLimitSetting } from "../../src/isolation/limits.ts";
import { runHooks } from "../../src/workspace/limits.ts";
import { Scheduler, keyOf } from "../../src/workspace/scheduler.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner, setup } from "./helpers.ts";

const sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); });
const none: BrowserLauncher = async () => ({ version: "fake", close: async () => undefined }) as unknown as BrowserSession;

/** The installation's limit on browsers, and what single projects lower it to. */
const browsers = (installation: number, projects: Record<string, number> = {}) => (o: Owner) =>
  combineLimits({ browserInstances: installation }, o.projectId in projects ? { browserInstances: projects[o.projectId]! } : {});

async function two(limits: (o: Owner) => ReturnType<typeof combineLimits>) {
  const s = setup({ limits, launchBrowser: none });
  s.host.createWorkspace("P1", { "a.txt": "a" });
  s.host.createWorkspace("P2", { "a.txt": "a" });
  return { s, one: await s.host.openSession(owner("P1")), other: await s.host.openSession(owner("P2")) };
}

/** Whether it has settled a moment later. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let over = false;
  const done = (): void => { over = true; };
  void promise.then(done, done);
  await sleep(300);
  return over;
}

test("a run that asks to wait gets a browser once another run has closed its own", { timeout: 60_000 }, async () => {
  const { s, one, other } = await two(browsers(1));
  const held = await one.openBrowser();
  const waiting = other.openBrowser({ wait: true });
  assert.equal(await settled(waiting), false, "it waits");
  await held.close();
  await waiting;
  await s.cleanup();
});

test("a project's limit counts that project's browsers, not another's", { timeout: 60_000 }, async () => {
  const { s, one, other } = await two(browsers(4, { P2: 1 }));
  await one.openBrowser();
  await other.openBrowser(); // P2 holds none yet
  await assert.rejects(other.openBrowser(), { code: "LIMIT_REACHED", message: /at most 1 browser/ });
  await one.openBrowser(); // P1 is not held to P2's limit
  await s.cleanup();
});

test("a run that holds a browser, or may have none at all, is refused rather than left waiting", { timeout: 60_000 }, async () => {
  const { s, one } = await two(browsers(1));
  await one.openBrowser();
  await assert.rejects(one.openBrowser({ wait: true }), { code: "LIMIT_REACHED", message: /browser/ });
  await s.cleanup();
  const zero = await two(browsers(0));
  await assert.rejects(zero.one.openBrowser({ wait: true }), { code: "LIMIT_REACHED", message: /at most 0 browser/ });
  await zero.s.cleanup();
});

test("a run that is stopped while it waits for a browser ends the wait", { timeout: 60_000 }, async () => {
  const { s, one, other } = await two(browsers(1));
  await one.openBrowser();
  const waiting = other.openBrowser({ wait: true });
  assert.equal(await settled(waiting), false);
  const refused = assert.rejects(waiting, { code: "EXECUTION_CANCELLED" });
  await s.host.stop({ projectId: "P2" }, "the owner paused it");
  await refused;
  await s.cleanup();
});

test("two projects that implement at once with one browser between them both get their candidate and their review, at the first attempt", { timeout: 200_000 }, async () => {
  const t = tempDir("starve-");
  const db = openDb(join(t.dir, "engine.db"));
  const AGENTS = { architect: "arch-sim", implementer: "impl-sim", reviewer: "rev-sim" };
  /** Answers as the greeting page would, a moment late so that both runs want a browser at once. */
  const greeting: BrowserLauncher = async (opts) => {
    let name = "";
    return {
      version: "stand-in",
      goto: async () => {}, click: async () => {}, press: async () => {},
      type: async (_selector: string, text: string) => { name = text; },
      waitFor: async () => { await sleep(1000); },
      text: async (selector: string) => (selector.includes('"error"') ? null : `Hello, ${name}`),
      setViewport: async () => {},
      screenshot: async (label: string) => {
        const file = join(opts.evidenceDir, `${label.replace(/\W+/g, "-")}.png`);
        writeFileSync(file, "x");
        return { id: "E-1", kind: "screenshot" as const, label, file: relative(opts.executionRoot, file), sha256: "", bytes: 1, createdAt: new Date().toISOString() };
      },
      newTab: async () => "1", selectTab: async () => {}, closeTab: async () => {}, tabs: async () => [],
      console: () => [], network: () => [], saveLogs: async () => [], close: async () => {},
    } satisfies BrowserSession;
  };
  const host = new ExecutionHost({ root: join(t.dir, "exec"), launchBrowser: greeting, limits: (o) => effectiveLimits(db, { projectId: o.projectId, assignmentId: o.assignmentId }) });
  try {
    const agents = (["architect", "implementer", "reviewer"] as const).map((role) =>
      fixtureAgent(AGENTS[role], role, (req) => host.openSession({ projectId: req.projectId, assignmentId: req.assignmentId, runId: req.runId, role }, { signal: req.context.signal })));
    const engine = new Engine({ db, hooks: runHooks(db), agents, authenticator: { authenticate: (c) => (c === "secret" ? { kind: "owner", id: "o", assurance: "synthetic" } : null) } });
    const scheduler = new Scheduler(engine);
    const ids: Record<string, string> = {};
    for (const p of ["P1", "P2"]) {
      engine.registerProject({ id: p, name: p, workspaceRoot: host.createWorkspace(p), config: { runTimeoutMs: 150_000 } });
      engine.freezeRequirements(p, GREETING_REQUIREMENTS);
      ids[p] = engine.createAssignment(p, { title: "greet", agents: AGENTS }).id;
      engine.start(p, ids[p]!);
      await engine.step(p, ids[p]!);
      const r = engine.approvals.openRequest(p, ids[p]!)!;
      engine.approvals.submitDecision("secret", { requestId: r.id, projectId: p, assignmentId: ids[p]!, requirementsDigest: r.requirementsSnapshotDigest, candidateId: r.candidateId, requestedDecision: r.requestedDecision, verdict: "approve" });
    }
    writeLimitSetting(db, {}, { browserInstances: 1 });
    for (const p of ["P1", "P2"]) scheduler.kick(p, ids[p]!);
    for (const end = Date.now() + 150_000; ["P1", "P2"].some((p) => scheduler.inFlight.has(keyOf(p, ids[p]!)));) {
      assert.ok(Date.now() < end, "the runs did not end");
      await sleep(100);
    }
    scheduler.close();
    // The stand-in does not satisfy the reviewer, so what happens after the review is not looked at: only that no run of
    // either project was refused a browser.
    for (const p of ["P1", "P2"]) {
      const { runs } = engine.history(p, ids[p]!)!;
      const told = runs.map((r) => `${r.step} #${r.attempt} ${r.status} ${r.error ?? ""}`).join(" | ");
      assert.deepEqual(runs.filter((r) => r.step === "IMPLEMENTATION").map((r) => [r.attempt, r.status]), [[1, "completed"]], `${p}: ${told}`);
      assert.ok(runs.some((r) => r.step === "INDEPENDENT_REVIEW" && r.status === "completed"), `${p}: ${told}`);
      assert.ok(runs.every((r) => r.status === "completed"), `${p}: ${told}`);
    }
  } finally {
    await host.close();
    db.close();
    t.cleanup();
  }
});
