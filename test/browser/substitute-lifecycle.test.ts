// Launch, limits, endings and clean-up against the SUBSTITUTE browser (testkit/substitute-browser.ts). These show NEXUS's
// side: what it starts, what it removes and what it reports. They show nothing about a real browser; the tests that need
// one (launch.test.ts and the rest) stay skipped as BLOCKED.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createChromeLauncher, launchArgs, type ChromeLauncherOptions } from "../../src/browser/chrome.ts";
import { recoverBrowsers } from "../../src/browser/orphans.ts";
import { baseEnv, ProcessSupervisor } from "../../src/execution/process.ts";
import type { BrowserSession } from "../../src/execution/types.ts";
import { SUBSTITUTE_EXECUTABLE, substituteHost, type Behaviour } from "../../testkit/substitute.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { newRun, OWNER, processesMentioning, sleep, survivors } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
delete process.env.NEXUS_BROWSER_PATH;

const launcher = (behaviour: Behaviour = {}): Partial<ChromeLauncherOptions> => ({ managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(behaviour), timeoutMs: 10_000 });
const marker = (root: string): string => basename(root);

test("close() removes the profile and every process of the launch, the browser's own further processes included", { timeout: 90_000 }, async () => {
  const run = newRun();
  try {
    const session = await run.launch("one", {}, launcher({ helpers: 2 }));
    const profile = run.options().profileDir;
    assert.ok(existsSync(profile));
    assert.ok(processesMentioning(marker(run.root)).length >= 3, "the browser and its two further processes are seen");
    await session.close();
    await session.close();
    assert.equal(existsSync(profile), false);
    assert.deepEqual(await survivors(marker(run.root)), []);
    assert.deepEqual(run.supervisor.list(), []);
    await assert.rejects(session.text("body"), { code: "BROWSER_FAILED", message: /closed/ });
  } finally { await run.cleanup(); }
});

test("the launch uses a pipe and a profile of the run, is headless or visible as asked, and never turns the sandbox off", { timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    await run.launch("hidden", {}, launcher());
    await run.launch("seen", { headless: false }, launcher());
    const [hidden, seen] = run.specs;
    for (const [spec, name] of [[hidden!, "hidden"], [seen!, "seen"]] as const) {
      assert.ok(spec.args.includes("--remote-debugging-pipe"));
      assert.ok(spec.args.includes(`--user-data-dir=${run.options(name).profileDir}`));
      assert.ok(!spec.args.some((a) => /^--(remote-debugging-port|profile-directory|no-sandbox|single-process|no-zygote)/.test(a)), spec.args.join(" "));
      for (const variable of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP"]) assert.ok(spec.env[variable]!.startsWith(run.options(name).profileDir), variable);
    }
    assert.ok(hidden!.args.includes("--headless=new"));
    assert.ok(!seen!.args.some((a) => a.startsWith("--headless")));
  } finally { await run.cleanup(); }
});

const gatePort = (args: readonly string[]): number => Number(args.find((a) => a.startsWith("--proxy-server="))!.split(":").pop());
const listening = (port: number): Promise<boolean> => new Promise((resolve) => {
  const req = request({ host: "127.0.0.1", port, path: "/", agent: false });
  req.on("error", (e: NodeJS.ErrnoException) => resolve(e.code !== "ECONNREFUSED"));
  req.on("response", () => resolve(true));
  req.end();
});

test("every run has a profile and a gate of its own, gone when its browser is closed", { timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    const one = await run.launch("one", {}, launcher());
    await run.launch("two", {}, launcher());
    const ports = run.specs.map((s) => gatePort(s.args));
    assert.notEqual(ports[0], ports[1]);
    assert.notEqual(run.options("one").profileDir, run.options("two").profileDir);
    assert.deepEqual([await listening(ports[0]!), await listening(ports[1]!)], [true, true]);
    await one.close();
    assert.deepEqual([await listening(ports[0]!), await listening(ports[1]!)], [false, true]);
    assert.deepEqual([existsSync(run.options("one").profileDir), existsSync(run.options("two").profileDir)], [false, true]);
  } finally { await run.cleanup(); }
});

test("a profile directory that is not empty or not inside the execution root is refused and left untouched", { timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    const launch = createChromeLauncher({ supervisor: run.supervisor, ...launcher() });
    const used = join(run.root, "used");
    mkdirSync(used, { recursive: true });
    writeFileSync(join(used, "Cookies"), "someone's");
    await assert.rejects(launch(run.options("a", { profileDir: used })), { code: "BROWSER_FAILED" });
    assert.ok(existsSync(join(used, "Cookies")));
    for (const outside of [join(dirname(run.root), `outside-${basename(run.root)}`), run.root, join(run.root, "..", "..", "elsewhere")]) {
      await assert.rejects(launch(run.options("b", { profileDir: outside })), { code: "BROWSER_FAILED" }, outside);
    }
    await assert.rejects(launch(run.options("c", { evidenceDir: dirname(run.root) })), { code: "BROWSER_FAILED" });
    assert.deepEqual(run.specs, []);
  } finally { await run.cleanup(); }
});

test("an abort before, during and after the start ends the browser, removes the profile and refuses further use", { timeout: 90_000 }, async () => {
  const run = newRun();
  try {
    const before = new AbortController();
    before.abort();
    await assert.rejects(run.launch("early", { signal: before.signal }, launcher()), { code: "EXECUTION_CANCELLED" });
    assert.deepEqual(run.specs, []);

    const during = new AbortController();
    const starting = run.launch("during", { signal: during.signal }, launcher());
    during.abort();
    await assert.rejects(starting, { code: "EXECUTION_CANCELLED" });
    assert.equal(existsSync(run.options("during").profileDir), false);

    const later = new AbortController();
    const session = await run.launch("later", { signal: later.signal }, launcher({ helpers: 1 }));
    later.abort();
    assert.deepEqual(await survivors(marker(run.root)), []);
    await assert.rejects(session.text("body"), { code: "EXECUTION_CANCELLED" });
    await session.close();
    assert.equal(existsSync(run.options("later").profileDir), false);
  } finally { await run.cleanup(); }
});

test("no more browsers at once than the limit, also when asked for together; a browser that is gone frees its place", { timeout: 90_000 }, async () => {
  const run = newRun();
  const launch = createChromeLauncher({ supervisor: run.supervisor, maxBrowsers: 2, ...launcher() });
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
    await (together[0] as PromiseFulfilledResult<BrowserSession>).value.close();
    await start("d"); // closed
    await run.supervisor.terminate({ runId: "b" });
    await start("e"); // ended on its own
    await assert.rejects(start("f"), { code: "LIMIT_REACHED" });
  } finally { await runAll(...open.map((s) => () => s.close()), () => run.cleanup()); }
});

test("a browser killed from outside is reported as a crash, also in the middle of a wait, and leaves nothing behind", { timeout: 90_000 }, async () => {
  const run = newRun();
  try {
    const session = (await run.launch("victim", {}, launcher({ helpers: 1 }))) as BrowserSession & { crashed: Promise<string> };
    const waiting = assert.rejects(session.waitFor("#never", { timeoutMs: 20_000 }), { code: "BROWSER_FAILED", message: /ended unexpectedly/ });
    await sleep(100);
    process.kill(run.supervisor.list()[0]!.pid); // the one this test just started
    assert.match(await session.crashed, /ended unexpectedly/);
    await waiting;
    assert.ok(session.console().some((e) => e.from === "nexus" && e.level === "error" && /ended unexpectedly/.test(e.text)));
    await session.close();
    assert.equal(existsSync(run.options("victim").profileDir), false);
  } finally { await run.cleanup(); }
});

test("an orphaned browser and its profile are removed; a live one and one elsewhere are not touched", { timeout: 90_000 }, async () => {
  const t = tempDir("orph-sub-");
  const elsewhere = tempDir("orph-sub-other-");
  const supervisor = new ProcessSupervisor();
  const runs = join(t.dir, "runs");
  // Recovery looks for processes named like the configured browser: here the substitute is Node.
  process.env.NEXUS_BROWSER_PATH = SUBSTITUTE_EXECUTABLE;
  const start = substituteHost();
  /** A browser nobody holds the owner lock of: what a NEXUS that is gone leaves behind. */
  const unowned = (profile: string): void => {
    const home = join(profile, "nexus-home");
    mkdirSync(home, { recursive: true });
    supervisor.start(start({ executable: SUBSTITUTE_EXECUTABLE, args: launchArgs(profile, true, 9), cwd: home, env: baseEnv(home), owner: OWNER, kind: "browser", timeoutMs: null, pipes: true }));
  };
  let live: BrowserSession | undefined;
  try {
    const orphan = join(runs, "r-dead", "browser-1");
    unowned(orphan);
    unowned(join(elsewhere.dir, "profile"));
    mkdirSync(join(runs, "r-live"), { recursive: true });
    mkdirSync(join(t.dir, "evidence"));
    live = await createChromeLauncher({ supervisor, ...launcher() })({
      owner: OWNER, profileDir: join(runs, "r-live", "browser-1"), evidenceDir: join(t.dir, "evidence"), executionRoot: t.dir, headless: true, allowedOrigins: () => [],
    });
    await sleep(1000);
    assert.ok(processesMentioning(join("r-dead", "browser-1")).length > 0);

    const report = await recoverBrowsers({ runsDir: runs, supervisor });

    assert.deepEqual([report.problems, report.survivors], [[], []]);
    assert.ok(report.killed.length > 0);
    assert.deepEqual(await survivors(join("r-dead", "browser-1")), []);
    assert.equal(existsSync(orphan), false);
    assert.ok(processesMentioning(basename(elsewhere.dir)).length > 0, "the browser elsewhere still runs");
    assert.equal(await live.text("body"), "", "the live one still answers");
  } finally {
    delete process.env.NEXUS_BROWSER_PATH;
    await runAll(() => live?.close(), () => supervisor.terminateAll("test clean-up"), t.cleanup, elsewhere.cleanup);
  }
});

test("after the NEXUS that opened a browser is killed, recovery leaves no process and no profile; before that it leaves all", { timeout: 90_000 }, async () => {
  const t = tempDir("orph-sub-killed-");
  const runs = join(t.dir, "runs");
  const profile = join(runs, "r1", "browser-1");
  mkdirSync(join(runs, "r1"), { recursive: true });
  mkdirSync(join(t.dir, "evidence"));
  const at = (path: string): string => pathToFileURL(fileURLToPath(new URL(path, import.meta.url))).href;
  const program = join(t.dir, "other-nexus.mjs");
  writeFileSync(program, `
    import { createChromeLauncher } from "${at("../../src/browser/chrome.ts")}";
    import { ProcessSupervisor } from "${at("../../src/execution/process.ts")}";
    import { SUBSTITUTE_EXECUTABLE, substituteHost } from "${at("../../testkit/substitute.ts")}";
    await createChromeLauncher({ supervisor: new ProcessSupervisor(), managed: SUBSTITUTE_EXECUTABLE, host: substituteHost({ helpers: 1 }) })({
      owner: ${JSON.stringify(OWNER)}, profileDir: ${JSON.stringify(profile)}, evidenceDir: ${JSON.stringify(join(t.dir, "evidence"))},
      executionRoot: ${JSON.stringify(t.dir)}, headless: true, allowedOrigins: () => [],
    });
    console.log("ready");
    setInterval(() => {}, 1000);
  `);
  const nexus = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", program], { stdio: ["ignore", "pipe", "inherit"] });
  const supervisor = new ProcessSupervisor();
  process.env.NEXUS_BROWSER_PATH = SUBSTITUTE_EXECUTABLE;
  try {
    await new Promise<void>((resolve, reject) => {
      nexus.stdout.on("data", (d) => { if (String(d).includes("ready")) resolve(); });
      nexus.on("exit", (code) => reject(new Error(`ended early: ${code}`)));
    });
    const untouched = await recoverBrowsers({ runsDir: runs, supervisor });
    assert.deepEqual([untouched.killed, untouched.removed], [[], []], "its NEXUS is alive");
    assert.ok(existsSync(profile));

    const gone = new Promise((r) => nexus.once("exit", r));
    nexus.kill("SIGKILL");
    await gone;
    await sleep(500);

    const report = await recoverBrowsers({ runsDir: runs, supervisor });
    assert.deepEqual([report.problems, report.survivors], [[], []]);
    assert.equal(existsSync(profile), false);
    assert.deepEqual(await survivors(basename(t.dir)), []);
    assert.deepEqual(readdirSync(join(runs, "r1")), []);
  } finally {
    delete process.env.NEXUS_BROWSER_PATH;
    nexus.kill("SIGKILL");
    await supervisor.terminateAll("test clean-up");
    t.cleanup();
  }
});
