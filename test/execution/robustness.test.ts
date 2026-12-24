// Things that go wrong while a run is being ended.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrowserLauncher, BrowserSession } from "../../src/execution/types.ts";
import { owner, setup, until } from "./helpers.ts";

const FILES = { "package.json": `{"type":"module"}`, "server.js": `import { createServer } from "node:http"; const s = createServer(); await new Promise((done) => { s.once("error", done); s.listen(45300, "127.0.0.1", done); }); console.log("http://127.0.0.1:45300"); setInterval(() => {}, 1000);` };

test("a host that is closing opens nothing more, and every close() resolves only when the runs have ended", async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => { release = r; });
  const launchBrowser: BrowserLauncher = async () => ({ version: "slow", close: () => gate }) as unknown as BrowserSession;
  const s = setup({ launchBrowser });
  s.host.createWorkspace("P1", FILES);
  const session = await s.host.openSession(owner());
  await session.openBrowser();
  const first = s.host.close();
  let secondDone = false;
  const second = s.host.close().then(() => { secondDone = true; });
  await assert.rejects(s.host.openSession(owner("P1", "reviewer")), { code: "SESSION_CLOSED" });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(secondDone, false);
  release();
  await Promise.all([first, second]);
  await s.cleanup();
});

test("if the record cannot be written while a run is being cancelled, the process survives and the run folder is still removed", async () => {
  const s = setup();
  s.host.createWorkspace("P1", FILES);
  const cancel = new AbortController();
  const session = await s.host.openSession(owner(), { signal: cancel.signal });
  const lock = new DatabaseSync(join(s.root, "execution.db"));
  lock.exec("BEGIN IMMEDIATE"); // another writer holds the database for longer than the host waits
  cancel.abort();
  await until(() => !existsSync(join(s.root, "runs", "RUN-P1-implementer")), 30_000);
  await session.close();
  lock.exec("ROLLBACK");
  lock.close();
  assert.equal(s.host.activeSessions().length, 0);
  await s.cleanup();
});

test("a server that announces its address just as the run is cancelled leaves no port held", async () => {
  const s = setup();
  s.host.createWorkspace("P1", FILES);
  const cancel = new AbortController();
  const session = await s.host.openSession(owner(), { signal: cancel.signal });
  const starting = session.startServer({ script: "server.js" });
  // Cancel from the same event that delivers the address.
  const rejected = assert.rejects(starting, { code: "EXECUTION_CANCELLED" });
  await until(() => s.host.records({ kind: "process" }).length === 1);
  cancel.abort();
  await rejected;
  await session.close();
  const next = await s.host.openSession({ ...owner(), runId: "RUN-next" });
  assert.equal((await next.startServer({ script: "server.js" })).origin, "http://127.0.0.1:45300");
  await s.cleanup();
});

test("a workspace grown past its limits is refused before NEXUS walks it for a digest or a list", async () => {
  const s = setup({ maxWorkspaceFiles: 10 });
  const ws = s.host.createWorkspace("P9", { "package.json": "{}" });
  const session = await s.host.openSession(owner("P9"));
  for (let i = 0; i < 20; i++) writeFileSync(join(ws, `f${i}`), "x");
  assert.throws(() => session.digest(), { code: "WORKSPACE_REFUSED" });
  assert.throws(() => session.listFiles(), { code: "WORKSPACE_REFUSED" });
  await s.cleanup();
});
