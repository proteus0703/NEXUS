// A version from NEXUS's browser folder, at launch: its files are checked before it is started, and it must report the
// version it was installed as. The made-up version's files are not programs; the SUBSTITUTE browser is started in their
// place through the host hook, so this shows NEXUS's checks and nothing about a real browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { guardBrowser } from "../../src/execution/browser-handle.ts";
import type { ProcessSpec } from "../../src/execution/process.ts";
import type { BrowserSession, EvidenceItem } from "../../src/execution/types.ts";
import { fakeInstall } from "../../testkit/browser-store.ts";
import { substituteHost } from "../../testkit/substitute.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { newRun } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
delete process.env.NEXUS_BROWSER_PATH;

test("the version in NEXUS's folder is what is started, and its screenshots say it is the managed one", { timeout: 60_000 }, async () => {
  const run = newRun();
  const store = tempDir("store-launch-");
  const planned: ProcessSpec[] = [];
  try {
    const version = fakeInstall(store.dir, "1.2.3.4");
    const start = substituteHost({ product: "Chrome/1.2.3.4" });
    const launch = createChromeLauncher({ supervisor: run.supervisor, store: store.dir, sandboxEntry: async () => true, timeoutMs: 10_000, host: (spec) => { planned.push(spec); return start(spec); } });
    const inner = await launch(run.options("one"));
    assert.equal(planned[0]!.executable, version.executable);
    assert.equal(inner.version, "Chrome/1.2.3.4");
    const adopted: EvidenceItem[] = [];
    const browser: BrowserSession = guardBrowser(inner, { allow: () => undefined, adopt: (item) => { adopted.push(item); return item; }, closed: () => undefined });
    await browser.screenshot("blank");
    assert.equal(JSON.parse(readFileSync(join(run.root, adopted[1]!.file), "utf8")).browser.kind, "managed");
    await browser.close();
  } finally { await run.cleanup(); store.cleanup(); }
});

test("files that have changed since they were installed are not started", { timeout: 60_000 }, async () => {
  const run = newRun();
  const store = tempDir("store-launch-");
  try {
    const { dir, executable } = fakeInstall(store.dir, "1.2.3.4");
    const launch = createChromeLauncher({ supervisor: run.supervisor, store: store.dir, sandboxEntry: async () => true, timeoutMs: 10_000, host: substituteHost({ product: "Chrome/1.2.3.4" }) });
    const refused = async (name: string, why: RegExp): Promise<void> => {
      await assert.rejects(launch(run.options(name)), { code: "BROWSER_FAILED", message: why }, name);
      assert.equal(existsSync(run.options(name).profileDir), false, name);
    };
    const library = join(dir, "chrome-win64", "chrome.dll");
    writeFileSync(library, "NOT A LIBRARY"); // the same size: only reading it all shows it
    await refused("library", /chrome-win64\/chrome\.dll has changed/);
    writeFileSync(library, "not a library");
    writeFileSync(executable, "NOT A PROGRAM");
    await refused("program", /chrome-win64\/chrome\.exe has changed/);
    assert.deepEqual(run.specs, []);

    writeFileSync(executable, "not a program");
    await (await launch(run.options("restored"))).close();
    // Checked again at every launch: the program, sizes, and whatever has been added that could be loaded.
    writeFileSync(executable, "NOT A PROGRAM");
    await refused("later-program", /chrome\.exe has changed/);
    writeFileSync(executable, "not a program");
    writeFileSync(join(dir, "chrome-win64", "version.dll"), "planted");
    await refused("planted", /chrome-win64\/version\.dll was not installed/);
    rmSync(join(dir, "chrome-win64", "version.dll"));
    rmSync(join(dir, "chrome-win64", "locales", "en-US.pak"));
    await refused("missing", /en-US\.pak is missing/);
    assert.equal(run.specs.length, 1, "only the launch of the files as installed started anything");
  } finally { await run.cleanup(); store.cleanup(); }
});

test("a browser that reports another version than was installed is not handed out", { timeout: 60_000 }, async () => {
  const run = newRun();
  const store = tempDir("store-launch-");
  try {
    fakeInstall(store.dir, "1.2.3.4");
    const launch = createChromeLauncher({ supervisor: run.supervisor, store: store.dir, sandboxEntry: async () => true, timeoutMs: 10_000, host: substituteHost({ product: "Chrome/1.2.3.5" }) });
    await assert.rejects(launch(run.options("other")), { code: "BROWSER_FAILED", message: /reports Chrome\/1\.2\.3\.5.*installed as 1\.2\.3\.4/ });
    assert.equal(existsSync(run.options("other").profileDir), false);
    assert.deepEqual(run.supervisor.list(), []);
  } finally { await run.cleanup(); store.cleanup(); }
});

// NEXUS-09 (decision 5): a browser of NEXUS's folder whose sandbox entry is not there is not started at all.
test("without the sandbox entry, or when it cannot be read, a browser from NEXUS's folder is not started", async () => {
  const store = tempDir("store-entry-");
  const run = newRun();
  try {
    fakeInstall(store.dir, "1.2.3.4");
    for (const sandboxEntry of [async () => false, async (): Promise<boolean> => { throw new Error("cannot be read"); }]) {
      let started = 0;
      const launch = createChromeLauncher({ supervisor: run.supervisor, store: store.dir, sandboxEntry, host: (spec) => { started++; return spec; } });
      await assert.rejects(launch(run.options("entry")), /sandbox cannot be shown to read version 1\.2\.3\.4.*tools\/browser\.ts grant/s);
      assert.equal(started, 0);
    }
  } finally { await run.cleanup(); store.cleanup(); }
});
