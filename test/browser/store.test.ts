// NEXUS's own browser folder (NEXUS-07): which version in it is used, and that nothing else ever takes its place. The files
// in these made-up versions are not programs, and nothing here starts one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserReadiness } from "../../src/browser/readiness.ts";
import { selectBrowser } from "../../src/browser/select.ts";
import { fakeInstall } from "../../testkit/browser-store.ts";
import { tempDir } from "../../testkit/tmp.ts";

delete process.env.NEXUS_BROWSER_PATH;
delete process.env.NEXUS_BROWSER_BACKEND;

const installed = (): string => "installed-chrome";
const select = (store: string, configured?: string, backend?: string) => selectBrowser(configured, installed, backend, undefined, store);

test("with nothing configured, the version in use in NEXUS's browser folder is selected", () => {
  const t = tempDir("store-");
  try {
    fakeInstall(t.dir, "1.2.3.4", { current: false });
    const two = fakeInstall(t.dir, "1.2.3.5");
    const found = select(t.dir);
    assert.deepEqual([found.kind, found.path, found.problem, found.installed?.version], ["managed", two.executable, null, "1.2.3.5"]);
    assert.match(found.detail, /Chrome for Testing 1\.2\.3\.5 in NEXUS's browser folder/);
  } finally { t.cleanup(); }
});

test("a folder with versions and none chosen selects nothing", () => {
  const t = tempDir("store-");
  try {
    fakeInstall(t.dir, "1.2.3.4", { current: false });
    const found = select(t.dir);
    assert.deepEqual([found.kind, found.path, found.problem], ["none", null, null]);
    assert.match(found.detail, /no browser is set up for NEXUS: name one with NEXUS_BROWSER_PATH/);
  } finally { t.cleanup(); }
});

test("a configured browser comes before the folder, and a wrong one is not replaced by it", () => {
  const t = tempDir("store-");
  try {
    fakeInstall(t.dir, "1.2.3.4");
    const supplied = join(t.dir, "supplied.exe");
    writeFileSync(supplied, "");
    assert.deepEqual([select(t.dir, supplied).path, select(t.dir, supplied).installed], [supplied, undefined]);
    const wrong = select(t.dir, join(t.dir, "absent.exe"));
    assert.deepEqual([wrong.kind, wrong.path], ["none", null]);
    assert.match(wrong.problem!, /absent\.exe/);
  } finally { t.cleanup(); }
});

test("the owner's choice of the installed Chrome does not use the folder", () => {
  const t = tempDir("store-");
  try {
    fakeInstall(t.dir, "1.2.3.4");
    assert.deepEqual([select(t.dir, undefined, "installed").kind, select(t.dir, undefined, "installed").path], ["installed", "installed-chrome"]);
  } finally { t.cleanup(); }
});

test("a choice that cannot be honoured selects nothing and says why: no other version and no other browser is used", () => {
  const t = tempDir("store-");
  try {
    const product = join(t.dir, "chrome-for-testing");
    fakeInstall(t.dir, "1.2.3.4", { current: false });
    const chosen = (text: string): void => writeFileSync(join(product, "current.json"), text);
    const pointer = (current: string): string => JSON.stringify({ schema: "nexus.browser-current/1", current, previous: null, changedAt: "2026-01-01T00:00:00.000Z" });
    const refused = (why: RegExp, label: string): void => {
      const found = select(t.dir);
      assert.deepEqual([found.kind, found.path], ["none", null], label);
      assert.match(found.problem!, why, label);
    };
    chosen("{ not json");
    refused(/current\.json/, "broken pointer");
    chosen(pointer("..\\..\\elsewhere"));
    refused(/current\.json/, "a pointer that is no version");
    chosen(pointer("9.9.9.9"));
    refused(/9\.9\.9\.9/, "a version that is not there");

    fakeInstall(t.dir, "1.2.3.5", { record: { version: "1.2.3.4" } });
    refused(/record/, "a record of another version");
    for (const executable of ["../1.2.3.4/chrome-win64/chrome.exe", "C:/Windows/notepad.exe", "/bin/sh", "chrome-win64/absent.exe", "chrome-win64\\chrome.exe"]) {
      fakeInstall(t.dir, "1.2.3.6", { record: { executable } });
      refused(/record|not there/, executable);
    }
    fakeInstall(t.dir, "1.2.3.7");
    rmSync(join(product, "1.2.3.7", "chrome-win64", "chrome.exe"));
    refused(/not there/, "the program is gone");
    mkdirSync(join(product, "1.2.3.7", "chrome-win64", "chrome.exe"));
    refused(/not there/, "a folder in its place");
  } finally { t.cleanup(); }
});

test("readiness says which browser would be started, its version, and what was and was not checked, without starting it", async () => {
  const t = tempDir("store-");
  try {
    const store = join(t.dir, "browsers");
    const ask = (configured?: string, backend?: string) => browserReadiness({ configured, backend, installed, store });

    let ready = await ask();
    assert.deepEqual([ready.available, ready.backend, ready.source, ready.path, ready.version], [false, "managed", null, null, null]);
    assert.match(ready.detail, /no browser is set up for NEXUS/);

    const version = fakeInstall(store, "1.2.3.4", { record: { publisher: { status: "NotSigned", signer: null } } });
    ready = await ask();
    assert.deepEqual([ready.available, ready.source, ready.path, ready.version, ready.versionFrom, ready.integrity], [true, "nexus-folder", version.executable, "1.2.3.4", "install record", "as installed"]);
    assert.match(ready.publisher, /not signed/);
    writeFileSync(join(version.dir, "chrome-win64", "chrome.dll"), "NOT A LIBRARY");
    assert.equal((await ask()).integrity, "as installed", "a quick look does not read every file");
    ready = await browserReadiness({ installed, store, full: true });
    assert.deepEqual([ready.available, ready.integrity], [false, "differs"]);
    assert.match(ready.detail, /chrome\.dll has changed/);

    const supplied = join(t.dir, "supplied", "chrome.exe");
    mkdirSync(join(t.dir, "supplied"));
    writeFileSync(supplied, "");
    ready = await ask(supplied);
    assert.deepEqual([ready.available, ready.source, ready.version, ready.integrity], [true, "configured", null, "not checked"]);
    assert.match(ready.publisher, /not checked/);
    writeFileSync(join(t.dir, "supplied", "5.6.7.8.manifest"), "");
    ready = await ask(supplied);
    assert.deepEqual([ready.version, ready.versionFrom], ["5.6.7.8", "files beside the program"]);

    ready = await ask(undefined, "installed");
    assert.deepEqual([ready.available, ready.backend, ready.source, ready.path, ready.integrity], [true, "installed", "installed", "installed-chrome", "not checked"]);
    ready = await ask(supplied, "chrome");
    assert.deepEqual([ready.available, ready.backend, ready.path], [false, "chrome", null]);
  } finally { t.cleanup(); }
});

test("the browsers a person installs for themselves do not pass as a managed one", () => {
  if (process.platform !== "win32") return;
  const t = tempDir("store-");
  const before = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = t.dir;
  try {
    for (const parts of [["Google", "Chrome", "Application", "chrome.exe"], ["Google", "Chrome SxS", "Application", "chrome.exe"], ["Google", "Chrome Beta", "Application", "chrome.exe"],
      ["Google", "Chrome Dev", "Application", "chrome.exe"], ["Microsoft", "Edge", "Application", "msedge.exe"], ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]]) {
      const personal = join(t.dir, ...parts);
      mkdirSync(join(personal, ".."), { recursive: true });
      writeFileSync(personal, "");
      const found = selectBrowser(personal, installed, "managed", undefined, t.dir);
      assert.deepEqual([found.kind, found.path], ["none", null], personal);
      assert.match(found.problem!, /personal use/, personal);
    }
  } finally {
    process.env.LOCALAPPDATA = before;
    t.cleanup();
  }
});
