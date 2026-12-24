// NEXUS-08: what a write of NEXUS's may add to a workspace is held against a count of it. Counting a large workspace at
// every write stalled NEXUS, the emergency halt with it, so a count is kept while nothing that NEXUS knows of can have
// changed the folder. Most of what is here is about when it must be made again.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { owner, setup } from "./helpers.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const FILES = {
  "package.json": `{"type":"module"}`,
  "add.js": `import { writeFileSync } from "node:fs"; for (let i = 0; i < Number(process.argv[2]); i++) writeFileSync("made-" + i, "x");`,
  "server.js": `import { writeFileSync } from "node:fs"; import { createServer } from "node:http";
const s = createServer((q, r) => { writeFileSync("asked-" + Date.now() + Math.random(), "x"); r.end("ok"); });
s.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + s.address().port + "/"));
for (let i = 0; i < 10; i++) setTimeout(() => writeFileSync("later-" + i, "x"), 200 + i);`,
};
const full = { code: "LIMIT_REACHED", message: /more than \d+ entries/ };
const sleep = (ms: number): Promise<void> => new Promise((done) => { setTimeout(done, ms); });

async function project(maxWorkspaceFiles = 20) {
  const s = setup({ maxWorkspaceFiles });
  const ws = s.host.createWorkspace("P1", FILES);
  return { ...s, ws, session: await s.host.openSession(owner()) };
}
/** Writes new files until one is refused, and says how many went in. */
function fillUp(write: (name: string) => void, most = 100): number {
  for (let n = 0; n < most; n++) {
    try { write(`n-${n}-${Math.random().toString(36).slice(2)}`); }
    catch (e) { assert.equal((e as { code?: string }).code, "LIMIT_REACHED"); return n; }
  }
  return assert.fail("nothing was refused");
}

// Walks are counted, not timed: how long a write takes depends on what else the computer is doing.
test("many new files are not each held against a count made anew", async (context) => {
  const s = setup();
  const ws = resolve(s.host.createWorkspace("P1", FILES));
  const session = await s.host.openSession(owner());
  const read = fs.readdirSync;
  let walks = 0;
  context.mock.method(fs, "readdirSync", (path: string, options?: never) => {
    if (typeof path === "string" && resolve(path) === ws) walks++;
    return read(path, options);
  });
  context.mock.method(performance, "now", () => 0); // all within the time a count is kept
  syncBuiltinESMExports();
  try { for (let i = 0; i < 100; i++) session.writeFile(`new-${i}`, "x"); }
  finally { context.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(walks, 1, "the workspace was walked once for the hundred writes");
  await s.cleanup();
});

test("what NEXUS itself writes and deletes is counted exactly", async () => {
  const s = await project();
  const room = 20 - Object.keys(FILES).length;
  assert.equal(fillUp((name) => s.session.writeFile(name, "x")), room);
  s.session.writeFile("add.js", "replaced, which adds nothing");
  s.session.deleteFile("server.js");
  s.session.writeFile("one-more", "x");
  assert.throws(() => s.session.writeFile("and-another", "x"), full);
  await s.cleanup();
});

test("the bytes are counted as the entries are", async () => {
  const s = setup({ maxWorkspaceBytes: 1000 });
  s.host.createWorkspace("P1", { "a": "a".repeat(100) });
  const session = await s.host.openSession(owner());
  const tooLarge = { code: "LIMIT_REACHED", message: /more than 1000 bytes/ };
  session.writeFile("b", "b".repeat(400));
  session.writeFile("c", "c".repeat(500)); // 1000 in all
  assert.throws(() => session.writeFile("d", "d"), tooLarge);
  assert.throws(() => session.writeFile("c", "c".repeat(501)), tooLarge);
  session.writeFile("c", "c".repeat(200)); // shrinking
  session.writeFile("d", "d".repeat(300));
  assert.throws(() => session.writeFile("e", "e"), tooLarge);
  session.deleteFile("b");
  session.writeFile("e", "e".repeat(400));
  assert.throws(() => session.writeFile("f", "f"), tooLarge);
  await s.cleanup();
});

test("another session's writes are counted", async () => {
  const s = await project();
  const second = await s.host.openSession(owner("P1", "implementer", "RUN-second"));
  s.session.writeFile("mine", "x");
  const room = 20 - Object.keys(FILES).length - 1;
  assert.equal(fillUp((name) => second.writeFile(name, "x")), room);
  assert.throws(() => s.session.writeFile("over", "x"), full);
  await s.cleanup();
});

test("what a program added is counted by the next write", { skip, timeout: 60_000 }, async () => {
  const s = await project();
  s.session.writeFile("first", "x");
  const room = 20 - Object.keys(FILES).length - 1;
  assert.equal((await s.session.run({ tool: "node-script", script: "add.js", args: [String(room)] })).outcome, "succeeded");
  assert.throws(() => s.session.writeFile("over", "x"), full);
  await s.cleanup();
});

test("while a program runs that can write the workspace, every write counts it again", { skip, timeout: 60_000 }, async () => {
  const s = await project();
  const server = await s.session.startServer({ script: "server.js" });
  s.session.writeFile("first", "x");
  await sleep(600); // the server has added its ten files, well within the time a count is kept
  const room = 20 - Object.keys(FILES).length - 11;
  assert.equal(fillUp((name) => s.session.writeFile(name, "x")), room);
  await server.stop();
  await s.cleanup();
});

test("a switch of branches is counted", { timeout: 60_000 }, async () => {
  const s = await project();
  const ok = async (op: Parameters<typeof s.session.git>[0]) => assert.equal((await s.session.git(op)).outcome, "succeeded");
  await ok({ op: "init" });
  await ok({ op: "commit", message: "small" });
  await ok({ op: "branch-create", name: "big" });
  await ok({ op: "switch", name: "big" });
  for (let i = 0; i < 10; i++) s.session.writeFile(`big-${i}`, "x");
  await ok({ op: "commit", message: "big" });
  await ok({ op: "switch", name: "main" });
  s.session.writeFile("counted-while-small", "x");
  await ok({ op: "switch", name: "big" });
  assert.equal(fillUp((name) => s.session.writeFile(name, "x")), 20 - Object.keys(FILES).length - 11);
  await s.cleanup();
});

// The owner, or anything else NEXUS does not know of, can change the folder at any time: a count is not kept for long.
test("what was added from outside is counted within a second or so", { timeout: 60_000 }, async () => {
  const s = await project();
  s.session.writeFile("first", "x");
  for (let i = 0; i < 20 - Object.keys(FILES).length - 1; i++) writeFileSync(join(s.ws, `owners-${i}`), "x");
  await sleep(1200);
  assert.throws(() => s.session.writeFile("over", "x"), full);
  rmSync(join(s.ws, "owners-0"));
  await sleep(1200);
  s.session.writeFile("now-there-is-room", "x");
  await s.cleanup();
});
