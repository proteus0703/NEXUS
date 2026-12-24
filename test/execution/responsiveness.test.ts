// Expensive work on one project's folders must not stop NEXUS from answering, or from stopping another (NEXUS-07).
// Nothing here is timed. Each test looks, between the turns of the event loop, for a state that can only be seen while the
// work is still going on: work done in one piece never shows it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeFolder } from "../../src/cleanup.ts";
import { baseEnv, ProcessSupervisor, type ProcessSpec } from "../../src/execution/process.ts";
import type { Workload } from "../../src/isolation/backend.ts";
import { DEFAULT_LIMITS } from "../../src/isolation/limits.ts";
import { Isolation } from "../../src/isolation/manager.ts";
import { deepTree } from "../../testkit/deep.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { fakeBackend } from "../isolation/fake-backend.ts";
import { owner, setup, until } from "./helpers.ts";

const skip = process.platform === "win32" ? false : "Windows only";

const FILES = {
  "package.json": `{"type":"module"}`,
  "idle.js": ``,
  "forever.js": `setInterval(() => {}, 1000);`,
  "server.js": `import { createServer } from "node:http"; const s = createServer((q, r) => r.end("own")); s.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + s.address().port + "/"));`,
};

const name = (i: number): string => `f${String(i).padStart(5, "0")}`;
/** `count` files in `folder`, named so that the folder lists them in the order of their numbers. */
function fill(folder: string, count: number): void {
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(folder, name(i)), "x");
}
/** Some, and not all, of those files are there: a removal or a copy is under way. */
const partly = (folder: string, count: number): boolean => existsSync(join(folder, name(0))) !== existsSync(join(folder, name(count - 1)));

/** Looks on every turn of the event loop until `work` has settled; true when `seen` was ever true. */
async function seenMeanwhile(work: Promise<unknown>, seen: () => boolean): Promise<boolean> {
  let hit = false, over = false;
  const look = (): void => {
    if (over) return;
    hit ||= seen();
    setImmediate(look);
  };
  setImmediate(look);
  try { await work; } finally { over = true; }
  return hit;
}

const COUNT = 3000;

test("the control interface keeps turning while what a program left is removed", { timeout: 120_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", FILES);
  const session = await s.host.openSession(owner());
  const left = join(s.root, "runs", owner().runId, "home", "left");
  fill(left, COUNT);
  assert.equal(await seenMeanwhile(session.close(), () => partly(left, COUNT)), true);
  assert.equal(existsSync(join(s.root, "runs", owner().runId)), false, "close() resolves only when it is all gone");
  await s.cleanup();
});

test("another project is stopped while one's folders are still being removed", { timeout: 120_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", FILES);
  s.host.createWorkspace("P2", FILES);
  const slow = await s.host.openSession(owner("P1"));
  await s.host.openSession(owner("P2"));
  const left = join(s.root, "runs", owner("P1").runId, "home", "left");
  fill(left, COUNT);
  let closed = false;
  const closing = slow.close().then(() => { closed = true; });
  await until(() => !existsSync(join(left, name(0))));
  assert.equal(await s.host.stop({ projectId: "P2" }, "stopped by the owner"), 1);
  assert.equal(closed, false, "the stop did not wait for the other project's removal");
  await closing;
  await s.cleanup();
});

test("recovery gives the control interface back before the leftovers are deleted, and leaves nothing at a run's path", { timeout: 120_000 }, async () => {
  const s = setup();
  const stale = join(s.root, "runs", "RUN-stale");
  fill(stale, COUNT);
  assert.deepEqual(s.host.recover().removedRunDirs, ["RUN-stale"]);
  assert.deepEqual(readdirSync(join(s.root, "runs")), [], "no half-removed folder stands where a run could use it");
  const removing = join(s.root, "removing");
  assert.equal(readdirSync(removing).length, 1, "it is still being deleted when recover() returns");
  await s.host.close();
  assert.deepEqual(readdirSync(removing), [], "close() waits for it");
  await s.cleanup();
});

test("a removal cut off when NEXUS ended is finished at the next recovery", { timeout: 120_000 }, async () => {
  const s = setup();
  fill(join(s.root, "removing", "left-by-an-earlier-end"), 50);
  s.host.recover();
  await s.host.close();
  assert.deepEqual(readdirSync(join(s.root, "removing")), []);
  await s.cleanup();
});

test("a reviewer's copy of the workspace is made without stopping the control interface", { timeout: 120_000 }, async () => {
  const s = setup();
  const ws = s.host.createWorkspace("P1", FILES);
  fill(join(ws, "many"), 2000);
  const copy = join(s.root, "runs", owner("P1", "reviewer").runId, "snapshot", "many");
  const opening = s.host.openSession(owner("P1", "reviewer"));
  assert.equal(await seenMeanwhile(opening, () => partly(copy, 2000)), true);
  assert.equal((await opening).listFiles().length, 2000 + Object.keys(FILES).length);
  await s.cleanup();
});

test("the workspace's fingerprint can be asked for without stopping the control interface", { timeout: 120_000 }, async () => {
  const s = setup();
  const ws = s.host.createWorkspace("P1", FILES);
  fill(join(ws, "many"), 2000);
  const session = await s.host.openSession(owner());
  let turns = 0, over = false;
  const look = (): void => { if (!over) { turns++; setImmediate(look); } };
  setImmediate(look);
  const asked = await session.digestAsync();
  over = true;
  assert.ok(turns > 1, "the loop turned while the files were read");
  assert.equal(asked, session.digest(), "both forms name the same content");
  const given = assert.rejects(session.digestAsync(), { code: "EXECUTION_CANCELLED" });
  await s.host.stop({ projectId: "P1" }, "stopped by the owner");
  await given;
  await assert.rejects(session.digestAsync(), { code: "EXECUTION_CANCELLED" });
  await s.cleanup();
});

test("a folder left at a run's own path, nested however deep, is taken away before the run starts", { timeout: 300_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", FILES);
  const runDir = join(s.root, "runs", owner().runId);
  mkdirSync(runDir);
  deepTree(join(runDir, "deep"), 16);
  const session = await s.host.openSession(owner());
  assert.deepEqual(readdirSync(runDir), ["home"]);
  await session.close();
  await s.cleanup();
});

test("a new program waits until a server that was told to stop has ended", { skip, timeout: 120_000 }, async () => {
  const events: string[] = [];
  class SlowToEnd extends ProcessSupervisor {
    override start(spec: ProcessSpec) {
      const handle = super.start(spec);
      if (spec.kind === "server") {
        const end = handle.terminate;
        handle.terminate = async (why) => { await new Promise((r) => setTimeout(r, 1500)); return end(why); };
        void handle.done.then(() => events.push("server ended"));
      }
      if (spec.kind === "command") events.push("command started");
      return handle;
    }
  }
  const s = setup({ supervisor: new SlowToEnd() });
  s.host.createWorkspace("P1", FILES);
  const session = await s.host.openSession(owner());
  const server = await session.startServer({ script: "server.js" });
  const stopping = server.stop();
  assert.equal((await session.run({ tool: "node-script", script: "idle.js" })).outcome, "succeeded");
  await stopping;
  assert.deepEqual(events, ["server ended", "command started"]);
  await s.cleanup();
});

test("no program starts while NEXUS keeps writing: the folders' size is not known", { skip, timeout: 120_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", FILES);
  const session = await s.host.openSession(owner());
  let writing = true;
  const write = (): void => {
    if (!writing) return;
    session.writeFile("busy.txt", "x");
    setImmediate(write);
  };
  setImmediate(write);
  try {
    await assert.rejects(session.run({ tool: "node-script", script: "idle.js" }), { code: "LIMIT_REACHED", message: /kept changing/ });
  } finally { writing = false; }
  assert.equal(s.host.records({ kind: "process" }).filter((r) => r.outcome === "succeeded").length, 0);
  assert.equal((await session.run({ tool: "node-script", script: "idle.js" })).outcome, "succeeded", "once it is still, it starts");
  await s.cleanup();
});

const t = tempDir("measure-");
const supervisor = new ProcessSupervisor();
after(async () => { await supervisor.terminateAll(); removeFolder(t.dir); });

test("what a program left in its folders is measured without stopping the control interface", { timeout: 120_000 }, async () => {
  const written = join(t.dir, "written");
  fill(written, COUNT);
  const isolation = new Isolation(supervisor, [fakeBackend()]);
  await isolation.prepare();
  const workload: Workload = {
    args: [], cwd: t.dir, env: baseEnv(t.dir), folders: { read: [t.dir], write: [written] }, network: {}, limits: DEFAULT_LIMITS,
    owner: owner(), kind: "command", timeoutMs: 30_000, reportPath: join(t.dir, "report.json"),
  };
  const launched = isolation.start(workload, {});
  await launched.handle.done;
  let turns = 0, over = false;
  const turn = (): void => { if (!over) { turns++; setImmediate(turn); } };
  setImmediate(turn);
  const { usage } = await launched.done;
  over = true;
  assert.ok(turns > 0, "the loop turned between the program's end and the last measurement");
  assert.equal(usage.diskMb, 0);
});

test("a folder is closed again only after what must go first, holds up only what writes there, and is left to whoever took it meanwhile", async () => {
  const fake = fakeBackend();
  const isolation = new Isolation(new ProcessSupervisor(), [fake]);
  await isolation.prepare();
  let removed = (): void => {};
  const removal = new Promise<void>((resolve) => { removed = resolve; });
  const first = isolation.close("left", owner(), removal);
  const second = isolation.close("taken", owner(), removal);
  assert.ok(isolation.pending(["left"]), "a start that writes there waits from the moment of the call");
  assert.equal(isolation.pending(["elsewhere"]), null, "one that writes elsewhere does not");
  isolation.hold("taken");
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(fake.released, [], "nothing is closed while what must go first is still there");
  removed();
  await Promise.all([first, second]);
  assert.deepEqual(fake.released, [["left"]]);
  await isolation.settled();
  assert.equal(isolation.pending(["left"]), null);
});
