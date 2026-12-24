// A screenshot's record waits for the fingerprint, which the execution layer works out off the event loop (rel 9.3).
// Against the SUBSTITUTE browser (testkit/substitute-browser.ts): NEXUS's side only, nothing about a real browser.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createChromeLauncher, type ChromeLaunchOptions } from "../../src/browser/chrome.ts";
import { guardBrowser } from "../../src/execution/browser-handle.ts";
import type { BrowserSession, EvidenceItem } from "../../src/execution/types.ts";
import { SUBSTITUTE_EXECUTABLE, substituteHost } from "../../testkit/substitute.ts";
import { newRun, sleep, type Run } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
delete process.env.NEXUS_BROWSER_PATH;

async function session(run: Run, candidate: NonNullable<ChromeLaunchOptions["candidate"]>) {
  const adopted: EvidenceItem[] = [];
  const launch = createChromeLauncher({ supervisor: run.supervisor, managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 10_000 });
  const inner = await launch({ ...run.options("shots"), candidate });
  const browser: BrowserSession = guardBrowser(inner, { allow: () => undefined, adopt: (item) => { adopted.push(item); return item; }, closed: () => undefined });
  const recorded = () => adopted.filter((i) => i.kind === "note").map((i) => (JSON.parse(readFileSync(join(run.root, i.file), "utf8")) as { candidate: unknown }).candidate);
  return { inner, browser, adopted, recorded };
}
const done = (run: Run, s: Awaited<ReturnType<typeof session>> | undefined): Promise<void> => runAll(() => s?.inner.close(), () => run.cleanup());

test("a screenshot's record waits for the fingerprint, and says it is unknown when it cannot be read", { timeout: 60_000 }, async () => {
  const run = newRun();
  let s: Awaited<ReturnType<typeof session>> | undefined;
  try {
    let candidate = async (): Promise<string> => { await sleep(50); return "sha256:slow"; };
    s = await session(run, () => candidate());
    await s.browser.screenshot("first");
    candidate = async () => { throw new Error("the folder went"); };
    await s.browser.screenshot("second");
    assert.deepEqual(s.recorded(), ["sha256:slow", null]);
  } finally { await done(run, s); }
});

test("a browser closed while the fingerprint is read fails the screenshot and writes no record", { timeout: 60_000 }, async () => {
  const run = newRun();
  let s: Awaited<ReturnType<typeof session>> | undefined;
  try {
    let close = async (): Promise<void> => undefined;
    s = await session(run, async () => { await close(); return "sha256:late"; });
    const { inner } = s;
    close = () => inner.close();
    await assert.rejects(s.browser.screenshot("first"), { code: "BROWSER_FAILED", message: /closed/ });
    assert.deepEqual(s.recorded(), []);
  } finally { await done(run, s); }
});
