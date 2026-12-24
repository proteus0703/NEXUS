// NEXUS-08, review D (D-2, D-5) and its recheck: a program past its disk limit is found, also where it lengthened a file
// without writing it or filled a named data stream, and its run starts nothing more. NEXUS removes and shortens nothing:
// what is over may be a file the owner or another run saved, so it is recorded and stays. Detection, not a disk quota.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { addedSince, snapshot } from "../../src/execution/overrun.ts";
import { ProcessSupervisor, baseEnv, type ProcessSpec } from "../../src/execution/process.ts";
import { buildJobhost, jobSpec, readJobReport } from "../../src/isolation/jobhost.ts";
import { combineLimits } from "../../src/isolation/limits.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner, setup } from "./helpers.ts";

const skip = process.platform === "win32" ? false : "named streams and the job host are Windows' own";
const MB = 1024 * 1024;

const LENGTHEN = `const fs = require("node:fs"); const fd = fs.openSync(process.argv[2], fs.existsSync(process.argv[2]) ? "r+" : "w"); fs.ftruncateSync(fd, 200 * 1024 * 1024); fs.closeSync(fd);`;
/** Says that it runs, and ends when it is told to. */
const WAITS = `const fs = require("node:fs"); fs.writeFileSync("started", "x"); while (!fs.existsSync("go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);`;

const recorded = (s: ReturnType<typeof setup>): string => s.host.records({ kind: "cleanup" }).map((r) => r.summary).join("\n");
const usageOf = (s: ReturnType<typeof setup>) => s.host.records({ kind: "process" }).at(-1)!.usage!;
const NOTHING = /NEXUS removed and shortened nothing/;
const WHOSE = /may include files you or another run saved/;
async function there(path: string): Promise<void> {
  for (const end = Date.now() + 30_000; !existsSync(path);) {
    assert.ok(Date.now() < end, `${path} did not appear`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("a file a program lengthened past the limit is found and recorded, stays, and its run starts nothing more", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 32 }) });
  const ws = s.host.createWorkspace("P1", { "lengthen.cjs": LENGTHEN, "idle.cjs": "" });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "lengthen.cjs", args: ["big"] });
  assert.equal(result.outcome, "failed");
  assert.equal(usageOf(s).endedBy, "disk");
  assert.equal(statSync(join(ws, "big")).size, 200 * MB);
  assert.match(recorded(s), NOTHING);
  assert.match(recorded(s), WHOSE);
  assert.match(recorded(s), /big \(new, 200 MB\)/);
  await assert.rejects(session.run({ tool: "node-script", script: "idle.cjs" }), { code: "LIMIT_REACHED", message: /already added more than 32 MB/ });
  await session.close();
  // It stays until the owner takes it away: the workspace is then over what NEXUS accepts.
  await assert.rejects(s.host.openSession(owner("P1", "implementer", "RUN-2")), { code: "WORKSPACE_REFUSED" });
  rmSync(join(ws, "big"));
  const next = await s.host.openSession(owner("P1", "implementer", "RUN-3"));
  assert.equal((await next.run({ tool: "node-script", script: "idle.cjs" })).outcome, "succeeded");
  await s.cleanup();
});

test("a file that was there before and was lengthened is recorded as grown and not cut", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 32 }) });
  const ws = s.host.createWorkspace("P1", {
    "lengthen.cjs": `require("node:fs").renameSync("kept.bin", "moved.bin"); ${LENGTHEN}`,
    "data.txt": "what was there",
    "kept.bin": "k".repeat(1024 * 1024),
  });
  const session = await s.host.openSession(owner());
  assert.equal((await session.run({ tool: "node-script", script: "lengthen.cjs", args: ["data.txt"] })).outcome, "failed");
  assert.equal(statSync(join(ws, "data.txt")).size, 200 * MB);
  assert.equal(readFileSync(join(ws, "data.txt")).subarray(0, 14).toString(), "what was there");
  assert.equal(statSync(join(ws, "moved.bin")).size, MB);
  assert.match(recorded(s), /data\.txt \(grew by 200 MB\)/);
  assert.doesNotMatch(recorded(s), /moved\.bin/, "a file of before under a new name is not new");
  await s.cleanup();
});

test("what the owner or another run saves while a program ends over the limit stays", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 32 }) });
  const ws = s.host.createWorkspace("P1", { "waits.cjs": WAITS, "notes.txt": "kept\n" });
  const session = await s.host.openSession(owner());
  const other = await s.host.openSession(owner("P1", "implementer", "RUN-other"));
  const running = session.run({ tool: "node-script", script: "waits.cjs" });
  await there(join(ws, "started"));
  other.writeFile("from-the-other-run.ts", "// work of another run\n");
  session.writeFile("note.txt", "n".repeat(2 * MB));
  writeFileSync(join(ws, "notes.txt"), "kept\nand a line the owner added\n");
  writeFileSync(join(ws, "owner-dataset.bin"), Buffer.alloc(40 * MB, 1)); // the program adds nothing: this is what is over
  writeFileSync(join(ws, "go"), "");
  assert.equal((await running).outcome, "failed");
  assert.equal(usageOf(s).endedBy, "disk");
  assert.equal(statSync(join(ws, "owner-dataset.bin")).size, 40 * MB);
  assert.equal(statSync(join(ws, "note.txt")).size, 2 * MB);
  assert.equal(readFileSync(join(ws, "from-the-other-run.ts"), "utf8"), "// work of another run\n");
  assert.equal(readFileSync(join(ws, "notes.txt"), "utf8"), "kept\nand a line the owner added\n");
  assert.match(recorded(s), NOTHING);
  assert.match(recorded(s), WHOSE);
  assert.doesNotMatch(recorded(s), /was removed|were removed|cut off/);
  await s.cleanup();
});

test("a file a program moved by copy and delete keeps its only copy", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 32 }) });
  const ws = s.host.createWorkspace("P1", {
    "move.cjs": `const fs = require("node:fs"); fs.mkdirSync("moved"); fs.writeFileSync("moved/dataset.bin", fs.readFileSync("dataset.bin")); fs.unlinkSync("dataset.bin");
const c = Buffer.alloc(15 << 20, 7); for (let i = 0; i < 3; i++) fs.writeFileSync("out" + i, c);`,
  });
  writeFileSync(join(ws, "dataset.bin"), Buffer.alloc(20 * MB, 9));
  const session = await s.host.openSession(owner());
  assert.equal((await session.run({ tool: "node-script", script: "move.cjs" })).outcome, "failed");
  assert.equal(statSync(join(ws, "moved", "dataset.bin")).size, 20 * MB);
  await s.cleanup();
});

for (const [where, stream] of [["a file", "data.txt:hidden"], ["a folder", "sub:hidden:$DATA"]] as const) {
  test(`data past the limit in a named stream of ${where} is found and recorded, and stays`, { skip, timeout: 120_000 }, async () => {
    const s = setup({ limits: () => combineLimits({ diskMb: 32 }) });
    const ws = s.host.createWorkspace("P1", {
      "hide.cjs": `require("node:fs").writeFileSync(process.argv[2], Buffer.alloc(100 * 1024 * 1024, 1));`,
      "data.txt": "what was there",
      "sub/a.txt": "a",
    });
    const session = await s.host.openSession(owner());
    await assert.rejects(session.run({ tool: "node-script", script: "hide.cjs", args: [stream] }), { code: "WORKSPACE_REFUSED", message: /named data stream/ });
    assert.equal(usageOf(s).endedBy, "disk");
    assert.ok(statSync(join(ws, stream)).size >= 32 * MB, "what was written to it is still there");
    assert.equal(readFileSync(join(ws, "data.txt"), "utf8"), "what was there");
    assert.match(recorded(s), NOTHING);
    assert.match(recorded(s), /named data streams/);
    assert.match(recorded(s), /:hidden/);
    await assert.rejects(session.run({ tool: "node-script", script: "hide.cjs", args: ["x"] }), { code: "LIMIT_REACHED" });
    await s.cleanup();
  });
}

test("a stream lengthened without being written is found when the program ends", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 32 }) });
  const ws = s.host.createWorkspace("P1", { "lengthen.cjs": LENGTHEN, "data.txt": "what was there" });
  const session = await s.host.openSession(owner());
  await assert.rejects(session.run({ tool: "node-script", script: "lengthen.cjs", args: ["data.txt:hidden"] }), { code: "WORKSPACE_REFUSED" });
  assert.equal(usageOf(s).endedBy, "disk");
  assert.equal(statSync(join(ws, "data.txt:hidden")).size, 200 * MB);
  assert.match(recorded(s), /data\.txt:hidden/);
  await s.cleanup();
});

test("streams that were there before a program that goes over are left as they were", { skip, timeout: 120_000 }, async () => {
  const t = tempDir("streams-");
  const supervisor = new ProcessSupervisor();
  try {
    const built = await buildJobhost(supervisor, { dir: join(t.dir, "helper") });
    assert.ok(built.ok);
    const inside = join(t.dir, "inside");
    mkdirSync(join(inside, "sub"), { recursive: true });
    writeFileSync(join(inside, "downloaded.txt"), "a download");
    writeFileSync(join(inside, "downloaded.txt:Zone.Identifier"), "[ZoneTransfer]\r\nZoneId=3\r\n");
    writeFileSync(join(inside, "sub:note"), "a folder's stream");
    const report = join(t.dir, "report.json");
    const inner: ProcessSpec = {
      executable: process.execPath, args: ["-e", `require("node:fs").writeFileSync("big", Buffer.alloc(64 * 1024 * 1024, 1));`],
      cwd: inside, env: baseEnv(inside), owner: owner(), kind: "command", timeoutMs: 60_000,
    };
    await supervisor.start(jobSpec(built.exe, inner, {
      memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 60_000, token: "restricted-low", writable: [inside], reportPath: report,
      disk: { holds: 0, ceiling: 32 * MB, writes: 1024 * MB },
    })).done;
    const seen = readJobReport(report)!;
    assert.equal(seen.endedBy, "disk");
    assert.equal(readFileSync(join(inside, "downloaded.txt:Zone.Identifier"), "utf8"), "[ZoneTransfer]\r\nZoneId=3\r\n");
    assert.equal(readFileSync(join(inside, "sub:note"), "utf8"), "a folder's stream");
    assert.equal(seen.streamsOver, 2);
    assert.deepEqual([...seen.streams!].sort(), ["downloaded.txt:Zone.Identifier", "sub:note"]);
  } finally { await supervisor.terminateAll(); t.cleanup(); }
});

test("a program that only writes much over its pipes and output is not stopped for the disk", { skip, timeout: 300_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 1, outputBytes: 1024 * MB }) });
  s.host.createWorkspace("P1", {
    "say.cjs": `const fs = require("node:fs"); const chunk = Buffer.alloc(1 << 20, "x"); for (let i = 0; i < 600; i++) { let at = 0; while (at < chunk.length) { try { at += fs.writeSync(1, chunk, at); } catch (e) { if (e.code !== "EAGAIN") throw e; } } }`,
  });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "say.cjs" });
  assert.equal(result.outcome, "succeeded", result.stderr);
  assert.equal(s.host.records({ kind: "process" }).at(-1)!.usage?.endedBy, undefined);
  await s.cleanup();
});

test("what is new or grown since before is listed, largest first, and nothing is touched", async () => {
  const t = tempDir("overrun-");
  try {
    writeFileSync(join(t.dir, "before"), "b".repeat(1000));
    writeFileSync(join(t.dir, "same"), "s".repeat(10));
    const before = await snapshot([t.dir]);
    writeFileSync(join(t.dir, "large"), "l".repeat(5000));
    writeFileSync(join(t.dir, "small"), "s".repeat(100));
    writeFileSync(join(t.dir, "before"), "b".repeat(1000) + "more");
    assert.deepEqual(await addedSince([t.dir], before!), [
      { path: join(t.dir, "large"), bytes: 5000, fresh: true },
      { path: join(t.dir, "small"), bytes: 100, fresh: true },
      { path: join(t.dir, "before"), bytes: 4, fresh: false },
    ]);
    assert.equal(statSync(join(t.dir, "large")).size, 5000);
    assert.equal(readFileSync(join(t.dir, "before"), "utf8"), "b".repeat(1000) + "more");
  } finally { t.cleanup(); }
});

/** Answers every request with 600 MB. */
const SERVES = `const http = require("node:http"); const chunk = Buffer.alloc(1 << 20, 1);
const s = http.createServer((req, res) => { res.writeHead(200); let n = 0; const go = () => { while (n < 600) { n++; if (!res.write(chunk)) return void res.once("drain", go); } res.end(); }; go(); });
s.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + s.address().port));`;

test("a development server that sends more over its pipes than a program may write is not stopped for the disk", { skip, timeout: 300_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 1 }) });
  s.host.createWorkspace("P1", { "server.cjs": SERVES });
  const session = await s.host.openSession(owner());
  const server = await session.startServer({ script: "server.cjs" });
  const received = await new Promise<number>((resolve, reject) => {
    get(server.origin, (response) => {
      let bytes = 0;
      response.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      response.on("end", () => resolve(bytes));
      response.on("error", reject);
      response.on("aborted", () => reject(new Error(`cut off after ${Math.round(bytes / MB)} MB`)));
    }).on("error", reject);
  });
  assert.equal(received, 600 * MB);
  await server.stop();
  const usage = s.host.records({ kind: "process" }).at(-1)!.usage!;
  assert.equal(usage.endedBy, undefined);
  assert.ok(usage.relayedBytes! >= 600 * MB, `${usage.relayedBytes}`);
  await s.cleanup();
});
