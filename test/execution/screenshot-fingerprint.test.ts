// The fingerprint a screenshot records, from a real execution session with the SUBSTITUTE browser (rel 9.3): the right
// one, worked out off the event loop, and read again when NEXUS wrote to the workspace while it was being read.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import type { ExecutionSession } from "../../src/execution/types.ts";
import { SUBSTITUTE_EXECUTABLE, substituteHost } from "../../testkit/substitute.ts";
import { owner, setup } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;
delete process.env.NEXUS_BROWSER_PATH;

const supervisor = new ProcessSupervisor();
after(() => supervisor.terminateAll("test clean-up"));
const COUNT = 1500;
const name = (i: number): string => `f${String(i).padStart(5, "0")}`;

async function open() {
  const s = setup({ launchBrowser: createChromeLauncher({ supervisor, managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 10_000 }) });
  const workspace = s.host.createWorkspace("P1", { "package.json": `{"type":"module"}` });
  for (let i = 0; i < COUNT; i++) writeFileSync(join(workspace, name(i)), "x");
  const session: ExecutionSession = await s.host.openSession(owner());
  const read = session.digestAsync.bind(session);
  const browser = await session.openBrowser();
  /** What the screenshot's record says. */
  const shoot = async (label: string): Promise<string | null> => {
    await browser.screenshot(label);
    const note = session.evidence().find((i) => i.label === `metadata: ${label}`)!;
    return (JSON.parse(readFileSync(join(s.root, note.file), "utf8")) as { candidate: string | null }).candidate;
  };
  return { ...s, workspace, session, read, shoot };
}

test("a screenshot records the workspace's fingerprint, and the event loop goes on while it is read", { timeout: 120_000 }, async () => {
  const s = await open();
  const expected = await s.read();
  let turns = 0, during = 0, over = false;
  const tick = (): void => { turns++; if (!over) setImmediate(tick); };
  setImmediate(tick);
  s.session.digestAsync = async () => {
    const from = turns;
    const digest = await s.read();
    during += turns - from;
    return digest;
  };
  try { assert.equal(await s.shoot("page"), expected); }
  finally { over = true; }
  // Read in one piece, there is not one turn between the start of the read and its end.
  assert.ok(during > 10, `the loop turned ${during} times while the fingerprint was read`);
  await s.cleanup();
});

test("what NEXUS writes or deletes while the fingerprint is read is in the one recorded", { timeout: 120_000 }, async () => {
  const s = await open();
  for (const [label, change] of [
    ["written", () => s.session.writeFile("late.txt", "written while it was read")],
    ["deleted", () => s.session.deleteFile(name(0))],
  ] as const) {
    let reads = 0;
    s.session.digestAsync = async () => {
      const digest = await s.read();
      if (++reads === 1) change();
      return digest;
    };
    const recorded = await s.shoot(label);
    assert.equal(recorded, await s.read(), label);
    assert.equal(reads, 2, label);
  }
  assert.equal(existsSync(join(s.workspace, "late.txt")), true);
  assert.equal(existsSync(join(s.workspace, name(0))), false);
  await s.cleanup();
});

test("a workspace that keeps changing is recorded as unknown, after a bounded number of reads", { timeout: 120_000 }, async () => {
  const s = await open();
  let reads = 0;
  s.session.digestAsync = async () => {
    const digest = await s.read();
    s.session.writeFile("late.txt", `change ${++reads}`);
    return digest;
  };
  assert.equal(await s.shoot("moving"), null);
  assert.equal(reads, 5);
  await s.cleanup();
});
