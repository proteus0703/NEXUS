// The browser NEXUS drives runs in a job with memory, processor and process caps (iso R9). The browser here is the
// SUBSTITUTE, run with Node: the job and its caps are the real ones of Windows, and nothing is shown about a real browser.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type ChromeLauncherOptions } from "../../src/browser/chrome.ts";
import { inside } from "../../src/browser/profile.ts";
import type { ChromeSession } from "../../src/browser/session.ts";
import { buildJobhost, HELPER_SOURCE, readJobReport } from "../../src/isolation/jobhost.ts";
import { SUBSTITUTE_EXECUTABLE, substituteHost, type Behaviour } from "../../testkit/substitute.ts";
import { newRun, survivors, type Run } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
delete process.env.NEXUS_BROWSER_PATH;

const skip = process.platform === "win32" ? false : "Windows only";
const CAPS = { memoryMb: 768, cpuPercent: 50, processes: 32 };
const launcher = (behaviour: Behaviour = {}, extra: Partial<ChromeLauncherOptions> = {}): Partial<ChromeLauncherOptions> =>
  ({ managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(behaviour), timeoutMs: 30_000, caps: () => CAPS, ...extra });
const started = (run: Run) => run.specs.filter((s) => s.kind === "browser");

test("a browser is started in a job with its caps, its report outside the profile, and is known by its own id", { skip, timeout: 180_000 }, async () => {
  const run = newRun();
  try {
    const session = await run.launch("one", {}, launcher());
    const [spec] = started(run);
    assert.equal(basename(spec!.executable), "jobhost.exe");
    const value = (name: string): string | undefined => spec!.args[spec!.args.indexOf(name) + 1];
    assert.deepEqual(["--memory-mb", "--cpu-percent", "--processes", "--token"].map(value), ["768", "50", "32", "inherited"]);
    assert.ok(spec!.args.includes("--pass-handles"));
    const report = value("--report")!;
    const profile = run.options("one").profileDir;
    assert.ok(inside(run.root, report) && !inside(profile, report), report);
    const seen = readJobReport(report)!;
    assert.ok(seen.checked?.includes("limits"), "the helper read the caps back before the browser ran");
    await session.screenshot("page"); // the pipes reach the browser
    const [held] = run.supervisor.list();
    assert.equal(held!.workerPid, seen.pid);
    assert.notEqual(held!.pid, seen.pid);
    await session.close();
    assert.equal((session as ChromeSession).usage().pid, seen.pid, "the browser's id, not the job host's");
    assert.equal(existsSync(report), false, "the report goes with the browser");
    assert.equal(existsSync(profile), false);
    assert.deepEqual(await survivors(basename(run.root)), []);
  } finally { await run.cleanup(); }
});

test("a browser is not started when the job host cannot be had", { skip, timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    await assert.rejects(run.launch("one", {}, launcher({}, { jobhost: async () => ({ ok: false, reason: "there is no compiler here" }) })),
      { code: "BROWSER_FAILED", message: /not started without its memory, processor and process caps: there is no compiler here/ });
    assert.deepEqual(started(run), []);
    assert.equal(existsSync(run.options("one").profileDir), false);
  } finally { await run.cleanup(); }
});

test("a browser is not started when its job does not have the caps asked for", { skip, timeout: 180_000 }, async () => {
  const run = newRun();
  try {
    // A copy of the helper that sets no memory cap: what it reads back is not what was asked.
    const from = "limit.Basic.LimitFlags = 0x2000 | 0x200 | 0x8 | 0x400;";
    const text = readFileSync(HELPER_SOURCE, "utf8");
    assert.equal(text.split(from).length, 2);
    const source = join(run.root, "uncapped.cs");
    writeFileSync(source, text.replace(from, "limit.Basic.LimitFlags = 0x2000 | 0x8 | 0x400;"));
    const jobhost = () => buildJobhost(run.supervisor, { dir: join(run.root, "build"), source });
    await assert.rejects(run.launch("one", {}, launcher({ stderr: "the browser ran" }, { jobhost })), (e: Error & { code: string }) => {
      assert.equal(e.code, "BROWSER_FAILED");
      assert.match(e.message, /was not started in its job: .*limits/);
      assert.doesNotMatch(e.message, /the browser ran/);
      return true;
    });
    assert.equal(existsSync(run.options("one").profileDir), false);
  } finally { await run.cleanup(); }
});

// A real browser at its cap does not end: it stops answering (seen with Chrome for Testing 159). That is said too.
test("a browser that stops answering at its memory cap says which cap it reached", { skip, timeout: 180_000 }, async () => {
  const run = newRun();
  try {
    const session = await run.launch("one", {}, launcher({ fill: "Page.captureScreenshot" }, { caps: () => ({ ...CAPS, memoryMb: 320 }), timeoutMs: 5000 }));
    await assert.rejects(session.screenshot("page"), { code: "BROWSER_FAILED", message: /did not answer Page\.captureScreenshot.*reached its memory cap \(320 MB\)/ });
  } finally { await runAll(() => run.cleanup()); }
});

test("a browser that reaches its memory cap says which cap it reached", { skip, timeout: 180_000 }, async () => {
  const run = newRun();
  try {
    const session = await run.launch("one", {}, launcher({ hog: "Page.captureScreenshot" }, { caps: () => ({ ...CAPS, memoryMb: 320 }) }));
    await assert.rejects(session.screenshot("page"), { code: "BROWSER_FAILED", message: /ended unexpectedly.*reached its memory cap \(320 MB\)/ });
  } finally { await runAll(() => run.cleanup()); }
});

test("a browser that reaches a cap while it starts says so once", { skip, timeout: 180_000 }, async () => {
  const run = newRun();
  try {
    await assert.rejects(run.launch("one", {}, launcher({ hog: "Target.setAutoAttach" }, { caps: () => ({ ...CAPS, memoryMb: 320 }) })), (e: Error) => {
      assert.equal(e.message.match(/memory cap \(320 MB\)/g)?.length, 1, e.message);
      return true;
    });
  } finally { await runAll(() => run.cleanup()); }
});
