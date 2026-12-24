// After NEXUS was killed, the next start ends the browsers it left and removes their profiles. It may only ever touch a
// browser whose profile is inside NEXUS's own run folder and whose NEXUS is gone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createChromeLauncher, launchArgs } from "../../src/browser/chrome.ts";
import { profileOf, recoverBrowsers } from "../../src/browser/orphans.ts";
import { baseEnv, ProcessSupervisor } from "../../src/execution/process.ts";
import type { BrowserSession } from "../../src/execution/types.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { CHROME, OWNER, processesMentioning, SKIP, sleep, survivors } from "./helpers.ts";

test("only a --user-data-dir inside the run folder matches: not a personal Chrome, not a test run, not a look-alike", () => {
  const t = tempDir("orph-");
  try {
    const runs = join(t.dir, "with space", "runs");
    const profile = join(runs, "r1", "browser-1");
    mkdirSync(profile, { recursive: true });
    const chrome = "\"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe\"";
    for (const line of [
      `${chrome} --headless=new "--user-data-dir=${profile}" about:blank`,
      `${chrome} --type=renderer --user-data-dir="${profile}" --lang=en-US`,
    ]) assert.equal(profileOf(line, runs), profile, line);
    const plain = join(t.dir, "plain");
    assert.equal(profileOf(`chrome.exe --user-data-dir=${join(plain, "r1", "b")}`, plain), join(plain, "r1", "b"));

    for (const line of [
      chrome, // the owner's Chrome, as usually started
      `${chrome} --type=renderer --user-data-dir="C:\\Users\\someone\\AppData\\Local\\Google\\Chrome\\User Data"`,
      `${chrome} "--user-data-dir=${runs}"`, // the folder itself
      `${chrome} "--user-data-dir=${runs}-old\\r1\\browser-1"`,
      `${chrome} "--user-data-dir=${join(runs, "..", "elsewhere")}"`,
      `${chrome} --user-data-dir=relative\\r1`,
      `${chrome} "--disk-cache-dir=${profile}" "${profile}"`, // the path, but not as its profile
      `${chrome} "--user-data-dir=${profile}" "--user-data-dir=${join(t.dir, "other")}"`, // Chrome takes the last
      `node --test "${join(runs, "r1", "x.test.ts")}"`,
    ]) assert.equal(profileOf(line, runs), null, line);
  } finally { t.cleanup(); }
});

test("a folder that is not a place of NEXUS's own is refused", async () => {
  const supervisor = new ProcessSupervisor();
  for (const runsDir of ["C:\\", "/", "runs", ""]) await assert.rejects(recoverBrowsers({ runsDir, supervisor }), { code: "INVALID_INPUT" }, runsDir);
  assert.deepEqual(supervisor.list(), []);
});

/** A browser nobody holds the owner lock of: what a NEXUS that is gone leaves behind. */
function unowned(supervisor: ProcessSupervisor, profile: string): void {
  const home = join(profile, "nexus-home");
  mkdirSync(home, { recursive: true });
  supervisor.start({ executable: CHROME!, args: launchArgs(profile, true, 9), cwd: home, env: baseEnv(home), owner: OWNER, kind: "browser", timeoutMs: null, pipes: true });
}

test("an orphaned browser and its profile are removed; a live one and a browser elsewhere are not touched", { skip: SKIP, timeout: 90_000 }, async () => {
  const t = tempDir("orph-live-");
  const elsewhere = tempDir("orph-other-");
  const supervisor = new ProcessSupervisor();
  const runs = join(t.dir, "runs");
  let live: BrowserSession | undefined;
  try {
    const orphan = join(runs, "r-dead", "browser-1");
    const stale = join(runs, "r-older", "browser-1"); // its browser is long gone
    mkdirSync(join(stale, "nexus-home"), { recursive: true });
    mkdirSync(join(runs, "r-older", "snapshot"));
    writeFileSync(join(runs, "r-older", "snapshot", "keep.txt"), "not a profile");
    mkdirSync(join(elsewhere.dir, "not-ours", "nexus-home"), { recursive: true });
    symlinkSync(join(elsewhere.dir), join(runs, "r-link"), "junction");
    unowned(supervisor, orphan);
    unowned(supervisor, join(elsewhere.dir, "profile")); // another program's browser
    mkdirSync(join(runs, "r-live"), { recursive: true });
    mkdirSync(join(t.dir, "evidence"));
    live = await createChromeLauncher({ supervisor })({
      owner: OWNER, profileDir: join(runs, "r-live", "browser-1"), evidenceDir: join(t.dir, "evidence"), executionRoot: t.dir, headless: true, allowedOrigins: () => [],
    });
    await sleep(1500);
    assert.ok(processesMentioning(join("r-dead", "browser-1")).length > 0);

    const report = await recoverBrowsers({ runsDir: runs, supervisor });

    assert.deepEqual(report.problems, []);
    assert.deepEqual(report.survivors, []);
    assert.ok(report.killed.length > 0);
    assert.deepEqual(await survivors(join("r-dead", "browser-1")), []);
    assert.equal(existsSync(orphan), false);
    assert.equal(existsSync(stale), false);
    assert.ok(existsSync(join(runs, "r-older", "snapshot", "keep.txt")));
    assert.ok(existsSync(join(elsewhere.dir, "not-ours")), "a junction is not followed");
    assert.ok(processesMentioning(basename(elsewhere.dir)).length > 0, "the browser elsewhere still runs");
    assert.equal(await live.text("body"), "", "the live one still answers");
    assert.ok(existsSync(join(runs, "r-live", "browser-1")));
  } finally {
    await live?.close();
    await supervisor.terminateAll("test clean-up");
    t.cleanup();
    elsewhere.cleanup();
  }
});

test("after the NEXUS that opened a browser is killed, recovery leaves no process and no profile; before that it leaves all", { skip: SKIP, timeout: 90_000 }, async () => {
  const t = tempDir("orph-killed-");
  const runs = join(t.dir, "runs");
  const profile = join(runs, "r1", "browser-1");
  mkdirSync(join(runs, "r1"), { recursive: true });
  mkdirSync(join(t.dir, "evidence"));
  const source = pathToFileURL(join(fileURLToPath(new URL("../../src/", import.meta.url)))).href;
  const program = join(t.dir, "other-nexus.mjs");
  writeFileSync(program, `
    import { createChromeLauncher } from "${source}browser/chrome.ts";
    import { ProcessSupervisor } from "${source}execution/process.ts";
    await createChromeLauncher({ supervisor: new ProcessSupervisor() })({
      owner: ${JSON.stringify(OWNER)}, profileDir: ${JSON.stringify(profile)}, evidenceDir: ${JSON.stringify(join(t.dir, "evidence"))},
      executionRoot: ${JSON.stringify(t.dir)}, headless: true, allowedOrigins: () => [],
    });
    console.log("ready");
    setInterval(() => {}, 1000);
  `);
  const nexus = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", program], { stdio: ["ignore", "pipe", "inherit"] });
  const supervisor = new ProcessSupervisor();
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
  } finally {
    nexus.kill("SIGKILL");
    await supervisor.terminateAll("test clean-up");
    t.cleanup();
  }
});

test("looking for orphans leaves nothing behind in the run folder", async () => {
  const t = tempDir("orph-clean-");
  try {
    const report = await recoverBrowsers({ runsDir: t.dir, supervisor: new ProcessSupervisor() });
    assert.deepEqual(report, { killed: [], removed: [], survivors: [], problems: [] });
    await sleep(500);
    assert.deepEqual(readdirSync(t.dir), []);
  } finally { t.cleanup(); }
});
