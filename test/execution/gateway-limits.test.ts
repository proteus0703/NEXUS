// What NEXUS's end of the gateway takes from a hostile program, spoken to it directly: the frames a program would write on
// its pipe, and what comes back. Real loopback listeners, no program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { FRAME, GATEWAY_LIMITS, HEADER_BYTES, MAX_PAYLOAD, WINDOW_BYTES, RunGateway, frame, type GatewayLimits, type ProgramChannel } from "../../src/execution/gateway.ts";
import { until } from "./helpers.ts";

interface Said { type: number; id: number; payload: Buffer }

/** A program's two pipes, held by the test. `reading: false` is a program that takes nothing from NEXUS. */
function program(gateway: RunGateway, kind: "command" | "server" = "server", reading = true) {
  const fromProgram = new EventEmitter();
  const said: Said[] = [];
  let queued = 0;
  let held = Buffer.alloc(0);
  const toProgram = {
    on: () => undefined,
    end: () => undefined,
    get writableLength() { return queued; },
    write(chunk: string | Uint8Array): boolean {
      const data = Buffer.from(chunk);
      if (!reading) { queued += data.length; return false; }
      held = Buffer.concat([held, data]);
      while (held.length >= HEADER_BYTES && held.length >= HEADER_BYTES + held.readUInt32LE(0)) {
        const length = held.readUInt32LE(0);
        said.push({ type: held.readUInt8(4), id: held.readUInt32LE(5), payload: Buffer.from(held.subarray(HEADER_BYTES, HEADER_BYTES + length)) });
        held = held.subarray(HEADER_BYTES + length);
      }
      return true;
    },
  };
  const broke: string[] = [];
  const channel: ProgramChannel = gateway.attach({ toProgram, fromProgram }, kind, (why) => broke.push(why));
  const send = (type: number, id: number, payload?: Buffer): void => { fromProgram.emit("data", frame(type, id, payload)); };
  const raw = (bytes: Buffer): void => { fromProgram.emit("data", bytes); };
  const of = (type: number, id?: number) => said.filter((s) => s.type === type && (id === undefined || s.id === id));
  return { channel, send, raw, said, broke, of };
}
const port = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const count = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const gatewayOf = (limits: Partial<GatewayLimits> = {}, reserved: number[] = []) => new RunGateway(() => reserved, limits);

/** A development server of the program's: asked for, and waited for. Returns its port. */
async function serve(p: ReturnType<typeof program>, server = 1, wanted = 0): Promise<number> {
  p.send(FRAME.listen, server, port(wanted));
  await until(() => p.of(FRAME.listening, server).length > 0);
  return p.of(FRAME.listening, server).at(-1)!.payload.readUInt16LE(0);
}
/** A connection from this computer, and the number NEXUS gave it. */
async function client(p: ReturnType<typeof program>, at: number): Promise<{ socket: Socket; id: number; got: () => number }> {
  const before = p.of(FRAME.open).length;
  const socket = connect(at, "127.0.0.1");
  let got = 0;
  socket.on("error", () => undefined);
  socket.on("data", (d) => { got += d.length; });
  await until(() => p.of(FRAME.open).length > before);
  return { socket, id: p.of(FRAME.open).at(-1)!.id, got: () => got };
}
const free = async (at: number): Promise<boolean> => {
  const s = createServer();
  const ok = await new Promise<boolean>((done) => { s.once("error", () => done(false)); s.listen(at, "127.0.0.1", () => done(true)); });
  if (ok) await new Promise((done) => s.close(done));
  return ok;
};

test("what is no message of the protocol ends the channel, and nothing is kept of it", async () => {
  const cases: Array<[string, (p: ReturnType<typeof program>) => void]> = [
    ["too large", (p) => p.raw(Buffer.concat([count(MAX_PAYLOAD + 1), Buffer.alloc(5)]))],
    ["unknown kind", (p) => p.send(99, 1)],
    ["a kind only NEXUS sends", (p) => p.send(FRAME.open, 2, count(1))],
    ["an even number for a connection", (p) => p.send(FRAME.connect, 2, port(80))],
    ["a connection with no port", (p) => p.send(FRAME.connect, 1)],
    ["a server asked twice", (p) => { p.send(FRAME.listen, 1, port(0)); p.send(FRAME.listen, 1, port(0)); }],
  ];
  for (const [name, say] of cases) {
    const gateway = gatewayOf();
    const p = program(gateway, "command");
    say(p);
    assert.equal(p.broke.length, 1, name);
    assert.equal(p.channel.closed, true, name);
    p.send(FRAME.listen, 7, port(3000));
    assert.equal(p.of(FRAME.listening, 7).length, 0, `${name}: nothing more is listened to`);
    await gateway.close();
  }
});

test("a message may arrive in any pieces", async () => {
  const gateway = gatewayOf();
  const p = program(gateway, "command");
  const bytes = Buffer.concat([frame(FRAME.listen, 1, port(3000)), frame(FRAME.listen, 2, port(3001))]);
  for (const byte of bytes) p.raw(Buffer.from([byte]));
  assert.deepEqual(p.of(FRAME.listening).map((s) => [s.id, s.payload.readUInt16LE(0)]), [[1, 3000], [2, 3001]]);
  await gateway.close();
});

test("a program's connections and servers reach only what its own run serves", async () => {
  const gateway = gatewayOf({}, [45_100]);
  const other = gatewayOf();
  const theirs = program(other);
  const theirPort = await serve(theirs);
  const p = program(gateway, "command");
  p.send(FRAME.connect, 1, port(theirPort));
  assert.equal(p.of(FRAME.refused, 1)[0]?.payload.toString(), "EACCES", "another run's server");
  p.send(FRAME.listen, 1, port(45_100));
  assert.equal(p.of(FRAME.refused, 1)[1]?.payload.toString(), "EACCES", "a reserved port");
  p.send(FRAME.listen, 2, port(3000));
  p.send(FRAME.listen, 3, port(3000));
  assert.equal(p.of(FRAME.refused, 3)[0]?.payload.toString(), "EADDRINUSE");
  p.send(FRAME.unlisten, 2);
  p.send(FRAME.connect, 3, port(3000));
  assert.equal(p.of(FRAME.refused, 3)[1]?.payload.toString(), "EACCES", "a command's port is nothing once it is let go");
  assert.equal(theirs.of(FRAME.open).length, 0);
  await gateway.close();
  await other.close();
});

test("servers, ports and connections are limited, and what is refused costs nothing", async () => {
  const gateway = gatewayOf({ servers: 3, ports: 2, streams: 4 });
  const p = program(gateway);
  const first = await serve(p, 1);
  const second = await serve(p, 2);
  p.send(FRAME.listen, 3, port(45_211));
  await until(() => p.of(FRAME.refused, 3).length > 0);
  assert.equal(p.of(FRAME.refused, 3)[0]!.payload.toString(), "EMFILE", "no third port for the run");
  p.send(FRAME.unlisten, 2);
  assert.equal(await serve(p, 4), second, "a port of the run that stands idle is used again");
  p.send(FRAME.listen, 5, port(0));
  p.send(FRAME.listen, 6, port(0));
  await until(() => p.of(FRAME.refused, 6).length > 0);
  assert.equal(p.broke.length, 0);
  for (let i = 0; i < 4; i++) p.send(FRAME.connect, 1 + 2 * i, port(first));
  // Each connection a program makes to itself is two: the fifth and on are refused.
  assert.deepEqual(p.of(FRAME.connected).map((s) => s.id), [1, 3]);
  assert.deepEqual(p.of(FRAME.refused).filter((s) => s.payload.toString() === "ECONNREFUSED").map((s) => s.id), [5, 7]);
  await gateway.close();
  assert.equal(await free(first), true);
  assert.equal(await free(second), true);
});

test("a program that sends more than there is room for, or gives room it never took, is cut off", async () => {
  for (const [name, say] of [
    ["more than the window", (p: ReturnType<typeof program>, id: number) => { for (let i = 0; i <= WINDOW_BYTES / MAX_PAYLOAD; i++) p.send(FRAME.data, id, Buffer.alloc(MAX_PAYLOAD)); }],
    ["room never taken", (p: ReturnType<typeof program>, id: number) => p.send(FRAME.credit, id, count(1))],
    ["data after the end", (p: ReturnType<typeof program>, id: number) => { p.send(FRAME.end, id); p.send(FRAME.data, id, Buffer.from("x")); }],
  ] as const) {
    const gateway = gatewayOf();
    const p = program(gateway);
    const at = await serve(p);
    const c = await client(p, at);
    say(p, c.id);
    assert.equal(p.broke.length, 1, name);
    await until(() => c.socket.destroyed || c.socket.readableEnded);
    c.socket.destroy();
    await gateway.close();
  }
});

test("a connection number is not used twice: room left over from the first cannot widen the second", async () => {
  const gateway = gatewayOf();
  const p = program(gateway);
  const at = await serve(p);
  p.send(FRAME.connect, 1, port(at));
  p.send(FRAME.reset, 1);
  p.send(FRAME.connect, 1, port(at));
  assert.equal(p.broke.length, 1);
  await gateway.close();
});

test("a client that sends without the program taking it is not read further than the window", async () => {
  const gateway = gatewayOf();
  const p = program(gateway);
  const c = await client(p, await serve(p));
  const big = Buffer.alloc(32 * 1024 * 1024);
  const before = process.memoryUsage().arrayBuffers;
  c.socket.write(big);
  await new Promise((done) => setTimeout(done, 1000));
  const given = p.of(FRAME.data, c.id).reduce((sum, s) => sum + s.payload.length, 0);
  assert.equal(given, WINDOW_BYTES);
  // Sender and receiver are this process: had NEXUS read it all in to hold it, its buffers would have grown by as much again.
  const grown = process.memoryUsage().arrayBuffers - before;
  assert.ok(grown < 8 * 1024 * 1024, `${grown} more bytes held`);
  p.send(FRAME.credit, c.id, count(MAX_PAYLOAD));
  await until(() => p.of(FRAME.data, c.id).reduce((sum, s) => sum + s.payload.length, 0) === WINDOW_BYTES + MAX_PAYLOAD);
  c.socket.destroy();
  // As with a connection of the system's, a sender's going is seen once what it sent is taken: the program takes it all.
  let taken = MAX_PAYLOAD;
  let counted = 0, sent = 0; // counted as they come: there are thousands of messages before the end
  const over = (): boolean => p.said.slice(counted).some((s) => s.id === c.id && (s.type === FRAME.reset || s.type === FRAME.end));
  for (const until = Date.now() + 30_000; !over() && Date.now() < until;) {
    for (; counted < p.said.length; counted++) if (p.said[counted]!.type === FRAME.data) sent += p.said[counted]!.payload.length;
    const more = Math.min(sent - taken, WINDOW_BYTES);
    if (more > 0) { taken += more; p.send(FRAME.credit, c.id, count(more)); }
    await new Promise((done) => setImmediate(done));
  }
  assert.ok(p.said.some((s) => s.id === c.id && (s.type === FRAME.reset || s.type === FRAME.end)), "its going was seen");
  assert.equal(p.broke.length, 0);
  await gateway.close();
});

test("a program that takes nothing from NEXUS is cut off before what waits for it grows", async () => {
  const gateway = gatewayOf();
  const p = program(gateway, "command", false);
  for (let id = 1; id < 3_000_000 && !p.channel.closed; id += 2) p.send(FRAME.connect, id, port(9));
  assert.equal(p.broke.length, 1);
  assert.match(p.broke[0]!, /does not read/);
  assert.ok(GATEWAY_LIMITS.queueBytes <= 8 * 1024 * 1024);
  await gateway.close();
});

test("a halt ends every connection at once, takes no new one and keeps the ports until they are let go", async () => {
  const gateway = gatewayOf();
  const p = program(gateway);
  const at = await serve(p);
  const c = await client(p, at);
  gateway.halt();
  await until(() => c.socket.destroyed || c.socket.readableEnded, 2000);
  assert.equal(await free(at), false);
  const late = connect(at, "127.0.0.1");
  await new Promise((done) => { late.on("error", done); late.on("close", done); late.on("data", () => undefined); });
  assert.equal(p.of(FRAME.open).length, 1);
  const after = program(gateway);
  assert.equal(after.channel.closed, true, "a program attached after the halt is served nothing");
  await gateway.close();
  assert.equal(await free(at), true);
  c.socket.destroy();
});

test("a gateway closed while a port is still being opened leaves nothing listening", async () => {
  const gateway = gatewayOf();
  const p = program(gateway);
  p.send(FRAME.listen, 1, port(45_213));
  await gateway.close();
  assert.equal(p.of(FRAME.listening).length, 0);
  assert.equal(await free(45_213), true);
});

// NEXUS-08 review C (RC-2): what a program can cost NEXUS by talking, not by holding.

test("a program that keeps sending what NEXUS has no use for is ended", async () => {
  const cases: Array<[string, (p: ReturnType<typeof program>, id: number) => void]> = [
    ["data for no connection", (p) => p.send(FRAME.data, 99, Buffer.from("x"))],
    ["data with nothing in it", (p, id) => p.send(FRAME.data, id)],
    ["the end of no connection", (p) => p.send(FRAME.end, 99)],
    ["the end a second time", (p, id) => p.send(FRAME.end, id)],
    ["the reset of no connection", (p) => p.send(FRAME.reset, 99)],
    ["room for no connection", (p) => p.send(FRAME.credit, 99, count(1))],
    ["no room at all", (p, id) => p.send(FRAME.credit, id, count(0))],
    ["a server let go that there is not", (p) => p.send(FRAME.unlisten, 99)],
  ];
  for (const [name, say] of cases) {
    const gateway = gatewayOf({ unused: 50, unusedPerSecond: 0 });
    const p = program(gateway);
    const c = await client(p, await serve(p));
    for (let i = 0; i < 50 && !p.channel.closed; i++) say(p, c.id);
    assert.equal(p.broke.length, 0, `${name}: as many as may be still under way for a connection just ended`);
    for (let i = 0; i < 2; i++) say(p, c.id);
    assert.deepEqual(p.broke, ["too many messages NEXUS had no use for"], name);
    c.socket.destroy();
    await gateway.close();
  }
});

test("what was under way for connections that ended is forgiven as time passes", async () => {
  const gateway = gatewayOf({ unused: 20, unusedPerSecond: 1000 });
  const p = program(gateway, "command");
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < 20; i++) p.send(FRAME.reset, 99);
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(p.broke.length, 0);
  await gateway.close();
});

/** A pipe that can be held back, as the program's real one can: what is paused gets nothing more until it is resumed. */
function pipes() {
  const fromProgram = Object.assign(new EventEmitter(), { paused: 0, resumed: 0, pause() { this.paused++; }, resume() { this.resumed++; } });
  let written = 0;
  const toProgram = { on: () => undefined, end: () => undefined, write: () => { written++; return true; } };
  return { fromProgram, toProgram, written: () => written };
}
const turn = (): Promise<void> => new Promise((done) => setImmediate(done));

test("a program whose messages keep coming is held until NEXUS's other work has had a turn", async () => {
  const gateway = gatewayOf();
  const { fromProgram, toProgram } = pipes();
  gateway.attach({ toProgram, fromProgram }, "command", () => undefined);
  let id = 1;
  const say = (): void => { fromProgram.emit("data", frame(FRAME.listen, id, port(3000))); fromProgram.emit("data", frame(FRAME.unlisten, id++)); };
  say();
  assert.equal(fromProgram.paused, 0, "an ordinary message costs no holding");
  const until = Date.now() + 1000;
  while (!fromProgram.paused && Date.now() < until) say(); // no turn of the loop in between
  assert.ok(fromProgram.paused > 0, "held");
  assert.equal(fromProgram.resumed, 0);
  await turn();
  await turn();
  assert.equal(fromProgram.resumed, fromProgram.paused, "and read again after a turn");
  await gateway.close();
});

test("a chunk full of messages is worked through a part at a time, in order, with a turn between the parts", async () => {
  const gateway = gatewayOf();
  const { fromProgram, toProgram, written } = pipes();
  const broke: string[] = [];
  gateway.attach({ toProgram, fromProgram }, "command", (why) => broke.push(why));
  const frames: Buffer[] = [];
  for (let i = 1; i <= 1000; i++) frames.push(frame(FRAME.listen, i, port(3000)), frame(FRAME.unlisten, i));
  fromProgram.emit("data", Buffer.concat(frames));
  const first = written();
  assert.ok(first > 0 && first <= 256, `${first} answered before anything else had a turn`);
  fromProgram.emit("data", frame(FRAME.listen, 5000, port(3001))); // arrives while the first is still being worked through
  assert.equal(written(), first, "and is not taken before it");
  for (let i = 0; i < 20 && written() < 1001; i++) await turn();
  assert.equal(written(), 1001, "all of it is answered in the end");
  assert.ok(fromProgram.resumed > 0, "and the pipe is read again");
  assert.deepEqual(broke, []);
  await gateway.close();
});

// RC-3: what waits to be written costs memory by the message as well as by the byte.

test("what waits for a program that is slow to read is gathered into one write, not one for each message", async () => {
  const gateway = gatewayOf();
  const fromProgram = new EventEmitter();
  const writes: Array<{ data: Buffer; taken: () => void }> = [];
  let waiting = 0;
  const toProgram = {
    on: () => undefined, end: () => undefined,
    get writableLength() { return waiting; },
    write(data: string | Uint8Array, done?: () => void): boolean {
      const copy = Buffer.from(data);
      waiting += copy.length;
      writes.push({ data: copy, taken: () => { waiting -= copy.length; done?.(); } });
      return false;
    },
  };
  gateway.attach({ toProgram, fromProgram }, "command", () => undefined);
  for (let i = 0; i < 5000; i++) fromProgram.emit("data", frame(FRAME.connect, 1 + 2 * i, port(1)));
  assert.equal(writes.length, 1, "one is on its way; the rest wait as bytes");
  writes[0]!.taken();
  assert.equal(writes.length, 2);
  writes[1]!.taken();
  assert.equal(writes.length, 2);
  const all = Buffer.concat(writes.map((w) => w.data));
  const ids: number[] = [];
  for (let at = 0; at < all.length; at += HEADER_BYTES + all.readUInt32LE(at)) ids.push(all.readUInt32LE(at + 5));
  assert.deepEqual(ids, Array.from({ length: 5000 }, (_, i) => 1 + 2 * i), "nothing is lost and the order is kept");
  await gateway.close();
});

test("bytes a program sends one at a time to a client that is slow to read are gathered, and all arrive before the end", async () => {
  const gateway = gatewayOf();
  const p = program(gateway);
  const c = await client(p, await serve(p));
  c.socket.pause();
  const credited = () => p.of(FRAME.credit, c.id).reduce((sum, s) => sum + s.payload.readUInt32LE(0), 0);
  let sent = 0;
  // Until the client's buffers are full: then NEXUS has bytes it cannot pass on, and gives no more room.
  for (let i = 0; i < 4000; i++) {
    if (sent - credited() + MAX_PAYLOAD > WINDOW_BYTES / 2) { // half the window is left for the small ones
      const before = credited();
      for (let k = 0; k < 20 && credited() === before; k++) await new Promise((done) => setTimeout(done, 10));
      if (credited() === before) break;
      continue;
    }
    p.send(FRAME.data, c.id, Buffer.alloc(MAX_PAYLOAD));
    sent += MAX_PAYLOAD;
  }
  const answered = p.of(FRAME.credit, c.id).length;
  const ones = WINDOW_BYTES - (sent - credited());
  assert.ok(ones > 1000, `${ones} bytes of room left`);
  for (let i = 0; i < ones; i++) p.send(FRAME.data, c.id, Buffer.from([1]));
  p.send(FRAME.end, c.id);
  sent += ones;
  let ended = false;
  c.socket.on("end", () => { ended = true; });
  c.socket.resume();
  await until(() => ended && credited() === sent, 30_000);
  assert.equal(c.got(), sent);
  const more = p.of(FRAME.credit, c.id).length - answered;
  assert.ok(more < 100, `${more} separate pieces for ${ones} messages`);
  assert.equal(p.broke.length, 0);
  c.socket.destroy();
  await gateway.close();
});

// RC-5: Windows lets a listener on 127.0.0.1 take over a port another application has on every address.
test("a development server is given no port of the range the system's own services use", async () => {
  const gateway = gatewayOf();
  const p = program(gateway);
  for (const [id, wanted] of [[1, 80], [2, 445], [3, 1023]] as const) {
    p.send(FRAME.listen, id, port(wanted));
    await until(() => p.of(FRAME.refused, id).length + p.of(FRAME.listening, id).length > 0);
    assert.equal(p.of(FRAME.refused, id)[0]?.payload.toString(), "EACCES", `port ${wanted}`);
  }
  const command = program(gateway, "command");
  command.send(FRAME.listen, 1, port(80)); // a number in the run's own table: nothing of this computer's is taken
  assert.equal(command.of(FRAME.listening, 1).length, 1);
  await gateway.close();
});
