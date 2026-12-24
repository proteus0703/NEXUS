// NEXUS-08 review C (RC-7): what the program's end of the gateway keeps once a client has gone. The test is NEXUS: it says
// the frames on the two pipes of a real program that has the client loaded, so the order of what arrives is fixed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { runAll } from "../../src/cleanup.ts";
import { FRAME, HEADER_BYTES, frame } from "../../src/execution/gateway.ts";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { until } from "./helpers.ts";

const CLIENT = pathToFileURL(join(import.meta.dirname, "..", "..", "src", "execution", "gateway-client.mts")).href;

/** A server that answers each connection with far more than the window, and says what became of it. */
const SERVER = `
const net = require("node:net");
const mode = process.argv[1];
const server = net.createServer({ allowHalfOpen: true }, (socket) => {
  let got = 0;
  const read = () => socket.on("data", (d) => { got += d.length; });
  socket.on("end", () => console.log("read " + got));
  socket.on("error", (e) => console.log("error " + e.code));
  socket.on("close", () => server.getConnections((_e, n) => console.log("closed, " + n + " left")));
  if (mode === "read-later") setTimeout(read, 500);
  else if (mode !== "never-read") read();
  if (mode !== "silent") socket.write(Buffer.alloc(1_000_000), (e) => console.log("write ended " + (e?.code ?? "well")));
  console.log("taken");
});
server.listen(0, "127.0.0.1", () => console.log("serving"));
`;

async function connection(mode: string) {
  const dir = tempDir("gwc-");
  const supervisor = new ProcessSupervisor();
  const handle = supervisor.start({
    executable: process.execPath, args: ["--import", CLIENT, "-e", SERVER, mode], cwd: dir.dir, env: baseEnv(dir.dir),
    owner: { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" }, kind: "server", timeoutMs: 30_000, pipes: true,
  });
  let held = Buffer.alloc(0);
  const asked: number[] = [];
  handle.fromChild!.on("data", (chunk) => {
    held = Buffer.concat([held, chunk]);
    while (held.length >= HEADER_BYTES && held.length >= HEADER_BYTES + held.readUInt32LE(0)) {
      const type = held.readUInt8(4);
      if (type === FRAME.listen) asked.push(held.readUInt32LE(5));
      held = held.subarray(HEADER_BYTES + held.readUInt32LE(0));
    }
  });
  const say = (type: number, id: number, payload?: Buffer): void => { handle.toChild!.write(frame(type, id, payload)); };
  const out = (): string[] => handle.output().stdout.split("\n").filter(Boolean);
  await until(() => asked.length === 1, 10_000);
  const port = Buffer.alloc(2);
  port.writeUInt16LE(3000);
  say(FRAME.listening, asked[0]!, port);
  const server = Buffer.alloc(4);
  server.writeUInt32LE(asked[0]!);
  say(FRAME.open, 2, server);
  await until(() => out().includes("taken"), 10_000);
  const has = (line: string, ms = 5000): Promise<void> => until(() => out().includes(line), ms).catch(() => assert.fail(`no "${line}" among ${JSON.stringify(out())}`));
  return { say, has, out, cleanup: () => runAll(() => supervisor.terminateAll(), dir.cleanup) };
}

/** A request, the end of what the client sends, and then the client gone: as they arrive after a half-close. */
function halfCloseAndGo(c: Awaited<ReturnType<typeof connection>>): void {
  c.say(FRAME.data, 2, Buffer.from("request"));
  c.say(FRAME.end, 2);
  c.say(FRAME.reset, 2);
}

test("a client that half-closes during an answer and goes leaves no connection and no write waiting", async () => {
  const c = await connection("read");
  try {
    halfCloseAndGo(c);
    await c.has("closed, 0 left");
    await c.has("write ended EPIPE");
    await c.has("read 7");
    assert.ok(!c.out().some((l) => l.startsWith("error ")), "no error event: a server that listens for none lives on");
  } finally { await c.cleanup(); }
});

test("what the server has not yet read is still there for it to read", async () => {
  const c = await connection("read-later");
  try {
    halfCloseAndGo(c);
    await c.has("read 7");
    await c.has("closed, 0 left");
    await c.has("write ended EPIPE");
  } finally { await c.cleanup(); }
});

test("a server that never reads it keeps the answer no longer than a while", async () => {
  const c = await connection("never-read");
  try {
    halfCloseAndGo(c);
    await c.has("closed, 0 left", 10_000);
    await c.has("write ended EPIPE");
  } finally { await c.cleanup(); }
});

test("a connection the server has nothing to say on goes with its client too", async () => {
  const c = await connection("silent");
  try {
    halfCloseAndGo(c);
    await c.has("closed, 0 left");
    await c.has("read 7");
  } finally { await c.cleanup(); }
});

test("a write waiting when the client goes without a half-close ends with an error", async () => {
  const c = await connection("read");
  try {
    c.say(FRAME.reset, 2);
    await c.has("closed, 0 left");
    await c.has("write ended EPIPE");
  } finally { await c.cleanup(); }
});
