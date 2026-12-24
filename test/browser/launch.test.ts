// Lifecycle of a NEXUS-managed Chrome: throwaway profile, pipe transport, nothing left behind.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { basename, dirname, join } from "node:path";
import { createChromeLauncher, findChrome } from "../../src/browser/chrome.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import type { BrowserSession } from "../../src/execution/types.ts";
import { newRun, processesMentioning, SKIP, survivors } from "./helpers.ts";

const marker = (root: string): string => basename(root);

test("findChrome names an installed Chrome executable", { skip: SKIP }, () => {
  const found = findChrome();
  assert.ok(found !== null && existsSync(found));
});

test("a session uses a new profile inside the run, and close() removes it and every process of the launch", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const session = await run.launch();
    const profile = run.options().profileDir;
    assert.match(session.version, /Chrome\/\d+\./);
    assert.ok(existsSync(profile));
    assert.ok(processesMentioning(marker(run.root)).length > 0, "the listing must be able to see the launch");
    await session.close();
    await session.close();
    assert.equal(existsSync(profile), false);
    assert.deepEqual(await survivors(marker(run.root)), []);
    assert.deepEqual(run.supervisor.list(), []);
    await assert.rejects(session.text("body"), { code: "BROWSER_FAILED" });
  } finally { await run.cleanup(); }
});

test("Chrome is started through the supervisor over a pipe, without a port, personal profile or inherited environment", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    await run.launch();
    assert.equal(run.specs.length, 1);
    const spec = run.specs[0]!;
    assert.equal(spec.kind, "browser");
    assert.equal(spec.pipes, true);
    assert.ok(spec.args.includes("--remote-debugging-pipe"));
    assert.ok(spec.args.includes("--headless=new"));
    assert.ok(spec.args.includes(`--user-data-dir=${run.options().profileDir}`));
    for (const flag of ["--disable-sync", "--disable-extensions", "--disable-component-update", "--disable-background-networking", "--disable-default-apps", "--no-first-run", "--metrics-recording-only",
      // NEXUS-06: the only way out is the session's gate, with nothing allowed past it (was: a dead proxy and a loopback bypass).
      "--proxy-bypass-list=<-loopback>", "--disable-quic", "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1 , EXCLUDE ::1"]) {
      assert.ok(spec.args.includes(flag), flag);
    }
    const proxies = spec.args.filter((a) => a.startsWith("--proxy-"));
    assert.equal(proxies.length, 2, proxies.join(" "));
    assert.match(spec.args.find((a) => a.startsWith("--proxy-server="))!, /^--proxy-server=127\.0\.0\.1:\d{4,5}$/);
    assert.ok(!spec.args.some((a) => /^--(remote-debugging-port|profile-directory|no-sandbox)/.test(a)), spec.args.join(" "));
    for (const name of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP"]) assert.ok(spec.env[name]!.startsWith(run.root), name);
  } finally { await run.cleanup(); }
});

test("a profile directory that is not empty or not inside the execution root is refused and left untouched", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const launch = createChromeLauncher({ supervisor: run.supervisor });
    const used = join(run.root, "used");
    mkdirSync(used, { recursive: true });
    writeFileSync(join(used, "Cookies"), "someone's");
    await assert.rejects(launch(run.options("a", { profileDir: used })), { code: "BROWSER_FAILED" });
    assert.ok(existsSync(join(used, "Cookies")));
    for (const outside of [join(dirname(run.root), `outside-${basename(run.root)}`), run.root, join(run.root, "..", "..", "elsewhere")]) {
      await assert.rejects(launch(run.options("b", { profileDir: outside })), { code: "BROWSER_FAILED" }, outside);
    }
    await assert.rejects(launch(run.options("c", { evidenceDir: dirname(run.root) })), { code: "BROWSER_FAILED" });
    await assert.rejects(launch(run.options("d", { evidenceDir: join(run.options("d").profileDir, "evidence") })), { code: "BROWSER_FAILED" });
    assert.deepEqual(run.specs, []);
  } finally { await run.cleanup(); }
});

test("directories that are not what they seem are BROWSER_FAILED: a file, a junction out of the root", { skip: SKIP }, async () => {
  const run = newRun();
  const outside = newRun();
  try {
    writeFileSync(join(run.root, "a-file"), "x");
    await assert.rejects(run.launch("a", { profileDir: join(run.root, "a-file") }), { code: "BROWSER_FAILED" });
    symlinkSync(outside.root, join(run.root, "link"), "junction");
    await assert.rejects(run.launch("b", { profileDir: join(run.root, "link", "profile") }), { code: "BROWSER_FAILED" });
    assert.equal(existsSync(join(outside.root, "profile")), false);
    assert.deepEqual(run.specs, []);
    const session = await run.launch("c", { evidenceDir: join(run.root, "a-file") });
    await assert.rejects(session.screenshot("x"), { code: "BROWSER_FAILED" });
    await assert.rejects(session.saveLogs("x"), { code: "BROWSER_FAILED" });
  } finally { await runAll(() => run.cleanup(), () => outside.cleanup()); }
});

test("without a browser set up, a launch is refused saying what to do, and nothing is started or created", async () => {
  delete process.env.NEXUS_BROWSER_BACKEND;
  const run = newRun();
  try {
    const launch = createChromeLauncher({ supervisor: run.supervisor, managed: join(run.root, "absent-browser.exe") });
    await assert.rejects(launch(run.options()), { code: "BROWSER_FAILED", message: /no browser is set up for NEXUS: name one with NEXUS_BROWSER_PATH/ });
    assert.deepEqual(run.specs, []);
    assert.equal(existsSync(run.options().profileDir), false);
  } finally { await run.cleanup(); }
});

test("an executable that cannot start is BROWSER_FAILED and the profile is removed", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const launch = createChromeLauncher({ supervisor: run.supervisor, executable: join(run.root, "no-such-chrome.exe") });
    await assert.rejects(launch(run.options()), { code: "BROWSER_FAILED" });
    assert.equal(existsSync(run.options().profileDir), false);
  } finally { await run.cleanup(); }
});

test("an abort ends the browser, removes the profile and refuses further use", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const before = new AbortController();
    before.abort();
    await assert.rejects(run.launch("early", { signal: before.signal }), { code: "EXECUTION_CANCELLED" });
    assert.deepEqual(run.specs, []);

    const during = new AbortController();
    const starting = run.launch("during", { signal: during.signal });
    during.abort();
    await assert.rejects(starting, { code: "EXECUTION_CANCELLED" });
    assert.equal(existsSync(run.options("during").profileDir), false);

    const later = new AbortController();
    const session = await run.launch("later", { signal: later.signal });
    later.abort();
    assert.deepEqual(await survivors(marker(run.root)), []);
    await assert.rejects(session.text("body"), { code: "EXECUTION_CANCELLED" });
    await session.close();
    assert.equal(existsSync(run.options("later").profileDir), false);
  } finally { await run.cleanup(); }
});

const gatePort = (args: readonly string[]): number => Number(args.find((a) => a.startsWith("--proxy-server="))!.split(":").pop());
const listening = (port: number): Promise<boolean> => new Promise((resolve) => {
  const req = request({ host: "127.0.0.1", port, path: "/", agent: false });
  req.on("error", (e: NodeJS.ErrnoException) => resolve(e.code !== "ECONNREFUSED"));
  req.on("response", () => resolve(true));
  req.end();
});

test("every session has its own gate, which ends with it", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const one = await run.launch("one");
    await run.launch("two");
    const ports = run.specs.map((s) => gatePort(s.args));
    assert.notEqual(ports[0], ports[1]);
    assert.deepEqual([await listening(ports[0]!), await listening(ports[1]!)], [true, true]);
    await one.close();
    assert.deepEqual([await listening(ports[0]!), await listening(ports[1]!)], [false, true]);
  } finally { await run.cleanup(); }
});

test("no more browsers at once than the limit, also when asked for together; a browser that is gone frees its place", { skip: SKIP }, async () => {
  const run = newRun();
  const launch = createChromeLauncher({ supervisor: run.supervisor, maxBrowsers: 2 });
  const open: BrowserSession[] = [];
  const start = async (name: string): Promise<BrowserSession> => {
    const session = await launch(run.options(name));
    open.push(session);
    return session;
  };
  try {
    const together = await Promise.allSettled(["a", "b", "c"].map(start));
    assert.deepEqual(together.map((r) => r.status), ["fulfilled", "fulfilled", "rejected"]);
    assert.equal((together[2] as PromiseRejectedResult).reason.code, "LIMIT_REACHED");
    assert.equal(run.specs.length, 2, "the refused browser was never started");
    assert.equal(existsSync(run.options("c").profileDir), false);

    await (together[0] as PromiseFulfilledResult<BrowserSession>).value.close(); // "a", whichever started first
    await start("d"); // closed
    await run.supervisor.terminate({ runId: "b" });
    await start("e"); // ended on its own
    await assert.rejects(start("f"), { code: "LIMIT_REACHED" });
  } finally { await runAll(...open.map((s) => () => s.close()), () => run.cleanup()); }
});

test("a launch that fails takes no place", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const broken = createChromeLauncher({ supervisor: run.supervisor, maxBrowsers: 1, executable: join(run.root, "no-such-chrome.exe") });
    for (const name of ["a", "b", "c"]) await assert.rejects(broken(run.options(name)), { code: "BROWSER_FAILED" }, name);
  } finally { await run.cleanup(); }
});

test("a limit that is not a whole number of browsers is refused, not treated as none", () => {
  const supervisor = new ProcessSupervisor();
  for (const maxBrowsers of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2" as unknown as number]) {
    assert.throws(() => createChromeLauncher({ supervisor, maxBrowsers }), { code: "INVALID_INPUT" }, String(maxBrowsers));
  }
});

// What the gate refuses lands in the run's network log, which is evidence about the application: the browser's own calls
// must not read as the application's. Chrome is told not to make them; its account lookup cannot be turned off, is
// refused like everything else, and is labelled as the browser's own.
test("a browser left alone adds nothing to the network log but its own refused account lookup, labelled so", { skip: SKIP, timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    const session = await run.launch();
    await new Promise((r) => setTimeout(r, 15_000));
    const others = session.network().filter((n) => !(n.url === "accounts.google.com:443" && n.blocked && /Chrome's own/.test(n.failure ?? "")));
    assert.deepEqual(others.map((n) => `${n.url.replace(/\?.*/, "")} ${n.failure}`), []);
  } finally { await run.cleanup(); }
});
