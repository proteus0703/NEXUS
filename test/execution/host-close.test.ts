// Closing the execution host waits for what the isolation backends are still removing (iso 9 item 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { runAll } from "../../src/cleanup.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import { fakeBackend } from "../isolation/fake-backend.ts";
import { owner, setup } from "./helpers.ts";

test("closing the host does not finish while a backend is still removing what it made", async () => {
  let removed: () => void = () => undefined;
  const removal = new Promise<void>((resolve) => { removed = resolve; });
  const s = setup({ backends: [Object.assign(fakeBackend(), { settled: () => removal })] });
  let closed = false;
  const closing = s.host.close().then(() => { closed = true; });
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(closed, false, "the removal is still under way");
  removed();
  await closing;
  await s.cleanup();
});

test("an examination cut off because NEXUS is closing is not a refusal of the workspace", { skip: process.platform !== "win32" && "the examination cut off here is for Windows" }, async () => {
  let closing: Promise<void> | undefined;
  // As NEXUS stops: the host is closed and then what still runs is ended, while the session's look is one of those.
  const supervisor: ProcessSupervisor = new ProcessSupervisor({ onStart: () => { setImmediate(() => { closing ??= runAll(() => s.host.close(), () => supervisor.terminateAll("closing")); }); } });
  const s = setup({ supervisor });
  s.host.createWorkspace("P1", { "a.txt": "x" });
  await assert.rejects(s.host.openSession(owner()), { code: "SESSION_CLOSED" });
  await closing;
  await s.cleanup();
});
