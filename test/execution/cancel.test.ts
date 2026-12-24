// Ending a run from outside: the abort signal, stop(), stopAll() and closing the host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BrowserLauncher, BrowserSession, ExecutionSession, Owner } from "../../src/execution/types.ts";
import { isAlive, owner, setup, until } from "./helpers.ts";

const FILES = {
  "package.json": `{"type":"module"}`,
  "forever.js": `console.log("started"); setInterval(() => {}, 1000);`,
  "server.js": `import { createServer } from "node:http"; const s = createServer(); await new Promise((done) => { s.once("error", done); s.listen(Number(process.argv[2]), "127.0.0.1", done); }); console.log("http://127.0.0.1:" + process.argv[2]); setInterval(() => {}, 1000);`,
  "silent.js": `setInterval(() => {}, 1000);`,
};
let browsersClosed = 0;
const launchBrowser: BrowserLauncher = async () => ({ version: "fake", close: async () => { browsersClosed++; } }) as unknown as BrowserSession;

function project() {
  const s = setup({ launchBrowser });
  s.host.createWorkspace("P1", FILES);
  s.host.createWorkspace("P2", FILES);
  const pids = () => s.host.records({ kind: "process" }).filter((r) => r.outcome === "running").map((r) => r.pid!);
  return { ...s, pids };
}

/** A session with a command running, a server running and a browser open. */
async function busy(session: ExecutionSession, port: number) {
  const command = session.run({ tool: "node-script", script: "forever.js" });
  const server = await session.startServer({ script: "server.js", args: [String(port)] });
  await session.openBrowser();
  return { command, server };
}
const runDir = (root: string, o: Owner) => join(root, "runs", o.runId);
const cancelled = { code: "EXECUTION_CANCELLED" };

test("aborting the signal ends every process and browser of the run, removes its folder and keeps the evidence", async () => {
  const s = project();
  const stop = new AbortController();
  const session = await s.host.openSession(owner(), { signal: stop.signal });
  browsersClosed = 0;
  const { command } = await busy(session, 45_100);
  const pids = s.pids();
  assert.equal(pids.length, 2);
  stop.abort();
  assert.throws(() => session.readFile("forever.js"), cancelled);
  await assert.rejects(session.run({ tool: "node-test" }), cancelled);
  await assert.rejects(session.openBrowser(), cancelled);
  assert.equal((await command).outcome, "cancelled");
  await session.close();
  assert.ok(pids.every((pid) => !isAlive(pid)));
  assert.equal(browsersClosed, 1);
  assert.equal(existsSync(runDir(s.root, owner())), false);
  assert.equal(s.host.evidence("P1").length, 2, "the output of both processes is kept");
  assert.equal(s.host.records({ kind: "session" })[0]!.outcome, "cancelled");
  assert.equal(s.host.activeSessions().length, 0);
  assert.throws(() => session.listFiles(), cancelled, "it stays cancelled, not merely closed");
  await s.cleanup();
});

test("stop() ends the sessions its filter matches and no others; stopAll() ends the rest", async () => {
  const s = project();
  const one = await s.host.openSession(owner("P1"));
  const two = await s.host.openSession(owner("P2"));
  const review = await s.host.openSession(owner("P2", "reviewer"));
  const a = await busy(one, 45_101);
  const b = await busy(two, 45_102);
  assert.equal(s.host.activeSessions().length, 3);
  assert.equal(s.host.activeSessions({ projectId: "P2" }).length, 2);
  assert.equal(await s.host.stop({ projectId: "P1" }, "paused by the owner"), 1);
  assert.equal((await a.command).outcome, "cancelled");
  assert.throws(() => one.listFiles(), cancelled);
  assert.equal(s.pids().length, 2, "the other project keeps running");
  assert.equal(s.host.records({ projectId: "P2", kind: "process" }).filter((r) => r.outcome === "running").length, 2);
  assert.match(s.host.records({ projectId: "P1", kind: "cleanup" })[0]!.summary, /paused by the owner/);
  assert.equal(await s.host.stop({ runId: review.owner.runId }, "enough"), 1);
  assert.equal(await s.host.stop({ assignmentId: "A-9" }, "nothing"), 0);
  assert.equal(await s.host.stopAll("shutting down"), 1);
  assert.equal((await b.command).outcome, "cancelled");
  assert.equal(s.pids().length, 0);
  assert.equal(s.host.activeSessions().length, 0);
  await s.cleanup();
});

test("closing the host ends every run; the host then refuses calls", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const { command } = await busy(session, 45_103);
  const pids = s.pids();
  await s.host.close();
  assert.equal((await command).outcome, "cancelled");
  assert.ok(pids.every((pid) => !isAlive(pid)));
  assert.equal(existsSync(runDir(s.root, owner())), false);
  assert.throws(() => session.listFiles(), cancelled);
  assert.throws(() => s.host.records(), { code: "SESSION_CLOSED" });
  await assert.rejects(s.host.openSession(owner()), { code: "SESSION_CLOSED" });
  const again = s.open();
  assert.ok(again.records({ kind: "process" }).every((r) => r.outcome === "cancelled"));
  await s.cleanup();
});

test("stopping while a server is still starting rejects the start and ends the process", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const starting = session.startServer({ script: "silent.js" });
  await until(() => s.pids().length === 1);
  const [pid] = s.pids();
  const stopped = s.host.stop({ projectId: "P1" }, "stop");
  await assert.rejects(starting, cancelled);
  await stopped;
  assert.equal(isAlive(pid!), false);
  await s.cleanup();
});
