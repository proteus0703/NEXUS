// Windows will not delete a folder another process is working in. A run's folders are removed once it lets go.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { owner, setup } from "./helpers.ts";

const skip = process.platform !== "win32" && "only Windows refuses to delete a folder in use";

/** A process working in `folder` for `ms`, after which it ends by itself. */
async function hold(folder: string, ms = 700): Promise<ChildProcess> {
  const holder = spawn(process.execPath, ["-e", `console.log("here"); setTimeout(() => {}, ${ms})`], { cwd: folder, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => holder.stdout!.once("data", r));
  return holder;
}

test("a run folder still held when the run ends is removed once it is let go", { skip }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", { "a.txt": "a" });
  const session = await s.host.openSession(owner());
  await hold(join(s.root, "runs", owner().runId, "home"));
  await session.close();
  assert.deepEqual(readdirSync(join(s.root, "runs")), []);
  assert.deepEqual(s.host.records({ kind: "cleanup" }), []);
  await s.cleanup();
});

test("a stale run folder still held at recovery is removed once it is let go", { skip }, async () => {
  const s = setup();
  const stale = join(s.root, "runs", "RUN-stale");
  mkdirSync(stale);
  await hold(stale);
  assert.deepEqual(s.host.recover().removedRunDirs, ["RUN-stale"]);
  assert.deepEqual(readdirSync(join(s.root, "runs")), []);
  await s.cleanup();
});

test("a run folder whose program made a path past the Windows limit is removed with the run, and nothing is left to report", { skip, timeout: 60_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", { "a.txt": "a" });
  const session = await s.host.openSession(owner());
  const home = join(s.root, "runs", owner().runId, "home");
  // Two chains of 17,500 characters each, then one moved to the end of the other: no call could name the whole path.
  const chain = (top: string): string => join(home, top, ...Array.from({ length: 70 }, () => "e".repeat(250)));
  mkdirSync(chain("a"), { recursive: true });
  mkdirSync(chain("b"), { recursive: true });
  renameSync(join(home, "b"), join(chain("a"), "moved"));
  await session.close();
  assert.deepEqual(readdirSync(join(s.root, "runs")), []);
  assert.deepEqual(s.host.records({ kind: "cleanup" }), []);
  await s.cleanup();
});
