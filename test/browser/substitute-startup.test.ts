// A browser that does not come up: what NEXUS says, how long it waits and what it leaves. Run against the SUBSTITUTE
// browser (testkit/substitute-browser.ts): NEXUS's side only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { SUBSTITUTE_EXECUTABLE, substituteHost, type Behaviour } from "../../testkit/substitute.ts";
import { newRun, survivors, type Run } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;

/** A launch that must fail; returns what it said and checks that nothing of it is left. */
async function refusedLaunch(run: Run, name: string, behaviour: Behaviour, timeoutMs = 4000): Promise<{ message: string; ms: number }> {
  const started = Date.now();
  let message = "";
  await assert.rejects(run.launch(name, {}, { managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(behaviour), timeoutMs }), (e: { code: string; message: string }) => {
    message = e.message;
    return e.code === "BROWSER_FAILED";
  });
  const ms = Date.now() - started;
  assert.equal(existsSync(run.options(name).profileDir), false, "no profile is left");
  assert.deepEqual(run.supervisor.list(), []);
  return { message, ms };
}

test("a browser that ends at start says how it ended and what it last wrote, and is not started again with less protection", { timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    const noise = "x".repeat(5000);
    const { message } = await refusedLaunch(run, "one", { start: "exit", exitCode: 21, stderr: `${noise}\nSandbox cannot access executable.\n` });
    assert.match(message, /exit code 21/);
    assert.match(message, /Sandbox cannot access executable/);
    assert.ok(message.length < 1500, `only the end of what it wrote is quoted (${message.length})`);
    assert.equal(run.specs.length, 1, "one start, no retry");
    assert.ok(!run.specs[0]!.args.includes("--no-sandbox"));
  } finally { await run.cleanup(); }
});

test("a browser that does not answer while starting is given up on after the time limit, with nothing left", { timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    for (const [name, behaviour] of [["silent", { start: "silent" }], ["half", { deaf: ["Browser.grantPermissions"] }]] as const) {
      const { message, ms } = await refusedLaunch(run, name, behaviour, 2000);
      assert.match(message, /did not answer/, name);
      assert.ok(ms < 15_000, `${name}: gave up after ${ms} ms`);
    }
    assert.deepEqual(await survivors(basename(run.root)), []);
  } finally { await run.cleanup(); }
});

test("a browser that opens no tab, or speaks no protocol, is not handed out", { timeout: 60_000 }, async () => {
  const run = newRun();
  try {
    assert.match((await refusedLaunch(run, "no-tab", { start: "no-tab" }, 2000)).message, /the first tab did not appear/);
    assert.match((await refusedLaunch(run, "garbage", { start: "garbage" })).message, /not JSON/);
  } finally { await run.cleanup(); }
});
