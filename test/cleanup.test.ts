// Clean-up that cannot be cut short: every step runs, locked folders are retried, and a test file that leaks a handle
// fails instead of hanging the whole run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, toNamespacedPath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { removeFolder, removeFolderAsync, runAll } from "../src/cleanup.ts";
import { deepTree } from "../testkit/deep.ts";
import { tempDir } from "../testkit/tmp.ts";

const WATCHDOG = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "testkit", "watchdog.ts")).href;

test("every step runs in order even when earlier ones fail, and the failure is reported afterwards", async () => {
  const ran: string[] = [];
  const first = new Error("first");
  await assert.rejects(runAll(() => { ran.push("a"); throw first; }, async () => { ran.push("b"); }), (e) => e === first);
  assert.deepEqual(ran, ["a", "b"]);
  await assert.rejects(runAll(async () => { throw new Error("one"); }, () => { throw new Error("two"); }, () => { ran.push("c"); }),
    (e) => e instanceof AggregateError && e.errors.length === 2);
  assert.equal(ran.at(-1), "c");
  await runAll(() => undefined);
});

test("a folder briefly held by another process is removed once it is let go", { skip: process.platform !== "win32" && "only Windows refuses to delete a folder in use" }, async () => {
  const t = tempDir("cl-");
  const held = join(t.dir, "held");
  mkdirSync(held);
  // Its working folder cannot be deleted while it lives.
  const holder = spawn(process.execPath, ["-e", "console.log('here'); setTimeout(() => {}, 700)"], { cwd: held, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => holder.stdout!.once("data", r));
  t.cleanup();
  assert.equal(existsSync(t.dir), false);
});

test("a test file that leaves a server open is ended and reported as failed, not left running", () => {
  const t = tempDir("wd-");
  try {
    const file = join(t.dir, "leak.test.mjs");
    writeFileSync(file, `import { test } from "node:test";\nimport { createServer } from "node:http";\ntest("leaks", () => { createServer().listen(0, "127.0.0.1"); });\n`);
    const env: NodeJS.ProcessEnv = { ...process.env, NEXUS_TEST_FILE_LIMIT_MS: "1500" };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["--test", "--import", WATCHDOG, file], { encoding: "utf8", env, timeout: 60_000 });
    assert.equal(run.signal, null, "the run ended by itself");
    assert.notEqual(run.status, 0);
    assert.match(`${run.stdout}${run.stderr}`, /still running after[\s\S]*TCPServerWrap/i);
  } finally { t.cleanup(); }
});

test("a test process that is interrupted takes the processes it started with it", () => {
  const t = tempDir("wd-");
  try {
    const file = join(t.dir, "orphan.test.mjs");
    const pidFile = join(t.dir, "child.pid");
    const supervisor = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "execution", "process.ts")).href;
    writeFileSync(file, `import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { ProcessSupervisor, baseEnv } from ${JSON.stringify(supervisor)};
test("leaves a child running", () => {
  const child = new ProcessSupervisor().start({ executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: ${JSON.stringify(t.dir)},
    env: baseEnv(${JSON.stringify(t.dir)}), owner: { projectId: "p", assignmentId: "a", runId: "r", role: "implementer" }, kind: "tool", timeoutMs: null });
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
});
`);
    const env: NodeJS.ProcessEnv = { ...process.env, NEXUS_TEST_FILE_LIMIT_MS: "2000" };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["--test", "--import", WATCHDOG, file], { encoding: "utf8", env, timeout: 60_000 });
    const pid = Number(readFileSync(pidFile, "utf8"));
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(pid, 0); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch { alive = false; }
    }
    if (alive) process.kill(pid, "SIGKILL"); // started by this test, and not left behind whatever it finds
    assert.equal(run.signal, null, "the run ended by itself");
    assert.equal(alive, false, "the child went with it");
  } finally { t.cleanup(); }
});

test("a folder that is never let go is given up after a bounded time, with the reason", { skip: process.platform !== "win32" && "only Windows refuses to delete a folder in use" }, async () => {
  const t = tempDir("cl-");
  const holder = spawn(process.execPath, ["-e", "console.log('here'); setInterval(() => {}, 1000)"], { cwd: t.dir, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise((r) => holder.stdout!.once("data", r));
    const started = Date.now();
    assert.throws(() => removeFolder(t.dir, 4, 50), /EPERM|EBUSY|EACCES/);
    const took = Date.now() - started;
    assert.ok(took >= 150 && took < 5000, `it was tried again, and not for ever: ${took} ms`);
  } finally {
    holder.kill("SIGKILL");
    await new Promise((r) => holder.once("close", r));
    t.cleanup();
  }
});

// A program of an agent does as it likes with its own folders. Removing them must neither end NEXUS nor reach outside them.
test("a very deep tree, a name that is no valid text and a path past the limit are all removed", { timeout: 60_000 }, () => {
  const t = tempDir("remove-");
  const victim = join(t.dir, "victim");
  mkdirSync(victim);
  deepTree(join(victim, "deep"), 16);
  const long = (top: string) => join(t.dir, top, ...Array.from({ length: 70 }, () => "e".repeat(250)));
  mkdirSync(long("a"), { recursive: true });
  mkdirSync(long("b"), { recursive: true });
  renameSync(join(t.dir, "b"), join(long("a"), "moved"));
  renameSync(join(t.dir, "a"), join(victim, "a"));
  if (process.platform === "win32") writeFileSync(Buffer.concat([Buffer.from(toNamespacedPath(victim) + "\\"), Buffer.from([0x61, 0xed, 0xa0, 0x80])]), "x");
  removeFolder(victim);
  assert.equal(existsSync(victim), false);
  t.cleanup();
});

test("a junction or a link in a folder that is removed goes, and what it points to stays", () => {
  const t = tempDir("remove-");
  mkdirSync(join(t.dir, "outside"));
  writeFileSync(join(t.dir, "outside", "keep.txt"), "kept");
  mkdirSync(join(t.dir, "victim", "sub"), { recursive: true });
  symlinkSync(join(t.dir, "outside"), join(t.dir, "victim", "sub", "junction"), "junction");
  symlinkSync(join(t.dir, "outside"), join(t.dir, "top-junction"), "junction");
  removeFolder(join(t.dir, "victim"));
  removeFolder(join(t.dir, "top-junction"));
  assert.equal(existsSync(join(t.dir, "victim")), false);
  assert.equal(existsSync(join(t.dir, "top-junction")), false);
  assert.equal(readFileSync(join(t.dir, "outside", "keep.txt"), "utf8"), "kept");
  t.cleanup();
});

// The same removal, made off the event loop: what runs while NEXUS is serving.
test("off the event loop, what is held is removed once let go, and the wait for it does not stop the loop", { skip: process.platform !== "win32" && "only Windows refuses to delete a folder in use" }, async () => {
  const t = tempDir("cl-");
  const held = join(t.dir, "held");
  mkdirSync(held);
  const holder = spawn(process.execPath, ["-e", "console.log('here'); setTimeout(() => {}, 700)"], { cwd: held, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((r) => holder.stdout!.once("data", r));
  let ticks = 0;
  const ticking = setInterval(() => { ticks++; }, 20);
  try { await removeFolderAsync(t.dir); }
  finally { clearInterval(ticking); }
  assert.equal(existsSync(t.dir), false);
  assert.ok(ticks > 0, "a timer ran while it waited");
});

test("off the event loop too, a folder that is never let go is given up after a bounded time", { skip: process.platform !== "win32" && "only Windows refuses to delete a folder in use" }, async () => {
  const t = tempDir("cl-");
  const holder = spawn(process.execPath, ["-e", "console.log('here'); setInterval(() => {}, 1000)"], { cwd: t.dir, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise((r) => holder.stdout!.once("data", r));
    const started = Date.now();
    await assert.rejects(removeFolderAsync(t.dir, 4, 50), /EPERM|EBUSY|EACCES/);
    const took = Date.now() - started;
    assert.ok(took >= 150 && took < 5000, `it was tried again, and not for ever: ${took} ms`);
  } finally {
    holder.kill("SIGKILL");
    await new Promise((r) => holder.once("close", r));
    t.cleanup();
  }
});

test("off the event loop, deep trees, odd names, long paths and junctions are handled as they are in one piece", { timeout: 60_000 }, async () => {
  const t = tempDir("remove-");
  mkdirSync(join(t.dir, "outside"));
  writeFileSync(join(t.dir, "outside", "keep.txt"), "kept");
  const victim = join(t.dir, "victim");
  mkdirSync(victim);
  symlinkSync(join(t.dir, "outside"), join(victim, "junction"), "junction");
  deepTree(join(victim, "deep"), 4);
  const long = (top: string) => join(t.dir, top, ...Array.from({ length: 70 }, () => "e".repeat(250)));
  mkdirSync(long("a"), { recursive: true });
  mkdirSync(long("b"), { recursive: true });
  renameSync(join(t.dir, "b"), join(long("a"), "moved"));
  renameSync(join(t.dir, "a"), join(victim, "a"));
  if (process.platform === "win32") writeFileSync(Buffer.concat([Buffer.from(toNamespacedPath(victim) + "\\"), Buffer.from([0x61, 0xed, 0xa0, 0x80])]), "x");
  await removeFolderAsync(victim);
  await removeFolderAsync(victim); // gone already: nothing to do
  assert.equal(existsSync(victim), false);
  assert.equal(readFileSync(join(t.dir, "outside", "keep.txt"), "utf8"), "kept");
  t.cleanup();
});
