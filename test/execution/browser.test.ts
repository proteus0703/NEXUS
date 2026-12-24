// How a session hands a browser to a run. The browser itself is a fake here: src/browser has its own tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { BrowserLaunchOptions, BrowserLauncher, BrowserSession, EvidenceItem } from "../../src/execution/types.ts";
import { owner, setup, until } from "./helpers.ts";

interface Fake { opts: BrowserLaunchOptions; calls: string[]; closed: number; screenshotFile?: string }

function fakes() {
  const launched: Fake[] = [];
  const launcher: BrowserLauncher = async (opts) => {
    const fake: Fake = { opts, calls: [], closed: 0 };
    launched.push(fake);
    const evidence = (label: string): EvidenceItem => {
      const file = fake.screenshotFile ?? join(opts.evidenceDir, `${label}.png`);
      mkdirSync(opts.evidenceDir, { recursive: true });
      writeFileSync(join(opts.evidenceDir, `${label}.png`), "PNG");
      return { id: "browser-1", kind: "screenshot", label, file: relative(opts.executionRoot, file), sha256: "not-checked", bytes: 0, createdAt: "2026-01-01T00:00:00.000Z" };
    };
    const call = async (name: string): Promise<void> => { fake.calls.push(name); };
    const session: BrowserSession = {
      version: "fake/1",
      goto: (url) => call(`goto ${url}`), click: (s) => call(`click ${s}`), type: (s, t) => call(`type ${s} ${t}`), press: (k) => call(`press ${k}`),
      text: async (s) => `text of ${s}`, waitFor: (s) => call(`waitFor ${s}`), setViewport: (w, h) => call(`viewport ${w}x${h}`),
      screenshot: async (label) => evidence(label),
      newTab: async () => "tab-2", selectTab: (id) => call(`select ${id}`), closeTab: (id) => call(`closeTab ${id}`),
      tabs: async () => [{ id: "tab-1", url: "about:blank", title: "", active: true }],
      console: () => [{ level: "log", text: "hi", at: "now" }], network: () => [],
      saveLogs: async (label) => [evidence(`${label}-console`), evidence(`${label}-network`)],
      close: async () => { fake.closed++; },
    };
    return session;
  };
  return { launched, launcher };
}

const ANNOUNCE = `import { createServer } from "node:http"; for (const m of process.argv.slice(2).join("").matchAll(/http:\\/\\/127\\.0\\.0\\.1:(\\d+)/g)) { const port = Number(m[1]); if (port < 1 || port > 65535) continue; const s = createServer(); await new Promise((done) => { s.once("error", done); s.listen(port, "127.0.0.1", done); }); } console.log(process.argv[2]); setInterval(() => {}, 1000);`;
const FILES = { "package.json": `{"type":"module"}`, "announce.js": ANNOUNCE };

function project(options: Parameters<typeof setup>[0] = {}) {
  const f = fakes();
  const s = setup({ launchBrowser: f.launcher, ...options });
  s.host.createWorkspace("P1", FILES);
  return { ...s, ...f };
}

test("the launcher gets a new profile and the evidence folder of this run, and only this run's server origins", async () => {
  const s = project();
  s.host.createWorkspace("P2", FILES);
  const one = await s.host.openSession(owner());
  const two = await s.host.openSession(owner("P2"));
  await two.startServer({ script: "announce.js", args: ["http://127.0.0.1:45002"] });
  await one.openBrowser();
  const [first] = s.launched;
  assert.deepEqual(first!.opts.owner, owner());
  assert.equal(first!.opts.headless, true);
  assert.equal(first!.opts.executionRoot, s.root);
  assert.equal(first!.opts.evidenceDir, join(s.root, "evidence", "P1", "RUN-P1-implementer"));
  assert.ok(first!.opts.profileDir.startsWith(join(s.root, "runs", "RUN-P1-implementer")));
  assert.deepEqual(readdirSync(first!.opts.profileDir), []);
  assert.deepEqual(first!.opts.allowedOrigins(), []);
  const server = await one.startServer({ script: "announce.js", args: ["http://127.0.0.1:45001"] });
  assert.deepEqual(first!.opts.allowedOrigins(), ["http://127.0.0.1:45001"], "a server started later is covered");
  await server.stop();
  assert.deepEqual(first!.opts.allowedOrigins(), []);
  await one.openBrowser({ headless: false });
  assert.equal(s.launched[1]!.opts.headless, false);
  assert.notEqual(s.launched[1]!.opts.profileDir, first!.opts.profileDir);
  await s.cleanup();
});

test("calls reach the browser, and its evidence is indexed with the hash of the file itself", async () => {
  const s = project();
  const session = await s.host.openSession(owner("P1", "reviewer"));
  const browser = await session.openBrowser();
  assert.equal(browser.version, "fake/1");
  await browser.goto("about:blank");
  await browser.click("#a");
  await browser.type("#b", "c");
  await browser.press("Enter");
  await browser.waitFor("#d");
  await browser.setViewport(400, 800);
  await browser.selectTab(await browser.newTab());
  await browser.closeTab("tab-2");
  assert.deepEqual(s.launched[0]!.calls, ["goto about:blank", "click #a", "type #b c", "press Enter", "waitFor #d", "viewport 400x800", "select tab-2", "closeTab tab-2"]);
  assert.equal(await browser.text("h1"), "text of h1");
  assert.equal((await browser.tabs()).length, 1);
  assert.equal(browser.console()[0]!.text, "hi");
  assert.deepEqual(browser.network(), []);
  const shot = await browser.screenshot("home");
  const logs = await browser.saveLogs("end");
  assert.equal(shot.bytes, 3);
  assert.match(shot.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(session.evidence().map((e) => e.id), [shot.id, ...logs.map((l) => l.id)]);
  assert.equal(s.host.readEvidence("P1", shot.id).data.toString(), "PNG");
  await s.cleanup();
});

test("evidence a browser claims outside this run's evidence folder is not indexed", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const browser = await session.openBrowser();
  s.launched[0]!.screenshotFile = join(s.root, "execution.db");
  await assert.rejects(browser.screenshot("x"), { code: "PATH_REFUSED" });
  assert.equal(session.evidence().length, 0);
  await s.cleanup();
});

test("closing the session closes the browser, removes its profile and refuses further browser calls", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const kept = await session.openBrowser();
  const other = await session.openBrowser();
  await other.close();
  await other.close();
  assert.equal(s.launched[1]!.closed, 1);
  await session.close();
  assert.equal(s.launched[0]!.closed, 1);
  assert.equal(existsSync(s.launched[0]!.opts.profileDir), false);
  assert.equal(s.launched[0]!.opts.signal?.aborted, true);
  await assert.rejects(kept.goto("about:blank"), { code: "SESSION_CLOSED" });
  assert.throws(() => kept.console(), { code: "SESSION_CLOSED" });
  assert.deepEqual(s.host.records({ kind: "browser" }).map((r) => r.outcome), ["closed", "closed"]);
  await s.cleanup();
});

test("a browser needs the browser permission, a launcher, and a launch that works; sessions have a limit", async () => {
  const s = project();
  const architect = await s.host.openSession(owner("P1", "architect"));
  await assert.rejects(architect.openBrowser(), { code: "PERMISSION_DENIED" });
  const session = await s.host.openSession(owner());
  const browser = await session.openBrowser();
  await session.openBrowser();
  await assert.rejects(session.openBrowser(), { code: "LIMIT_REACHED" });
  s.host.restrict("P1", "implementer", { browser: false });
  await assert.rejects(session.openBrowser(), { code: "PERMISSION_DENIED" });
  await assert.rejects(browser.goto("about:blank"), { code: "PERMISSION_DENIED" }, "also for a browser already open");
  assert.equal(s.launched.length, 2);
  await s.cleanup();

  const without = project({ launchBrowser: undefined });
  await assert.rejects((await without.host.openSession(owner())).openBrowser(), { code: "BROWSER_FAILED" });
  await without.cleanup();

  const broken = project({ launchBrowser: async () => { throw new Error("no browser here"); } });
  await assert.rejects((await broken.host.openSession(owner())).openBrowser(), { code: "BROWSER_FAILED", message: /no browser here/ });
  assert.equal(broken.host.records({ kind: "browser" })[0]!.outcome, "BROWSER_FAILED");
  await broken.cleanup();
});

test("cancelling during a launch rejects it, and the browser that appears later is closed", async () => {
  const f = fakes();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => { release = r; });
  const s = project({ launchBrowser: async (opts) => { await gate; return f.launcher(opts); } });
  const cancel = new AbortController();
  const session = await s.host.openSession(owner(), { signal: cancel.signal });
  const opening = session.openBrowser();
  cancel.abort();
  await assert.rejects(opening, { code: "EXECUTION_CANCELLED" });
  release();
  await until(() => f.launched[0]?.closed === 1);
  await session.close();
  await s.cleanup();
});

test("a browser that cannot be closed does not keep the run's other browsers or its folder", async () => {
  const f = fakes();
  const s = project({
    launchBrowser: async (opts) => {
      const browser = await f.launcher(opts);
      if (f.launched.length === 1) browser.close = async () => { throw new Error("the browser is stuck"); };
      return browser;
    },
  });
  const cancel = new AbortController();
  const session = await s.host.openSession(owner(), { signal: cancel.signal });
  await session.openBrowser();
  await session.openBrowser();
  cancel.abort();
  await session.close();
  assert.equal(f.launched[1]!.closed, 1);
  assert.deepEqual(readdirSync(join(s.root, "runs")), []);
  assert.deepEqual(s.host.records({ kind: "browser" }).map((r) => r.outcome).sort(), ["closed", "failed"]);
  await s.cleanup();
});
