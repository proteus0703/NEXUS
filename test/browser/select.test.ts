// Which browser NEXUS starts: the one configured for it (meant for a Chrome for Testing), and nothing else. The Google Chrome
// installed for a person's own use is started only when the owner asks for it by name (NEXUS-07). Never a download.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findChrome, selectBrowser } from "../../src/browser/select.ts";
import { tempDir } from "../../testkit/tmp.ts";

// What this computer is configured with must not decide these tests.
delete process.env.NEXUS_BROWSER_PATH;
delete process.env.NEXUS_BROWSER_BACKEND;

const installed = (): string => "installed-chrome";
// A folder that is never there, so that a version this computer has in NEXUS's browser folder does not decide these tests.
const NO_STORE = join(import.meta.dirname, "no-such-store");

test("a configured browser that is there is preferred over the installed one", () => {
  const t = tempDir("sel-");
  try {
    const managed = join(t.dir, "chrome.exe");
    writeFileSync(managed, "");
    assert.deepEqual(selectBrowser(managed, () => "installed-chrome"), { kind: "managed", path: managed, problem: null, detail: `the browser NEXUS was configured with: ${managed}` });
  } finally { t.cleanup(); }
});

test("without a configured browser there is none: the installed Chrome is not even looked for", () => {
  for (const unset of [undefined, "", "   "]) {
    for (const backend of [undefined, "", "managed"]) {
      let looked = 0;
      const found = selectBrowser(unset, () => { looked++; return "installed-chrome"; }, backend, undefined, NO_STORE);
      assert.deepEqual([found.kind, found.path, found.problem, looked], ["none", null, null, 0]);
      assert.match(found.detail, /no browser is set up for NEXUS/);
    }
  }
});

test("the installed Chrome is used only when the owner asks for it by name", () => {
  const found = selectBrowser(undefined, installed, "installed");
  assert.deepEqual([found.kind, found.path, found.problem], ["installed", "installed-chrome", null]);
  const none = selectBrowser(undefined, () => null, "installed");
  assert.deepEqual([none.kind, none.path], ["none", null]);
  assert.match(none.detail, /not installed/);
});

test("the choice is read from NEXUS_BROWSER_BACKEND", () => {
  process.env.NEXUS_BROWSER_BACKEND = "installed";
  try { assert.equal(selectBrowser(undefined, installed).kind, "installed"); }
  finally { delete process.env.NEXUS_BROWSER_BACKEND; }
  assert.equal(selectBrowser(undefined, installed, undefined, undefined, NO_STORE).kind, "none");
});

test("a choice NEXUS does not know selects nothing, even with a configured browser", () => {
  const t = tempDir("sel-");
  try {
    const managed = join(t.dir, "chrome.exe");
    writeFileSync(managed, "");
    for (const configured of [undefined, managed]) {
      const found = selectBrowser(configured, installed, "chrome");
      assert.deepEqual([found.kind, found.path], ["none", null]);
      assert.match(found.problem!, /NEXUS_BROWSER_BACKEND/);
    }
  } finally { t.cleanup(); }
});

test("a configured browser that is not there is said to be so, and nothing takes its place", () => {
  const t = tempDir("sel-");
  try {
    mkdirSync(join(t.dir, "folder"));
    for (const wrong of [join(t.dir, "absent.exe"), join(t.dir, "folder"), "chrome.exe", "..\\chrome.exe"]) {
      const found = selectBrowser(wrong, installed);
      assert.deepEqual([found.kind, found.path], ["none", null], wrong);
      assert.ok(found.problem?.includes(wrong), `${wrong}: ${found.problem}`);
      assert.ok(found.detail.includes(found.problem!), found.detail);
      // An owner who asked for the installed one gets it, and is still told about the path that is wrong.
      const asked = selectBrowser(wrong, installed, "installed");
      assert.deepEqual([asked.kind, asked.path], ["installed", "installed-chrome"], wrong);
      assert.ok(asked.problem?.includes(wrong), `${wrong}: ${asked.problem}`);
    }
  } finally { t.cleanup(); }
});

test("the personal installation does not pass as a configured browser", () => {
  const t = tempDir("sel-");
  try {
    const home = join(t.dir, "Google", "Chrome", "Application");
    mkdirSync(join(home, "1.2.3.4"), { recursive: true });
    const personal = join(home, "chrome.exe");
    const versioned = join(home, "1.2.3.4", "chrome.exe");
    writeFileSync(personal, "");
    writeFileSync(versioned, "");
    const locations = (): string[] => [personal];
    // Windows compares names without regard to case, and keeps versioned copies below the program folder.
    const spellings = process.platform === "win32" ? [personal, personal.toUpperCase(), versioned] : [personal];
    for (const path of spellings) {
      const found = selectBrowser(path, installed, "managed", locations);
      assert.deepEqual([found.kind, found.path], ["none", null], path);
      assert.match(found.problem!, /personal use/);
    }
    assert.equal(selectBrowser(personal, installed, "installed", locations).path, personal);
  } finally { t.cleanup(); }
});

test("findChrome honours the configured path", () => {
  const t = tempDir("sel-");
  try {
    const managed = join(t.dir, "chrome.exe");
    writeFileSync(managed, "");
    assert.equal(findChrome(managed), managed);
  } finally { t.cleanup(); }
});
