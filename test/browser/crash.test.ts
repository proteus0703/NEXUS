// A browser that dies in the middle of a session is reported, cleared away and no longer counted.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { guardBrowser } from "../../src/execution/browser-handle.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import type { BrowserSession } from "../../src/execution/types.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { newRun, SKIP, sleep, survivors } from "./helpers.ts";

type Crashing = BrowserSession & { crashed: Promise<string> };

const within = <T>(ms: number, promise: Promise<T>): Promise<T | "nothing"> => Promise.race([promise, sleep(ms).then(() => "nothing" as const)]);

test("a browser process killed from outside is reported as a crash, and nothing of it is left", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const session = (await run.launch("victim")) as Crashing;
    const waiting = assert.rejects(session.waitFor("#never", { timeoutMs: 20_000 }), { code: "BROWSER_FAILED", message: /ended unexpectedly/ });
    await sleep(100);
    process.kill(run.supervisor.list()[0]!.pid); // the one this test just started
    assert.match(String(await within(10_000, session.crashed)), /ended unexpectedly/);
    await waiting;
    assert.ok(session.console().some((e) => e.level === "error" && /ended unexpectedly/.test(e.text)));
    await session.close();
    await assert.rejects(session.tabs(), { code: "BROWSER_FAILED", message: /ended unexpectedly/ });
    assert.deepEqual(await survivors(basename(run.root)), []);
    assert.equal(existsSync(run.options("victim").profileDir), false);
  } finally { await run.cleanup(); }
});

test("closing or cancelling a browser is not a crash", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const closed = (await run.launch("closed")) as Crashing;
    await closed.close();
    const abort = new AbortController();
    const cancelled = (await run.launch("cancelled", { signal: abort.signal })) as Crashing;
    abort.abort();
    assert.equal(await within(1500, Promise.race([closed.crashed, cancelled.crashed])), "nothing");
    assert.ok([closed, cancelled].every((s) => s.console().every((e) => !/unexpectedly/.test(e.text))));
  } finally { await run.cleanup(); }
});

test("the guard closes a crashed browser at once and reports the failure, once", async () => {
  let die: (why: string) => void = () => undefined;
  let closes = 0;
  const reported: Array<string | null> = [];
  const inner = { version: "fake", crashed: new Promise<string>((r) => { die = r; }), close: async () => { closes++; } };
  const guarded = guardBrowser(inner as unknown as BrowserSession, { allow: () => undefined, adopt: (i) => i, closed: (f) => reported.push(f) });
  die("the browser ended unexpectedly (exit code 1)");
  await sleep(20);
  assert.deepEqual(reported, ["the browser ended unexpectedly (exit code 1)"]);
  await guarded.close();
  assert.equal(closes, 1);
  assert.equal(reported.length, 1);
});

test("in a run, a crashed browser is recorded as failed, its profile goes, and the run can open another", { skip: SKIP }, async () => {
  const t = tempDir("br-host-");
  const supervisor = new ProcessSupervisor();
  const host = new ExecutionHost({ root: t.dir, supervisor, launchBrowser: createChromeLauncher({ supervisor, maxBrowsers: 1 }) });
  try {
    host.createWorkspace("p1", { "a.txt": "a" });
    const session = await host.openSession({ projectId: "p1", assignmentId: "a1", runId: "r1", role: "implementer" });
    const browser = await session.openBrowser();
    process.kill(supervisor.list()[0]!.pid);
    const outcome = (): string | undefined => host.records({ projectId: "p1" }).find((r) => r.kind === "browser")?.outcome ?? undefined;
    for (let i = 0; i < 200 && outcome() !== "failed"; i++) await sleep(50);
    assert.equal(outcome(), "failed");
    await assert.rejects(browser.tabs(), { code: "BROWSER_FAILED" });
    assert.deepEqual(readdirSync(join(t.dir, "runs", "r1")).filter((n) => n.startsWith("browser-")), []);
    const next = await session.openBrowser();
    await next.close();
    await session.close();
  } finally { await runAll(() => host.close(), () => supervisor.terminateAll("test clean-up"), () => t.cleanup()); }
});
