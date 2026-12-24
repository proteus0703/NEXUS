// What a browser session used, how it ended, and the bound on what it may write. Against the SUBSTITUTE browser: these show
// NEXUS's own counting. NEXUS does not measure a browser's memory or processor time, and these tests claim nothing of it.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChromeLauncherOptions } from "../../src/browser/chrome.ts";
import { Logs } from "../../src/browser/logs.ts";
import type { BrowserUsage, ChromeSession } from "../../src/browser/session.ts";
import { fixture, SUBSTITUTE_EXECUTABLE, substituteHost, type Fixture } from "../../testkit/substitute.ts";
import { newRun, site, sleep, type Run, type Site } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
delete process.env.NEXUS_BROWSER_PATH;

const PAGES: Record<string, Fixture> = {
  "/": { title: "page", elements: [{ id: "out", text: "here", box: [0, 0, 100, 20] }], requests: ["http://127.0.0.1:1/refused"] },
  "/noisy": { elements: [{ id: "out", text: "here", box: [0, 0, 100, 20] }], console: [["error", "the first thing that went wrong"], ...Array.from({ length: 1100 }, (_, i): [string, string] => ["log", `line ${i}`])] },
};

async function withPage(run_: (run: Run, web: Site, launch: (name: string, more?: Partial<ChromeLauncherOptions>) => Promise<ChromeSession>) => Promise<void>): Promise<void> {
  const run = newRun();
  const web = await site((req, res) => fixture(res, PAGES[req.url ?? ""] ?? {}));
  run.origins.push(web.origin);
  const launch = async (name: string, more: Partial<ChromeLauncherOptions> = {}): Promise<ChromeSession> =>
    (await run.launch(name, {}, { managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 10_000, ...more })) as ChromeSession;
  try { await run_(run, web, launch); }
  finally { await runAll(() => run.cleanup(), () => web.close()); }
}

const until = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 100 && !done(); i++) await sleep(50); };

test("a session says what it used and how it ended, and reports it once when it is over and cleared away", { timeout: 90_000 }, async () => {
  await withPage(async (run, web, launch) => {
    const reports: BrowserUsage[] = [];
    let profileThere: boolean | null = null;
    const session = await launch("one", { ended: (usage) => { reports.push(usage); profileThere = existsSync(run.options("one").profileDir); } });
    await session.goto(web.origin + "/");
    const second = await session.newTab();
    await session.closeTab(second);
    const shot = await session.screenshot("page");
    await until(() => session.network().some((n) => n.blocked && n.url.endsWith("/refused")));
    const logs = await session.saveLogs("page");

    let used = session.usage();
    assert.deepEqual([used.owner.runId, used.headless, used.ended, used.endedAt, used.exitCode], ["one", true, null, null, null]);
    assert.deepEqual([used.screenshots, used.tabs], [1, 2]);
    assert.equal(used.pid, run.supervisor.list()[0]!.pid);
    const written = readdirSync(run.options("one").evidenceDir).reduce((sum, name) => sum + readFileSync(join(run.options("one").evidenceDir, name)).length, 0);
    assert.equal(used.evidenceBytes, written);
    assert.ok(written >= shot.bytes + logs[0]!.bytes + logs[1]!.bytes);
    assert.ok(used.requests >= 2 && used.refused >= 1, JSON.stringify(used));
    assert.deepEqual(used.dropped, { console: 0, network: 0 });
    assert.deepEqual(reports, []);

    await session.close();
    await session.close();
    await until(() => reports.length > 0);
    used = session.usage();
    assert.equal(used.ended, "closed");
    assert.ok(Date.parse(used.endedAt!) >= Date.parse(used.startedAt));
    assert.deepEqual(reports, [used]);
    assert.equal(profileThere, false, "it is reported after the profile is gone");
  });
});

test("a browser that dies, and one ended by the run's cancellation, are reported as that", { timeout: 90_000 }, async () => {
  await withPage(async (run, _web, launch) => {
    const reports: BrowserUsage[] = [];
    const ended = (usage: BrowserUsage): void => { reports.push(usage); };
    await launch("crash", { ended });
    process.kill(run.supervisor.list()[0]!.pid, "SIGKILL"); // the substitute this test just started
    await until(() => reports.length === 1);
    assert.equal(reports[0]!.ended, "crashed");

    const controller = new AbortController();
    await run.launch("cancel", { signal: controller.signal }, { managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 10_000, ended });
    controller.abort();
    await until(() => reports.length === 2);
    assert.equal(reports[1]!.ended, "cancelled");
  });
});

test("an observer that fails does not stop the browser being cleared away", { timeout: 60_000 }, async () => {
  await withPage(async (run, _web, launch) => {
    const session = await launch("one", { ended: () => { throw new Error("the observer is broken"); } });
    await session.close();
    assert.equal(existsSync(run.options("one").profileDir), false);
    assert.deepEqual(run.supervisor.list(), []);
  });
});

test("what a browser writes as evidence is bounded, and nothing is written past the bound", { timeout: 60_000 }, async () => {
  await withPage(async (run, web, launch) => {
    const session = await launch("one", { maxEvidenceBytes: 100_000 });
    await session.goto(web.origin + "/");
    let refused: unknown;
    let taken = 0;
    for (; taken < 200; taken++) {
      try { await session.screenshot(`shot ${taken}`); }
      catch (e) { refused = e; break; }
    }
    assert.equal((refused as { code: string } | undefined)?.code, "LIMIT_REACHED", `${taken} were taken`);
    assert.ok(taken > 0, "what fits within the bound is still written");
    const files = readdirSync(run.options("one").evidenceDir);
    assert.equal(files.filter((f) => f.endsWith(".png")).length, taken);
    assert.ok(session.usage().evidenceBytes <= 100_000);
    assert.equal(session.usage().screenshots, taken);
    assert.equal(await session.text("#out"), "here", "the browser itself carries on");
  });
});

test("saved logs say so when earlier entries were dropped", { timeout: 60_000 }, async () => {
  await withPage(async (run, web, launch) => {
    const session = await launch("one");
    await session.goto(web.origin + "/noisy");
    await until(() => session.console().some((e) => e.text === "line 1099"));
    assert.ok(!session.console().some((e) => e.text === "the first thing that went wrong"), "it has been pushed out");
    assert.ok(session.usage().dropped.console >= 101);
    const [saved] = await session.saveLogs("noisy");
    const entries = JSON.parse(readFileSync(join(run.root, saved!.file), "utf8")) as Array<{ text: string; from?: string }>;
    assert.equal(entries[0]!.from, "nexus");
    assert.match(entries[0]!.text, /^\d+ earlier console entries and 0 earlier network entries were dropped/);
    assert.equal(entries.at(-1)!.text, session.console().at(-1)!.text);
  });
});

test("the network log counts what it drops and what was refused", () => {
  const logs = new Logs();
  for (let i = 0; i < 2003; i++) logs.request("GET", `http://127.0.0.1/${i}`, i < 2);
  assert.deepEqual([logs.requests, logs.refused, logs.dropped, logs.network().length], [2003, 2, { console: 0, network: 3 }, 2000]);
});
