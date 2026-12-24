// The gate is the only proxy of a NEXUS browser: whatever the browser process connects to, it connects to through here.
// These tests speak to it directly, as a hostile client would.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { createHash } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { openGate, type Gate } from "../../src/browser/gate.ts";
import { site } from "./helpers.ts";

interface Answer { status: number; body: string; headers: IncomingMessage["headers"] }

/** A request in proxy form (absolute URL as the request target), or with any other target given as `path`. */
function ask(gate: Gate, path: string, opts: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: gate.port, path, method: opts.method ?? "GET", headers: opts.headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

function tunnel(gate: Gate, target: string): Promise<{ status: number; socket: Duplex }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: gate.port, method: "CONNECT", path: target, agent: false });
    req.on("connect", (res, socket) => { socket.on("error", () => undefined); resolve({ status: res.statusCode!, socket }); });
    req.on("error", reject);
    req.end();
  });
}

/** Everything the other end says until it closes. */
const said = (socket: Duplex): Promise<string> => new Promise((resolve) => {
  let text = "";
  socket.on("data", (d) => { text += d; });
  socket.on("close", () => resolve(text));
});

test("an allowed origin is served through the gate: method, body, status and repeated headers", async () => {
  let body = "";
  const web = await site((req, res) => {
    req.on("data", (d) => { body += d; });
    req.on("end", () => { res.writeHead(201, { "set-cookie": ["a=1", "b=2"], "x-host": req.headers.host ?? "" }); res.end("made"); });
  });
  const gate = await openGate(() => [web.origin]);
  try {
    const got = await ask(gate, web.origin + "/thing?q=1", { method: "POST", body: "payload", headers: { host: "elsewhere.invalid", "proxy-connection": "keep-alive" } });
    assert.equal(got.status, 201);
    assert.equal(got.body, "made");
    assert.deepEqual(got.headers["set-cookie"], ["a=1", "b=2"]);
    assert.equal(got.headers["x-host"], `127.0.0.1:${web.port}`, "the Host header is that of the target, whatever was sent");
    assert.equal(body, "payload");
    assert.deepEqual(web.requests, ["POST /thing?q=1"]);
  } finally { await runAll(() => gate.close(), () => web.close()); }
});

test("an origin that is not allowed gets not even a connection, and the refusal is reported", async () => {
  const allowed = await site();
  const forbidden = await site();
  const refused: string[] = [];
  const gate = await openGate(() => [allowed.origin], (method, url) => refused.push(`${method} ${url}`));
  try {
    for (const url of [forbidden.origin + "/x", `http://localhost:${forbidden.port}/x`, `http://localhost:${allowed.port}/x`, `http://127.0.0.1:${gate.port}/self`]) {
      await assert.rejects(ask(gate, url), url);
    }
    await assert.rejects(ask(gate, "/origin-form"), "a request that is not for a proxy");
    assert.equal((await tunnel(gate, `127.0.0.1:${forbidden.port}`)).status, 403);
    assert.equal(forbidden.connections(), 0);
    assert.equal(allowed.connections(), 0);
    assert.ok(refused.includes(`GET ${forbidden.origin}/x`), refused.join(", "));
    assert.ok(refused.includes(`CONNECT 127.0.0.1:${forbidden.port}`), refused.join(", "));
  } finally { await runAll(() => gate.close(), () => allowed.close(), () => forbidden.close()); }
});

test("nothing but loopback is ever connected to, even when it is on the allowed list", async () => {
  const refused: string[] = [];
  const outside = ["http://nexus-test.invalid", "http://192.0.2.1:80", "http://169.254.1.1", "http://0.0.0.0:80", "http://[::ffff:192.0.2.1]", "http://127.0.0.1.nexus-test.invalid"];
  const gate = await openGate(() => outside, (method, url) => refused.push(`${method} ${url}`));
  try {
    for (const origin of outside) await assert.rejects(ask(gate, origin + "/"), origin);
    assert.equal((await tunnel(gate, "192.0.2.1:80")).status, 403);
    assert.equal((await tunnel(gate, "nexus-test.invalid:80")).status, 403);
    assert.equal(refused.length, outside.length + 2);
  } finally { await gate.close(); }
});

test("localhost is served when it is the allowed origin, by this computer's loopback address", async () => {
  const web = await site((_req, res) => res.end("hello"));
  const gate = await openGate(() => [`http://localhost:${web.port}`]);
  try {
    assert.equal((await ask(gate, `http://localhost:${web.port}/`)).body, "hello");
  } finally { await runAll(() => gate.close(), () => web.close()); }
});

test("the allowed list is read at every request", async () => {
  const web = await site();
  const origins: string[] = [];
  const gate = await openGate(() => origins);
  try {
    await assert.rejects(ask(gate, web.origin + "/"));
    origins.push(web.origin);
    assert.equal((await ask(gate, web.origin + "/")).status, 200);
    origins.pop();
    await assert.rejects(ask(gate, web.origin + "/"));
    assert.equal(web.requests.length, 1);
  } finally { await runAll(() => gate.close(), () => web.close()); }
});

test("a WebSocket handshake through a tunnel reaches an allowed origin and only that one", async () => {
  const web = await site();
  const other = await site();
  web.server.removeAllListeners("upgrade");
  web.server.on("upgrade", (req, socket) => {
    web.requests.push(`UPGRADE ${req.url}`);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\nfrom-server`);
    socket.on("data", (d) => socket.end(`echo:${d}`));
  });
  const gate = await openGate(() => [web.origin]);
  try {
    const { status, socket } = await tunnel(gate, `127.0.0.1:${web.port}`);
    assert.equal(status, 200);
    const all = said(socket);
    socket.on("data", (d) => { if (String(d).includes("from-server")) socket.write("ping"); });
    // The handshake names another server: the tunnel goes where it was opened to, whatever is asked inside it.
    socket.write(`GET /live HTTP/1.1\r\nHost: 127.0.0.1:${other.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    const text = await all;
    assert.match(text, /^HTTP\/1\.1 101 /);
    assert.match(text, /from-server/);
    assert.match(text, /echo:ping/);
    assert.deepEqual(web.requests, ["UPGRADE /live"]);
    assert.equal(other.connections(), 0);
  } finally { await runAll(() => gate.close(), () => web.close(), () => other.close()); }
});

test("a tunnel that carries something other than HTTP is closed", async () => {
  const web = await site();
  const gate = await openGate(() => [web.origin]);
  try {
    const { socket } = await tunnel(gate, `127.0.0.1:${web.port}`);
    const all = said(socket);
    socket.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5])); // the start of a TLS handshake
    assert.doesNotMatch(await all, / 200 /);
    assert.deepEqual(web.requests, []);
  } finally { await runAll(() => gate.close(), () => web.close()); }
});

test("close() ends the listener and every connection, open tunnels included", async () => {
  const web = await site();
  const gate = await openGate(() => [web.origin]);
  const { socket } = await tunnel(gate, `127.0.0.1:${web.port}`);
  const all = said(socket);
  await gate.close();
  await all;
  await assert.rejects(ask(gate, web.origin + "/"), { code: "ECONNREFUSED" });
  await web.close();
});

// Both sides of the gate are untrusted: the servers are written by agents, and any program on this computer can reach
// its port. Nothing either of them sends may end NEXUS.
test("an answer that cannot be passed on fails that request only", async () => {
  const web = await site((req, res) => {
    if (req.url === "/good") return void res.end("still here");
    res.socket!.end("HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n");
  });
  const gate = await openGate(() => [web.origin]);
  try {
    await assert.rejects(ask(gate, web.origin + "/bad"));
    assert.equal((await ask(gate, web.origin + "/good")).body, "still here");
  } finally { await runAll(() => gate.close(), () => web.close()); }
});

test("a request that cannot be passed on is dropped, inside a tunnel too", async () => {
  const web = await site((_req, res) => res.end("still here"));
  const gate = await openGate(() => [web.origin]);
  try {
    const { socket } = await tunnel(gate, `127.0.0.1:${web.port}`);
    const all = said(socket);
    socket.write(Buffer.from("GET /\u00ff HTTP/1.1\r\nHost: x\r\n\r\n", "latin1"));
    assert.doesNotMatch(await all, /still here/);
    assert.equal((await ask(gate, web.origin + "/")).body, "still here");
  } finally { await runAll(() => gate.close(), () => web.close()); }
});

test("an allowed origin is asked about again at each connection, and refused when it can no longer be confirmed", async () => {
  const web = await site();
  let mine = true;
  const asked: number[] = [];
  const gate = await openGate(() => [web.origin], () => undefined, async (port) => { asked.push(port); return mine; });
  try {
    assert.equal((await ask(gate, web.origin + "/one")).status, 200);
    mine = false;
    await assert.rejects(ask(gate, web.origin + "/two"));
    const { status, socket } = await tunnel(gate, `127.0.0.1:${web.port}`);
    assert.equal(status, 403);
    socket.destroy();
    assert.deepEqual(web.requests, ["GET /one"]);
    assert.deepEqual(asked, [web.port, web.port, web.port]);
  } finally { await runAll(() => gate.close(), () => web.close()); }
});

// NEXUS-08 review C (RC-6).
test("a server that switches protocols for a request that asked for no such thing gets that request ended", async () => {
  const web = createServer((socket) => { socket.on("error", () => undefined); socket.on("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")); });
  await new Promise<void>((done) => web.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const gate = await openGate(() => [origin]);
  try {
    const answered = ask(gate, origin + "/plain").then((a) => `answered ${a.status}`, () => "ended");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((done) => { timer = setTimeout(() => done("left waiting"), 3000); });
    assert.equal(await Promise.race([answered, late]), "ended");
    clearTimeout(timer);
  } finally { await runAll(() => gate.close(), () => new Promise((done) => { web.close(done); })); }
});
