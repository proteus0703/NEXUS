// A browser that fails on the way out, or on the way in, still leaves nothing behind: every clean-up step has its turn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { ProcessSupervisor, type ProcessHandle, type ProcessSpec } from "../../src/execution/process.ts";
import { newRun, SKIP } from "./helpers.ts";

test("closing a browser whose ending is reported as failed still removes its profile", { skip: SKIP, timeout: 90_000 }, async () => {
  const run = newRun();
  const real = new ProcessSupervisor();
  const failing = {
    start(spec: ProcessSpec): ProcessHandle {
      const handle = real.start(spec);
      return { ...handle, terminate: async (reason) => { await handle.terminate(reason); throw new Error("the process could not be reported ended"); } };
    },
  } as ProcessSupervisor;
  try {
    const options = run.options("failing");
    const browser = await createChromeLauncher({ supervisor: failing })(options);
    await assert.rejects(browser.close(), /could not be reported ended/);
    assert.equal(existsSync(options.profileDir), false, "the profile is gone by the time close has finished");
  } finally {
    await real.terminateAll("test clean-up");
    await run.cleanup();
  }
});

test("a launch that fails, and then fails to clean up its process, still says why and leaves no profile", { timeout: 60_000 }, async () => {
  const run = newRun();
  const supervisor = {
    start: () => ({
      done: Promise.resolve({ outcome: "spawn-failed", reason: "no such program" }),
      terminate: async () => { throw new Error("there was nothing to end"); },
    }),
  } as unknown as ProcessSupervisor;
  try {
    const options = run.options("broken");
    await assert.rejects(createChromeLauncher({ supervisor, executable: "not-a-browser" })(options), /Chrome did not start: no such program/);
    assert.equal(existsSync(options.profileDir), false);
  } finally { await run.cleanup(); }
});
