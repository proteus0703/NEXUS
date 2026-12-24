// NEXUS-08 (D6, Stream E): a run's development server without any TCP socket in the program. NEXUS owns the port from the
// server's start to the run's end and carries the connections over pipes it gave the program. Real programs, real
// loopback connections, job or permission-model backend; nothing leaves this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import { ProcessSupervisor, baseEnv, type ProcessSpec } from "../../src/execution/process.ts";
import { owner, setup, until } from "./helpers.ts";

const skip = process.platform === "win32" ? false : "the listener table is read with Windows' netstat";

/** A development server: plain answers, large bodies both ways, a raw upgrade that echoes, and a WebSocket echo. */
const SERVER = `import { createServer } from "node:http";
import { createHash } from "node:crypto";
let written = 0;
const chunk = Buffer.alloc(64 * 1024, 7);
const server = createServer((req, res) => {
  if (req.url === "/pid") return res.end(String(process.pid));
  if (req.url === "/who") return res.end([req.socket.remoteAddress, req.headers.host, server.address().address, server.address().port].join(" "));
  if (req.url === "/hang") return void res.write("held");
  if (req.url === "/written") return res.end(String(written));
  if (req.url === "/big") {
    let left = 4096; // 256 MiB offered
    const more = () => { while (left > 0) { left--; written += chunk.length; if (!res.write(chunk)) return void res.once("drain", more); } res.end(); };
    return more();
  }
  if (req.url === "/echo") {
    const hash = createHash("sha256"); let size = 0;
    req.on("data", (d) => { hash.update(d); size += d.length; });
    return void req.on("end", () => res.end(size + " " + hash.digest("hex")));
  }
  if (req.url === "/pattern") return res.end(Buffer.from(Array.from({ length: 3 * 1024 * 1024 }, (_, i) => i % 251)));
  if (req.url === "/close") { res.end("closing"); return void setTimeout(() => { server.close(); server.closeAllConnections(); }, 50); }
  res.end("own");
});
server.on("upgrade", (req, socket, head) => {
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  if (req.url === "/raw") { if (head.length) socket.write(head); socket.on("data", (d) => socket.write(d)); return; }
  // One short text frame in, the same text out.
  socket.on("data", (d) => {
    if ((d[0] & 0x0f) === 8) return void socket.end();
    const length = d[1] & 0x7f, mask = d.subarray(2, 6), text = Buffer.from(d.subarray(6, 6 + length).map((b, i) => b ^ mask[i % 4]));
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  });
});
const interval = setInterval(() => {}, 1000);
server.listen(Number(process.env.PORT), process.env.HOST, () => console.log("http://127.0.0.1:" + server.address().port + "/"));
`;

/** Asks the address it is given; says what came of it. */
const REACH = `const answer = async (url) => { try { return "got " + await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text(); } catch (e) { return "refused " + (e.cause?.code ?? e.code ?? e.message); } };
console.log(await answer(process.argv[2]));`;

/** A program that is its own client: every client interface against servers it started itself, on a port it chose and on any. */
const OWN = `import { createServer } from "node:http"; import http from "node:http"; import net from "node:net";
import { createHash } from "node:crypto";
const out = {};
const listen = (s, port) => new Promise((ok, no) => { s.once("error", no); s.listen(port, "127.0.0.1", () => ok(s.address().port)); });
const server = createServer((q, r) => { let body = ""; q.on("data", (d) => body += d); q.on("end", () => r.end("mine " + body)); });
server.on("upgrade", (req, socket) => {
  const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  socket.on("data", (d) => {
    if ((d[0] & 0x0f) === 8) return void socket.end(Buffer.from([0x88, 0]));
    const length = d[1] & 0x7f, mask = d.subarray(2, 6), text = Buffer.from(d.subarray(6, 6 + length).map((b, i) => b ^ mask[i % 4]));
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  });
});
const port = await listen(server, 0);
out.fetch = await (await fetch("http://127.0.0.1:" + port + "/", { method: "POST", body: "by fetch" })).text();
out.localhost = await (await fetch("http://localhost:" + port + "/")).text();
out.http = await new Promise((ok, no) => { const q = http.request({ host: "127.0.0.1", port, method: "POST" }, (r) => { let t = ""; const from = r.socket.remoteAddress; r.on("data", (d) => t += d); r.on("end", () => ok(t + " from " + from)); }); q.on("error", no); q.end("by http"); });
const agent = new http.Agent({ keepAlive: true });
const again = () => new Promise((ok, no) => http.get({ host: "127.0.0.1", port, agent }, (r) => { r.resume(); r.on("end", ok); }).on("error", no));
await again(); await again(); agent.destroy();
out.keepAlive = "twice";
out.net = await new Promise((ok, no) => { const c = net.connect(port, "127.0.0.1", () => c.end("GET / HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n")); let t = ""; c.on("data", (d) => t += d); c.on("end", () => ok(t.split("\\r\\n")[0])); c.on("error", no); });
out.websocket = await new Promise((ok, no) => { const w = new WebSocket("ws://127.0.0.1:" + port + "/"); w.onopen = () => w.send("over the channel"); w.onmessage = (m) => { ok(m.data); w.close(); }; w.onerror = () => no(new Error("websocket failed")); });
server.closeAllConnections();
await new Promise((done) => server.close(done));
try { await fetch("http://127.0.0.1:" + port + "/"); out.after = "reached"; } catch (e) { out.after = e.cause?.code ?? e.message; }
const fixed = createServer((q, r) => r.end("fixed"));
out.fixed = await listen(fixed, 34567);
out.fixedAnswer = await (await fetch("http://127.0.0.1:34567/")).text();
const second = createServer();
out.taken = await listen(second, 34567).then(() => "listened", (e) => e.code);
fixed.closeAllConnections(); fixed.close();
console.log("RESULT " + JSON.stringify(out));
`;

/** What a program that goes round the in-program rules finds when it opens a listener or a connection of its own. */
const HOSTILE = `import net from "node:net";
const s = new net.Socket(); s.on("error", () => {}); s.connect({ host: "unused", port: 1, lookup: () => {} });
const TCP = s._handle.constructor; s.destroy();
const h = new TCP(1);
const bound = h.bind("127.0.0.1", 0);
console.log("bind " + (bound === 0 ? "bound" : "refused"));
console.log("listen " + (h.listen(5) === 0 ? "listening" : "refused"));
for (const host of ["0.0.0.0", "::", undefined]) {
  const server = net.createServer();
  console.log("open " + await new Promise((ok) => { server.once("error", (e) => ok(e.code)); server.listen(0, host, () => ok("listening")); }));
}
console.log("out " + await new Promise((ok) => { const c = net.connect(Number(process.argv[2]), "127.0.0.1", () => ok("connected")); c.on("error", (e) => ok(e.code)); }));
`;

/** Says nonsense on the channel NEXUS gave it. */
const NONSENSE = `import net from "node:net";
const out = new net.Socket({ fd: 4, readable: false, writable: true });
out.on("error", () => {});
out.write(Buffer.alloc(4096, 0xff));
setInterval(() => {}, 1000);
`;

const FILES = { "package.json": `{"type":"module"}`, "server.js": SERVER, "reach.js": REACH, "own.js": OWN, "hostile.js": HOSTILE, "nonsense.js": NONSENSE };

/** NEXUS's record of which programs were started, to show what was never asked. */
class Watched extends ProcessSupervisor {
  executables: string[] = [];
  override start(spec: ProcessSpec) { this.executables.push(spec.executable.toLowerCase()); return super.start(spec); }
}

async function project(projectId = "P1", role: "implementer" | "reviewer" = "implementer", options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  const ws = s.host.createWorkspace(projectId, FILES);
  const session = await s.host.openSession(owner(projectId, role));
  return { ...s, ws, session };
}
const get = async (url: string): Promise<string> => (await fetch(url, { signal: AbortSignal.timeout(10_000) })).text();
const portOf = (origin: string): number => Number(new URL(origin).port);
/** The process ids listening on this port, on any address, as Windows says. */
async function listening(port: number): Promise<number[]> {
  const supervisor = new ProcessSupervisor();
  const r = await supervisor.start({
    executable: `${process.env.SystemRoot}\\System32\\netstat.exe`, args: ["-ano"], cwd: process.cwd(), env: baseEnv(process.cwd()),
    owner: owner(), kind: "tool", timeoutMs: 20_000, maxOutputBytes: 8 * 1024 * 1024,
  }).done;
  assert.equal(r.exitCode, 0, r.stderr);
  return [...r.stdout.matchAll(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s.*?(\d+)\s*$/gm)].filter((m) => Number(m[1]) === port).map((m) => Number(m[2]));
}
/** Whether this test could open the port itself. It lets go again at once. */
async function free(port: number): Promise<boolean> {
  const s = createServer();
  const got = await new Promise<boolean>((done) => { s.once("error", () => done(false)); s.listen(port, "127.0.0.1", () => done(true)); });
  if (got) await new Promise((done) => s.close(done));
  return got;
}
/** A connection from outside the program, as the browser's gate makes one. */
function open(port: number): Promise<{ socket: Socket; received: () => Buffer; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let held = Buffer.alloc(0);
    const closed = new Promise<void>((done) => socket.on("close", () => done()));
    socket.on("data", (d) => { held = Buffer.concat([held, d]); });
    socket.once("error", reject);
    socket.once("connect", () => { socket.on("error", () => undefined); resolve({ socket, received: () => held, closed }); });
  });
}

test("the port a browser is given is NEXUS's own: the program that serves it holds no TCP socket", { skip, timeout: 120_000 }, async () => {
  const s = await project();
  const server = await s.session.startServer({ script: "server.js" });
  const pid = Number(await get(`${server.origin}/pid`));
  assert.notEqual(pid, process.pid);
  assert.deepEqual(await listening(portOf(server.origin)), [process.pid], "NEXUS listens there, and nothing else does");
  assert.equal(await get(`${server.origin}/who`), `127.0.0.1 127.0.0.1:${portOf(server.origin)} 127.0.0.1 ${portOf(server.origin)}`, "what the program sees of it");
  await s.cleanup();
});

test("NEXUS never has to ask who listens on a port: the port list is not read at all", { skip, timeout: 120_000 }, async () => {
  const supervisor = new Watched();
  const s = await project("P1", "implementer", { supervisor });
  const server = await s.session.startServer({ script: "server.js" });
  const result = await s.session.run({ tool: "node-script", script: "reach.js", args: [server.origin] });
  assert.equal(result.stdout.trim(), "got own", result.stderr);
  assert.deepEqual(supervisor.executables.filter((e) => e.endsWith("netstat.exe")), []);
  await s.cleanup();
});

test("the port stays the run's after its server closes, stops or dies; nobody else can have it until the run ends", { skip, timeout: 120_000 }, async () => {
  const s = await project();
  const closed = await s.session.startServer({ script: "server.js" });
  const stopped = await s.session.startServer({ script: "server.js" });
  const died = await s.session.startServer({ script: "server.js" });
  await get(`${closed.origin}/close`);
  process.kill(Number(await get(`${died.origin}/pid`))); // the program this test just started through the host
  await until(() => s.host.records({ kind: "process" }).filter((r) => r.outcome === "running").length === 2);
  await stopped.stop();
  for (const server of [closed, stopped, died]) {
    const port = portOf(server.origin);
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(await free(port), false, `${server.origin} is still NEXUS's`);
    await assert.rejects(get(server.origin), "and nothing answers there");
  }
  // Someone who opens every address does not get what is sent to 127.0.0.1: the more exact address wins.
  let strangers = 0;
  const wide: Server = createServer((c) => { strangers++; c.end(); });
  await new Promise<void>((done) => { wide.once("error", () => done()); wide.listen(portOf(stopped.origin), "0.0.0.0", () => done()); });
  await assert.rejects(get(stopped.origin));
  assert.equal(strangers, 0);
  if (wide.listening) await new Promise((done) => wide.close(done));
  await s.session.close();
  for (const server of [closed, stopped, died]) assert.equal(await free(portOf(server.origin)), true, "freed when the run ends");
  await s.cleanup();
});

test("a program is its own client without any network: fetch, http, keep-alive, net, WebSocket, chosen ports", { timeout: 120_000 }, async () => {
  const s = await project();
  const result = await s.session.run({ tool: "node-script", script: "own.js" });
  const line = result.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  assert.ok(line, `${result.outcome}: ${result.stdout}${result.stderr}`);
  assert.deepEqual(JSON.parse(line.slice(7)), {
    fetch: "mine by fetch", localhost: "mine ", http: "mine by http from 127.0.0.1", keepAlive: "twice", net: "HTTP/1.1 200 OK",
    websocket: "over the channel", after: "EACCES", fixed: 34567, fixedAnswer: "fixed", taken: "EADDRINUSE",
  });
  assert.equal(result.outcome, "succeeded", "it ended by itself once its servers were closed");
  await s.cleanup();
});

test("a test run that starts a server and calls it works, and two projects may use the same port at once", { timeout: 120_000 }, async () => {
  const s = setup();
  const file = `import { test } from "node:test"; import assert from "node:assert/strict"; import { createServer } from "node:http";
test("serves", async () => {
  const server = createServer((q, r) => r.end(process.cwd().split(/[\\\\/]/).at(-1)));
  await new Promise((done) => server.listen(3000, "127.0.0.1", done));
  await new Promise((done) => setTimeout(done, 1000));
  assert.equal(await (await fetch("http://127.0.0.1:3000/")).text(), process.argv.at(-1) === "x" ? "" : process.cwd().split(/[\\\\/]/).at(-1));
  server.closeAllConnections(); server.close();
});`;
  for (const id of ["P1", "P2"]) s.host.createWorkspace(id, { "package.json": `{"type":"module"}`, "serves.test.js": file });
  const results = await Promise.all(["P1", "P2"].map(async (id) => (await s.host.openSession(owner(id))).run({ tool: "node-test", files: ["serves.test.js"] })));
  for (const r of results) assert.equal(r.outcome, "succeeded", r.stdout + r.stderr);
  await s.cleanup();
});

test("another run's programs, the reviewer's included, are not let through to a run's server", { timeout: 120_000 }, async () => {
  const s = await project();
  s.host.createWorkspace("P2", FILES);
  const server = await s.session.startServer({ script: "server.js" });
  s.session.writeFile("reach.test.js", `import { test } from "node:test";
test("reach", async () => { try { await fetch(${JSON.stringify(server.origin)}); console.log("got"); } catch (e) { console.log("refused " + (e.cause?.code ?? e.message)); } });`);
  const reviewer = await s.host.openSession(owner("P1", "reviewer"));
  const theirs = await s.host.openSession(owner("P2"));
  for (const result of [await reviewer.run({ tool: "node-test", files: ["reach.test.js"] }), await theirs.run({ tool: "node-script", script: "reach.js", args: [server.origin] })]) {
    assert.match(result.stdout, /refused EACCES/, result.stdout + result.stderr);
  }
  await s.cleanup();
});

test("large bodies cross intact in both directions, and a raw upgraded connection carries bytes both ways", { timeout: 120_000 }, async () => {
  const s = await project();
  const server = await s.session.startServer({ script: "server.js" });
  const body = randomBytes(5 * 1024 * 1024);
  const echoed = await (await fetch(`${server.origin}/echo`, { method: "POST", body, signal: AbortSignal.timeout(60_000) })).text();
  assert.equal(echoed, `${body.length} ${createHash("sha256").update(body).digest("hex")}`);
  const pattern = Buffer.from(await (await fetch(`${server.origin}/pattern`, { signal: AbortSignal.timeout(60_000) })).arrayBuffer());
  assert.equal(pattern.length, 3 * 1024 * 1024);
  assert.ok(pattern.every((b, i) => b === i % 251));
  const raw = await open(portOf(server.origin));
  raw.socket.write(`GET /raw HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: a2V5\r\n\r\nfirst bytes`);
  await until(() => raw.received().includes("first bytes"));
  raw.socket.write("and more");
  await until(() => raw.received().includes("and more"));
  const webSocket = new WebSocket(`${server.origin.replace("http", "ws")}/ws`);
  const said = await new Promise((resolve, reject) => {
    webSocket.onopen = () => webSocket.send("hello");
    webSocket.onmessage = (m) => resolve(m.data);
    webSocket.onerror = () => reject(new Error("websocket failed"));
  });
  assert.equal(said, "hello");
  webSocket.close();
  raw.socket.destroy();
  await s.cleanup();
});

test("a client that does not read holds the server back: NEXUS does not take in what it cannot pass on", { timeout: 120_000 }, async () => {
  const s = await project();
  const server = await s.session.startServer({ script: "server.js" });
  const before = process.memoryUsage().arrayBuffers;
  const slow = await open(portOf(server.origin));
  slow.socket.pause();
  slow.socket.write("GET /big HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  await new Promise((done) => setTimeout(done, 2000));
  const written = Number(await get(`${server.origin}/written`));
  assert.ok(written > 0 && written < 32 * 1024 * 1024, `the server could write ${written} bytes to a client that reads nothing`);
  assert.ok(process.memoryUsage().arrayBuffers - before < 32 * 1024 * 1024, "and NEXUS holds little of it");
  slow.socket.resume();
  await until(() => slow.received().length > written, 30_000);
  slow.socket.destroy();
  await s.cleanup();
});

test("connections held open end with the run, at once, and the port goes with it", { timeout: 120_000 }, async () => {
  const s = await project();
  const server = await s.session.startServer({ script: "server.js" });
  const held = await open(portOf(server.origin));
  held.socket.write("GET /hang HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  await until(() => held.received().includes("held"));
  const from = Date.now();
  const stopping = s.host.stopAll("halt");
  await held.closed;
  assert.ok(Date.now() - from < 2000, "the connection did not wait for anything");
  await stopping;
  assert.equal(await free(portOf(server.origin)), true);
  await s.cleanup();
});

test("a server takes only so many connections at once, and takes new ones when those are gone", { timeout: 120_000 }, async () => {
  const s = await project();
  const server = await s.session.startServer({ script: "server.js" });
  const all = await Promise.all(Array.from({ length: 100 }, () => open(portOf(server.origin))));
  let answered = 0;
  for (const c of all) c.socket.write("GET /hang HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  let gone = 0;
  for (const c of all) void c.closed.then(() => { gone++; });
  await until(() => { answered = all.filter((c) => c.received().includes("held")).length; return answered + gone === all.length; }, 30_000);
  assert.ok(answered <= 64 && answered >= 32, `${answered} were served at once`);
  for (const c of all) c.socket.destroy();
  await until(() => gone === all.length);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(await get(server.origin), "own");
  await s.cleanup();
});

test("a program that opens a listener or a connection of its own anyway gets neither", { skip, timeout: 120_000 }, async () => {
  let hits = 0;
  const other = createServer((c) => { hits++; c.end(); });
  await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
  const s = await project();
  const result = await s.session.run({ tool: "node-script", script: "hostile.js", args: [String((other.address() as { port: number }).port)] });
  assert.deepEqual(result.stdout.trim().split("\n"), ["bind refused", "listen refused", "open EACCES", "open EACCES", "open EACCES", "out EACCES"], result.stderr);
  assert.equal(hits, 0);
  await new Promise((done) => other.close(done));
  await s.cleanup();
});

test("a program that says nonsense on its channel is ended, and the refusal is recorded", { timeout: 120_000 }, async () => {
  const s = await project();
  const result = await s.session.run({ tool: "node-script", script: "nonsense.js" });
  assert.notEqual(result.outcome, "succeeded");
  assert.ok(s.host.records({ kind: "refusal" }).some((r) => r.outcome === "CHANNEL_REFUSED"), JSON.stringify(s.host.records({ kind: "refusal" })));
  await s.cleanup();
});

test("what was carried for a server is recorded with what it used", { timeout: 120_000 }, async () => {
  const s = await project();
  const server = await s.session.startServer({ script: "server.js" });
  await get(server.origin);
  await server.stop();
  const usage = s.host.records({ kind: "process" })[0]!.usage!;
  assert.ok(usage.connections! >= 1, JSON.stringify(usage));
  assert.ok(usage.relayedBytes! > 0);
  await s.cleanup();
});

// NEXUS-08 review C (RC-7).
test("a development server keeps nothing of clients that half-close during an answer and go", { timeout: 120_000 }, async () => {
  const s = setup();
  s.host.createWorkspace("P1", { "package.json": `{"type":"module"}`, "server.js": `import { createServer } from "node:http";
const server = createServer((req, res) => {
  if (req.url === "/held") return server.getConnections((e, n) => res.end(String(n)));
  res.end(Buffer.alloc(2_000_000, 120));
});
server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port + "/"));` });
  const session = await s.host.openSession(owner());
  const server = await session.startServer({ script: "server.js" });
  const clients = await Promise.all(Array.from({ length: 8 }, () => open(portOf(server.origin))));
  for (const c of clients) { c.socket.pause(); c.socket.write("GET /file HTTP/1.1\r\nHost: x\r\n\r\n"); }
  await new Promise((done) => setTimeout(done, 300));
  for (const c of clients) c.socket.end();
  await new Promise((done) => setTimeout(done, 300));
  for (const c of clients) c.socket.destroy();
  let held = "";
  for (let i = 0; i < 50 && held !== "1"; i++) {
    await new Promise((done) => setTimeout(done, 100));
    held = await (await fetch(`${server.origin}/held`, { signal: AbortSignal.timeout(5000) })).text();
  }
  assert.equal(held, "1", "only the connection that asks");
  await s.cleanup();
});
