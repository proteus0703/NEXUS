// What the confinement review found a program could do around the fingerprint, the disk limit and the labels.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, constants, mkdirSync, openSync, promises, renameSync, rmSync, writeFileSync } from "node:fs";
import { folderBytes, folderBytesAsync } from "../../src/isolation/disk.ts";
import { join, toNamespacedPath } from "node:path";
import { baseEnv, ProcessSupervisor } from "../../src/execution/process.ts";
import { hidingNames, hidingNamesAsync } from "../../src/execution/workspace.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { removeFolder } from "../../src/cleanup.ts";
import { deepTree } from "../../testkit/deep.ts";
import { combineLimits } from "../../src/isolation/limits.ts";
import { owner, setup } from "./helpers.ts";

const skip = process.platform === "win32" ? false : "named streams and integrity labels are Windows' own";

test("a named stream, which no fingerprint, diff or listing would show, disqualifies the workspace", { skip, timeout: 120_000 }, async () => {
  const s = setup();
  const ws = s.host.createWorkspace("P1", {
    "app.cjs": "console.log(1)",
    "hide.cjs": `require("node:fs").writeFileSync("app.cjs:mode", "behave differently");`,
    "lib/a.js": "",
  });
  const session = await s.host.openSession(owner());
  await assert.rejects(session.run({ tool: "node-script", script: "hide.cjs" }), { code: "WORKSPACE_REFUSED", message: /named data stream.*app\.cjs:mode/ });
  assert.throws(() => session.digest(), { code: "WORKSPACE_REFUSED" });
  assert.throws(() => session.listFiles(), { code: "WORKSPACE_REFUSED" });
  await session.close();
  // Nor is it copied into a reviewer's snapshot, or run against.
  await assert.rejects(s.host.openSession(owner("P1", "reviewer")), { code: "WORKSPACE_REFUSED", message: /named data stream/ });
  writeFileSync(join(ws, "lib:onfolder"), "x");
  await assert.rejects(s.host.openSession(owner()), { code: "WORKSPACE_REFUSED", message: /lib:onfolder/ });
  await s.cleanup();
});

test("the disk limit is for the whole run, not for each of its programs again", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 5 }) });
  s.host.createWorkspace("P1", { "fill.cjs": `require("node:fs").writeFileSync("file" + process.argv[2], Buffer.alloc(3 * 1024 * 1024));` });
  const session = await s.host.openSession(owner());
  assert.equal((await session.run({ tool: "node-script", script: "fill.cjs", args: ["1"] })).outcome, "succeeded");
  await session.run({ tool: "node-script", script: "fill.cjs", args: ["2"] });
  assert.deepEqual(s.host.records({ kind: "process" }).map((r) => r.usage?.endedBy ?? null), [null, "disk"]);
  await s.cleanup();
});

test("a second name given to a workspace file does not keep it open to confined programs", { skip, timeout: 120_000 }, async () => {
  const s = setup();
  const ws = s.host.createWorkspace("P1", {
    "kept.txt": "x",
    "link.cjs": `const fs = require("node:fs"), path = require("node:path"); fs.linkSync("kept.txt", path.join(process.env.TEMP, "second-name"));`,
  });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "link.cjs" });
  assert.equal(result.outcome, "succeeded", result.stderr);
  await session.close();
  const label = spawnSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), [join(ws, "kept.txt")], { encoding: "utf8" });
  assert.equal(label.status, 0, label.stderr);
  assert.doesNotMatch(label.stdout, /Low Mandatory Level/);
  await s.cleanup();
});

test("a port number outside 0 to 65535 does not get a program onto a reserved port", { skip, timeout: 120_000 }, async () => {
  const { createServer } = await import("node:net");
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const reserved = (probe.address() as { port: number }).port;
  await new Promise((done) => probe.close(done));
  const s = setup({ reservedPorts: () => [reserved] });
  s.host.createWorkspace("P1", {
    "squat.cjs": `const net = require("node:net");
const reserved = Number(process.argv[2]);
const s = new net.Socket(); s.on("error", () => {}); s.connect({ host: "unused", port: 1, lookup: () => {} });
const TCP = s._handle.constructor; s.destroy();
const h = new TCP(1);
const bound = h.bind("127.0.0.1", reserved + 65536, 0);
const listening = bound ? bound : h.listen(8);
console.log(listening === 0 ? "listening" : "refused");
h.close();`,
  });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "squat.cjs", args: [String(reserved)] });
  assert.equal(result.stdout.trim(), "refused", result.stderr);
  await s.cleanup();
});

test("NEXUS's own short looks are neither refused by the process limits nor counted against a run", async () => {
  const supervisor = new ProcessSupervisor({ maxPerProject: 1, maxTotal: 1 });
  const node = (internal: boolean, script: string) => supervisor.start({
    executable: process.execPath, args: ["-e", script], cwd: process.cwd(), env: baseEnv(process.cwd()),
    owner: owner("P1"), kind: "tool", timeoutMs: 30_000, internal,
  });
  try {
    const held = node(false, "setTimeout(() => {}, 20000)");
    await node(true, "").done;
    await held.terminate("done");
    const look = node(true, "setTimeout(() => {}, 20000)");
    await node(false, "").done;
    await look.terminate("done");
  } finally { await supervisor.terminateAll("test clean-up"); }
});

test("names Windows handles unlike other names, behind which a stream would not be listed, are refused", { skip, timeout: 120_000 }, async () => {
  for (const name of ["app.cjs.", "app.cjs ", "nul", "d./in.txt", "COM1"]) {
    const s = setup();
    const ws = s.host.createWorkspace("P1", { "app.cjs": "" });
    // Only the long form of a path can make such names; a program's own file calls use it.
    const target = `\\\\?\\${join(ws, ...name.split("/"))}`;
    if (name.includes("/")) mkdirSync(`\\\\?\\${join(ws, name.split("/")[0]!)}`);
    writeFileSync(target, "x");
    writeFileSync(`${target}:mode`, "hidden");
    await assert.rejects(s.host.openSession(owner("P1", "reviewer")), { code: "WORKSPACE_REFUSED" }, name);
    rmSync(`\\\\?\\${ws}`, { recursive: true, force: true });
    await s.cleanup();
  }
});

test("a program cannot put data where the disk count does not see it: a stream in its temporary folder", { skip, timeout: 120_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", {
    "stash.cjs": `require("node:fs").writeFileSync(require("node:path").join(process.env.TEMP, "stash:data"), Buffer.alloc(1024));`,
    "odd.cjs": `require("node:fs").writeFileSync(require("node:path").join(process.env.TEMP, "stash."), "x");`,
  });
  for (const script of ["stash.cjs", "odd.cjs"]) {
    const session = await s.host.openSession(owner("P1", "implementer", `RUN-${script.replace(".", "-")}`));
    await assert.rejects(session.run({ tool: "node-script", script }), { code: "WORKSPACE_REFUSED", message: /disk limit cannot count/ }, script);
    await session.close();
  }
  await s.cleanup();
});

test("once a run has passed its disk limit, that program counts as stopped by it and no further one is started", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 5 }) });
  s.host.createWorkspace("P1", { "fill.cjs": `require("node:fs").writeFileSync("file" + process.argv[2], Buffer.alloc(3 * 1024 * 1024));` });
  const session = await s.host.openSession(owner());
  const fill = (n: string) => session.run({ tool: "node-script", script: "fill.cjs", args: [n] });
  assert.equal((await fill("1")).outcome, "succeeded");
  assert.equal((await fill("2")).outcome, "failed");
  await assert.rejects(fill("3"), { code: "LIMIT_REACHED", message: /already added more than 5 MB/ });
  await s.cleanup();
});

test("what the run adds through NEXUS's file tool counts too: no program is started over the limit until it is gone", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 5 }) });
  s.host.createWorkspace("P1", { "idle.cjs": "" });
  const session = await s.host.openSession(owner());
  const idle = () => session.run({ tool: "node-script", script: "idle.cjs" });
  assert.equal((await idle()).outcome, "succeeded");
  for (let i = 0; i < 4; i++) session.writeFile(`asset${i}.txt`, "x".repeat(2 * 1024 * 1024));
  await assert.rejects(idle(), { code: "LIMIT_REACHED", message: /already added more than 5 MB/ });
  for (let i = 0; i < 4; i++) session.deleteFile(`asset${i}.txt`);
  assert.equal((await idle()).outcome, "succeeded");
  await s.cleanup();
});

test("writing a file for a program to delete builds up no room under the disk limit", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 5 }) });
  s.host.createWorkspace("P1", {
    "drop.cjs": `require("node:fs").unlinkSync("given.txt");`,
    "fill.cjs": `require("node:fs").writeFileSync("filled", Buffer.alloc(9 * 1024 * 1024));`,
  });
  const session = await s.host.openSession(owner());
  for (let i = 0; i < 3; i++) {
    session.writeFile("given.txt", "x".repeat(3 * 1024 * 1024));
    assert.equal((await session.run({ tool: "node-script", script: "drop.cjs" })).outcome, "succeeded");
  }
  assert.equal((await session.run({ tool: "node-script", script: "fill.cjs" })).outcome, "failed");
  assert.equal(s.host.records({ kind: "process" }).at(-1)!.usage?.endedBy, "disk");
  await s.cleanup();
});

test("names that hide data are found at any depth, and a folder that vanishes while it is looked at is no error", { skip }, () => {
  const t = tempDir("names-");
  const deep = join(t.dir, ...Array.from({ length: 70 }, () => "d"));
  mkdirSync(deep, { recursive: true });
  writeFileSync(`\\\\?\\${join(deep, "x.")}`, "x");
  assert.equal(hidingNames(t.dir).length, 1);
  assert.deepEqual(hidingNames(join(t.dir, "gone")), []);
  rmSync(`\\\\?\\${t.dir}`, { recursive: true, force: true });
});

test("a workspace cannot be taken away from a session that is still opening on it", { timeout: 60_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", { "a.txt": "a" });
  const opening = s.host.openSession(owner());
  assert.throws(() => s.host.unregisterWorkspace("P1"), { code: "WORKSPACE_REFUSED" });
  await (await opening).close();
  s.host.unregisterWorkspace("P1");
  await s.cleanup();
});

test("a halt that arrives while a session is opening stops it from opening", { timeout: 60_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", { "a.txt": "a" });
  const opening = s.host.openSession(owner());
  const refused = assert.rejects(opening, { code: "EXECUTION_CANCELLED" });
  await s.host.stopAll("halt");
  await refused;
  await s.cleanup();
});

test("a path too long to examine is counted as more than any limit, and never ends NEXUS", { skip }, () => {
  const t = tempDir("long-");
  const chain = (top: string) => join(t.dir, top, ...Array.from({ length: 70 }, () => "d".repeat(250)));
  const a = chain("a");
  const b = chain("b");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  const moved = join(a, "moved");
  renameSync(join(t.dir, "b"), moved); // together they pass what Windows can name
  try {
    assert.equal(folderBytes([t.dir]), Number.MAX_SAFE_INTEGER);
    assert.ok(hidingNames(t.dir).some((found) => /cannot be examined/.test(found)));
  } finally { renameSync(moved, join(t.dir, "b")); }
  t.cleanup();
});

test("a tree nested absurdly deep counts as more than any limit, at once", { skip, timeout: 60_000 }, () => {
  const t = tempDir("deep-");
  deepTree(join(t.dir, "tree"), 2);
  const from = Date.now();
  assert.equal(folderBytes([t.dir]), Number.MAX_SAFE_INTEGER);
  assert.ok(hidingNames(t.dir).some((found) => /nested too deep/.test(found)));
  assert.ok(Date.now() - from < 2000, "looking must not stall NEXUS");
  removeFolder(t.dir);
});

test("a file whose name is no valid text is counted", { skip }, () => {
  const t = tempDir("names-");
  writeFileSync(Buffer.concat([Buffer.from(`${toNamespacedPath(t.dir)}\\`), Buffer.from([0x61, 0xed, 0xa0, 0x80])]), "x".repeat(4096));
  assert.equal(folderBytes([t.dir]), 4096);
  t.cleanup();
});

test("whatever git takes away or brings back, a program runs only while the folders are within the limit of their first size", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 5 }) });
  s.host.createWorkspace("P1", {
    "idle.cjs": "",
    "add.cjs": `require("node:fs").writeFileSync(process.argv[2], Buffer.alloc(3 * 1024 * 1024));`,
  });
  const session = await s.host.openSession(owner());
  const git = async (op: Parameters<typeof session.git>[0]) => assert.equal((await session.git(op)).outcome, "succeeded", JSON.stringify(op));
  const idle = () => session.run({ tool: "node-script", script: "idle.cjs" });
  const add = async (file: string) => (await session.run({ tool: "node-script", script: "add.cjs", args: [file] })).outcome;
  await idle();
  await git({ op: "init" });
  await git({ op: "commit", message: "first" });
  await git({ op: "branch-create", name: "side" });
  assert.equal(await add("asset1"), "succeeded");
  await git({ op: "switch", name: "side" });
  await git({ op: "commit", message: "asset" });
  await git({ op: "switch", name: "main" }); // takes the file out of the workspace again
  assert.equal(await add("asset2"), "succeeded");
  await git({ op: "switch", name: "side" }); // both are there now: 6 MB more than at the start
  await assert.rejects(idle(), { code: "LIMIT_REACHED", message: /already added more than 5 MB/ });
  await git({ op: "switch", name: "main" });
  assert.equal((await idle()).outcome, "succeeded");
  await s.cleanup();
});

test("a folder chosen as a workspace that holds a named stream is refused when it is chosen, not at every session after", { skip, timeout: 120_000 }, async () => {
  const s = setup();
  const downloaded = join(s.root, "workspaces", "downloaded");
  mkdirSync(downloaded);
  writeFileSync(join(downloaded, "app.js"), "1");
  writeFileSync(join(downloaded, "app.js:Zone.Identifier"), "[ZoneTransfer]\r\nZoneId=3\r\n");
  await assert.rejects(s.host.registerCheckedWorkspace("P1", downloaded), { code: "WORKSPACE_REFUSED", message: /app\.js:Zone\.Identifier/ });
  assert.equal(s.host.workspaceOf("P1"), null, "nothing was registered");
  assert.equal(s.host.records({ kind: "refusal" }).at(-1)!.outcome, "WORKSPACE_REFUSED");
  rmSync(join(downloaded, "app.js:Zone.Identifier"));
  assert.equal(await s.host.registerCheckedWorkspace("P1", downloaded), downloaded);
  assert.equal(s.host.workspaceOf("P1"), downloaded);
  await s.cleanup();
});

test("a name the owner has to remove by hand is reported together with how to remove it", { skip, timeout: 60_000 }, async () => {
  const s = setup();
  const ws = s.host.createWorkspace("P1", { "app.js": "" });
  writeFileSync(`\\\\?\\${join(ws, "nul")}`, "x");
  const { problems } = s.host.inspectWorkspace(ws);
  assert.match(problems.join("; "), /nul .*\[System\.IO\.File\]::Delete.*\\\\\?\\/);
  rmSync(`\\\\?\\${ws}`, { recursive: true, force: true });
  await s.cleanup();
});

test("counting off the event loop gives the same answer as counting in one piece, whatever the folders hold", { skip, timeout: 60_000 }, async () => {
  const t = tempDir("count-");
  writeFileSync(Buffer.concat([Buffer.from(`${toNamespacedPath(t.dir)}\\`), Buffer.from([0x61, 0xed, 0xa0, 0x80])]), "x".repeat(4096));
  for (let d = 0; d < 3; d++) {
    mkdirSync(join(t.dir, `d${d}`, "e"), { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(t.dir, `d${d}`, "e", `f${i}`), "y".repeat(10));
  }
  assert.equal(await folderBytesAsync([t.dir, join(t.dir, "gone")]), folderBytes([t.dir]));
  assert.equal(folderBytes([t.dir]), 4096 + 1200);
  deepTree(join(t.dir, "tree"), 2);
  assert.equal(await folderBytesAsync([t.dir]), Number.MAX_SAFE_INTEGER);
  await assert.rejects(folderBytesAsync([t.dir], AbortSignal.abort()), { name: "AbortError" });
  removeFolder(t.dir);
});

// A-F1 (NEXUS-07 review): what cannot be examined is not what has gone. A program holds a folder to itself with one flag
// (libuv's UV_FS_O_EXLOCK: opened with no sharing): nobody can list it, while files are still made in it by name.
const holdAlone = (folder: string): number => openSync(folder, constants.O_RDONLY | 0x10000000);

test("a folder something holds to itself is counted as more than any limit, not as gone", { skip, timeout: 60_000 }, async () => {
  const t = tempDir("held-");
  const held = join(t.dir, "h");
  mkdirSync(held);
  const fd = holdAlone(held);
  try {
    writeFileSync(join(held, "f"), "x".repeat(4096));
    assert.equal(folderBytes([t.dir]), Number.MAX_SAFE_INTEGER);
    assert.equal(await folderBytesAsync([t.dir]), Number.MAX_SAFE_INTEGER);
    assert.deepEqual(hidingNames(t.dir), ["a folder that cannot be examined: h"]);
    assert.deepEqual(await hidingNamesAsync(t.dir), ["a folder that cannot be examined: h"]);
  } finally { closeSync(fd); }
  assert.equal(folderBytes([t.dir]), 4096);
  assert.deepEqual(hidingNames(t.dir), []);
  t.cleanup();
});

test("a folder held only for a moment is looked at again, and counted", { skip, timeout: 60_000 }, async (context) => {
  const t = tempDir("held-");
  const held = join(t.dir, "h");
  mkdirSync(held);
  writeFileSync(join(held, "f"), "x".repeat(4096));
  const fd = holdAlone(held);
  // Let go after it has been refused twice, so that the outcome does not hang on a timer.
  const real = promises.readdir.bind(promises);
  let refused = 0;
  context.mock.method(promises, "readdir", async (path: Buffer, options: { encoding: "buffer" }) => {
    try { return await real(path, options); }
    catch (e) { if (++refused === 2) closeSync(fd); throw e; }
  });
  assert.equal(await folderBytesAsync([t.dir]), 4096);
  assert.equal(refused, 2);
  t.cleanup();
});

test("an entry that cannot be asked about is asked again, and counts over every limit if it never can be", { skip, timeout: 60_000 }, async (context) => {
  const t = tempDir("held-");
  writeFileSync(join(t.dir, "f"), "x".repeat(4096));
  const real = promises.lstat.bind(promises);
  let refusals = 0;
  context.mock.method(promises, "lstat", async (path: Buffer) => {
    if (refusals-- > 0) throw Object.assign(new Error("held"), { code: "EPERM" });
    return real(path);
  });
  refusals = 2;
  assert.equal(await folderBytesAsync([t.dir]), 4096);
  refusals = Number.POSITIVE_INFINITY;
  assert.equal(await folderBytesAsync([t.dir]), Number.MAX_SAFE_INTEGER);
  assert.deepEqual(await hidingNamesAsync(t.dir), ["a folder that cannot be examined: f"]);
  refusals = 0;
  t.cleanup();
});

test("once enough entries are refused no more are asked about, so the waiting for them is bounded", { skip, timeout: 60_000 }, async (context) => {
  const t = tempDir("held-");
  for (let i = 0; i < 200; i++) writeFileSync(join(t.dir, `f${i}`), "x");
  const real = promises.lstat.bind(promises);
  const asked = new Set<string>();
  context.mock.method(promises, "lstat", async (path: Buffer) => {
    if (!path.toString("utf8").startsWith(toNamespacedPath(t.dir))) return real(path);
    asked.add(path.toString("utf8"));
    throw Object.assign(new Error("held"), { code: "EPERM" });
  });
  const found = await hidingNamesAsync(t.dir);
  assert.ok(found.length >= 20 && found.every((what) => /cannot be examined/.test(what)), found.join("; "));
  assert.ok(asked.size <= 32, `${asked.size} of 200 refused entries were asked about`);
  context.mock.restoreAll();
  t.cleanup();
});

test("a program that holds a folder of its own to itself is stopped by the disk limit", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 5 }) });
  s.host.createWorkspace("P1", {
    "fill.cjs": `const fs = require("node:fs"), path = require("node:path");
      const dir = path.join(process.env.TEMP, "h");
      fs.mkdirSync(dir);
      fs.openSync(dir, fs.constants.O_RDONLY | 0x10000000);
      for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(dir, "f" + i), Buffer.alloc(1024 * 1024, 1));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); // many looks of NEXUS's
      for (let i = 0; i < 9; i++) fs.unlinkSync(path.join(dir, "f" + i)); // nothing is left to be seen afterwards
      console.log("wrote 9 MB and was not stopped");`,
  });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "fill.cjs" });
  assert.notEqual(result.outcome, "succeeded", result.stdout);
  assert.equal(s.host.records({ kind: "process" }).at(-1)!.usage?.endedBy, "disk");
  await s.cleanup();
});
