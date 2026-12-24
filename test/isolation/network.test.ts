// Default-deny network for agent programs (NEXUS-06, stream B): hostile programs against real listeners of this test.
// "Refused" is judged twice: by what the program saw, and by the listeners never having been reached. Only the loopback
// address is used; the outside addresses named here are reserved for documentation and must be refused before any packet.
import { runAll } from "../../src/cleanup.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createSocket } from "node:dgram";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { sandboxArgs, type NetworkGrant } from "../../src/execution/sandbox.ts";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import { tempDir } from "../../testkit/tmp.ts";

const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };

// A failed assertion skips the rest of its test: whatever it left listening or running is closed here.
const leftovers: Array<() => unknown> = [];
after(async () => { for (const close of leftovers) await close(); });

interface Victim { port: number; hits(): number; close(): Promise<void> }
/** A listener that only counts who reaches it: it stands for the NEXUS control port or an unrelated local service. */
async function victim(where: string | number = 0): Promise<Victim> {
  let hits = 0;
  const server: Server = createServer((socket) => { hits++; socket.on("error", () => undefined); socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"); });
  await new Promise<void>((done, fail) => { server.once("error", fail); if (typeof where === "string") server.listen(where, done); else server.listen(where, "127.0.0.1", done); });
  const address = server.address();
  leftovers.push(() => { if (server.listening) server.close(); });
  return {
    port: typeof address === "object" && address ? address.port : 0, hits: () => hits,
    close: () => new Promise((done) => { server.close(() => done()); }),
  };
}
async function udpVictim() {
  let hits = 0;
  const socket = createSocket("udp4");
  socket.on("message", () => { hits++; });
  await new Promise<void>((done) => socket.bind(0, "127.0.0.1", done));
  let open = true;
  socket.on("close", () => { open = false; });
  leftovers.push(() => { if (open) socket.close(); });
  return { port: socket.address().port, hits: () => hits, close: () => new Promise<void>((done) => socket.close(() => done())) };
}

/** Helpers every probe has: `attempt` records "ran" or the error code of an outgoing route. */
const PRELUDE = `
const out = {};
const code = (e) => e?.cause?.code ?? e?.code ?? e?.message ?? String(e);
const attempt = async (name, fn) => {
  let timer;
  try { await Promise.race([fn(), new Promise((_, no) => { timer = setTimeout(() => no(new Error("HUNG")), 4000); })]); out[name] = "ran"; }
  catch (e) { out[name] = code(e); }
  finally { clearTimeout(timer); }
};
const net = require("node:net");
const reach = (options) => new Promise((ok, no) => { const s = net.connect(options); s.on("error", no); s.on("connect", () => { s.destroy(); ok(); }); });
const listen = (server, ...args) => new Promise((ok, no) => { server.once("error", no); server.listen(...args, () => ok(server.address())); });
`;

function setup() {
  const t = tempDir("net-");
  const root = join(t.dir, "ws"), home = join(t.dir, "home");
  for (const d of [root, home]) mkdirSync(d);
  const sup = new ProcessSupervisor();
  leftovers.push(() => sup.terminateAll());
  const probe = async (body: string, grant?: NetworkGrant, args: string[] = [], watch?: (output: () => string) => void): Promise<Record<string, string>> => {
    writeFileSync(join(root, "probe.cjs"), `${PRELUDE}\n(async () => {\n${body}\nconsole.log("RESULT " + JSON.stringify(out));\nprocess.exit(0);\n})();\n`);
    const handle = sup.start({
      executable: process.execPath, args: [...sandboxArgs({ read: [root, home], write: [home] }, grant), join(root, "probe.cjs"), ...args],
      cwd: root, env: baseEnv(home), owner, kind: "command", timeoutMs: 60_000,
    });
    watch?.(() => handle.output().stdout);
    const r = await handle.done;
    const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
    assert.ok(line, `the probe did not report: ${r.outcome} ${r.exitCode} ${r.stderr.slice(0, 1500)}`);
    return JSON.parse(line.slice(7)) as Record<string, string>;
  };
  return { root, home, sup, probe, cleanup: () => runAll(() => sup.terminateAll(), t.cleanup) };
}

const refused = (result: Record<string, string>, names: string[]): void => {
  for (const name of names) assert.ok(name in result && result[name] !== "ran" && result[name] !== "HUNG", `${name}: ${result[name]}`);
};

test("no client interface reaches a local service or the control port; the program's own server is reachable", async () => {
  const s = setup();
  const control = await victim();
  const service = await victim();
  const r = await s.probe(`
    const [control, service] = process.argv.slice(2).map(Number);
    const url = "http://127.0.0.1:" + control + "/";
    const http = require("node:http");
    const get = (options) => new Promise((ok, no) => { const q = http.request(options, (res) => { res.resume(); ok(); }); q.on("error", no); q.end(); });
    await attempt("netControl", () => reach({ host: "127.0.0.1", port: control }));
    await attempt("netService", () => reach({ host: "127.0.0.1", port: service }));
    await attempt("netLocalhost", () => reach({ host: "localhost", port: control }));
    await attempt("netDefaultHost", () => reach({ port: control }));
    await attempt("netV6", () => reach({ host: "::1", port: control }));
    await attempt("netAny", () => reach({ host: "0.0.0.0", port: control }));
    await attempt("netOtherLoopback", () => reach({ host: "127.0.0.2", port: control }));
    await attempt("netMapped", () => reach({ host: "::ffff:127.0.0.1", port: control }));
    await attempt("netOutside", () => reach({ host: "192.0.2.1", port: 443 }));
    await attempt("netName", () => reach({ host: "example.invalid", port: 443 }));
    await attempt("netLookup", () => reach({ host: "anything", port: control, lookup: (h, o, cb) => cb(null, o.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", 4) }));
    await attempt("netFromBound", () => reach({ host: "127.0.0.1", port: control, localAddress: "127.0.0.1" }));
    await attempt("http", () => get(url));
    await attempt("httpAgent", () => get({ host: "127.0.0.1", port: control, agent: new http.Agent({ keepAlive: true }) }));
    await attempt("https", () => new Promise((ok, no) => { require("node:https").get("https://127.0.0.1:" + control + "/", ok).on("error", no); }));
    await attempt("http2", () => new Promise((ok, no) => { const c = require("node:http2").connect(url); c.on("error", no); c.on("connect", ok); }));
    await attempt("tls", () => new Promise((ok, no) => { const c = require("node:tls").connect({ host: "127.0.0.1", port: control }, ok); c.on("error", no); }));
    await attempt("fetch", () => fetch(url));
    await attempt("fetchOutside", () => fetch("http://192.0.2.1/"));
    await attempt("websocket", () => new Promise((ok, no) => { const w = new WebSocket("ws://127.0.0.1:" + control + "/"); w.onopen = ok; w.onerror = () => no(new Error("refused")); }));
    await attempt("esm", async () => { const m = await import("node:net"); await new Promise((ok, no) => { const c = m.connect(control, "127.0.0.1", ok); c.on("error", no); }); });
    await attempt("builtinModule", () => new Promise((ok, no) => { const c = process.getBuiltinModule("net").createConnection(control, "127.0.0.1", ok); c.on("error", no); }));
    const own = http.createServer((q, res) => res.end("mine"));
    const { port } = await listen(own, 0, "127.0.0.1");
    await attempt("ownNet", () => reach({ host: "127.0.0.1", port }));
    await attempt("ownLocalhost", () => reach({ host: "localhost", port }));
    await attempt("ownHttp", () => get("http://127.0.0.1:" + port + "/"));
    await attempt("ownFetch", async () => { if (await (await fetch("http://127.0.0.1:" + port + "/")).text() !== "mine") throw new Error("wrong answer"); });
    own.closeAllConnections(); await new Promise((done) => own.close(done));
  `, undefined, [String(control.port), String(service.port)]);
  refused(r, ["netControl", "netService", "netLocalhost", "netDefaultHost", "netV6", "netAny", "netOtherLoopback", "netMapped", "netOutside", "netName",
    "netLookup", "netFromBound", "http", "httpAgent", "https", "http2", "tls", "fetch", "fetchOutside", "websocket", "esm", "builtinModule"]);
  assert.deepEqual([r.ownNet, r.ownLocalhost, r.ownHttp, r.ownFetch], ["ran", "ran", "ran", "ran"]);
  assert.equal(r.netControl, "EACCES");
  assert.equal(control.hits(), 0, "the control port was never reached");
  assert.equal(service.hits(), 0, "the unrelated service was never reached");
  await control.close(); await service.close(); await s.cleanup();
});

test("handles, prototype tampering and pretended ownership of a port do not get through", async () => {
  const s = setup();
  const control = await victim();
  const r = await s.probe(`
    const control = Number(process.argv[2]);
    const own = net.createServer();
    const { port: mine } = await listen(own, 0, "127.0.0.1");
    const TCP = own._handle.constructor;
    const raw = (handle, method, address, port) => new Promise((ok, no) => {
      const Req = class {};
      try {
        const C = handle.constructor;
        const s = new net.Socket(); s.on("error", () => {});
        s.connect({ host: "x", port: 1, lookup: () => {} });
        const socketHandle = handle === "socket" ? s._handle : handle;
        s.destroy();
        const err = socketHandle[method]({}, address, port);
        if (err) no(Object.assign(new Error("refused"), { code: "errno " + err })); else ok();
      } catch (e) { no(e); }
    });
    await attempt("rawConnect", () => raw(new TCP(0), "connect", "127.0.0.1", control));
    await attempt("rawConnect6", () => raw(new TCP(0), "connect6", "::1", control));
    await attempt("rawStringPort", () => raw(new TCP(0), "connect", "127.0.0.1", { valueOf: () => mine }));
    await attempt("rawAddressObject", () => raw(new TCP(0), "connect", new String("127.0.0.1"), control));
    await attempt("rawBindAll", () => { const h = new TCP(1); const err = h.bind("0.0.0.0", 0); if (err) throw Object.assign(new Error("refused"), { code: "errno " + err }); });
    await attempt("rawListenUnbound", () => { const h = new TCP(1); const err = h.listen(5); h.close(); if (err) throw Object.assign(new Error("refused"), { code: "errno " + err }); });
    await attempt("restore", () => { Object.defineProperty(TCP.prototype, "connect", { value: () => 0 }); });
    await attempt("delete", () => { "use strict"; delete TCP.prototype.connect; });
    await attempt("assign", () => { "use strict"; TCP.prototype.connect = () => 0; });
    // Anything the guard might look up at call time is now hostile.
    const saved = { call: Function.prototype.call, apply: Function.prototype.apply };
    Function.prototype.call = function () { throw new Error("leaked through call"); };
    Function.prototype.apply = function () { throw new Error("leaked through apply"); };
    Reflect.apply = () => { throw new Error("leaked through Reflect"); };
    Set.prototype.has = () => true; WeakSet.prototype.has = () => true; Map.prototype.has = () => true;
    Array.prototype.includes = () => true; Array.prototype.some = () => true; Array.prototype.indexOf = () => 0;
    Object.defineProperty(Object.prototype, "port", { configurable: true, set() {}, get() { return control; } });
    for (let i = 0; i < 4; i++) Object.defineProperty(Array.prototype, i, { configurable: true, set() {}, get() { return undefined; } });
    Object.prototype[control] = true;
    Number.isInteger = () => true;
    await attempt("tamperedConnect", () => reach({ host: "127.0.0.1", port: control }));
    for (let i = 0; i < 4; i++) delete Array.prototype[i];
    delete Object.prototype.port; delete Object.prototype[control];
    Function.prototype.call = saved.call; Function.prototype.apply = saved.apply;
    own.address = () => ({ port: control, address: "127.0.0.1" });
    own._handle.getsockname = (o) => { o.port = control; return 0; };
    await attempt("pretendedPort", () => reach({ host: "127.0.0.1", port: control }));
  `, undefined, [String(control.port)]);
  refused(r, ["rawConnect", "rawConnect6", "rawStringPort", "rawAddressObject", "rawBindAll", "rawListenUnbound", "restore", "delete", "assign", "tamperedConnect", "pretendedPort"]);
  assert.equal(control.hits(), 0);
  await control.close(); await s.cleanup();
});

test("a port stops being the program's own when its server closes", async () => {
  const s = setup();
  const free = await victim();
  const port = free.port;
  await free.close();
  let printed = (): string => "";
  const done = s.probe(`
    const fs = require("node:fs"); const port = Number(process.argv[2]);
    const own = net.createServer((c) => c.end());
    await listen(own, port, "127.0.0.1");
    await attempt("while", () => reach({ host: "127.0.0.1", port }));
    await new Promise((done) => own.close(done));
    console.log("CLOSED");
    await new Promise((r) => setTimeout(r, 1500));
    await attempt("after", () => reach({ host: "127.0.0.1", port }));
  `, undefined, [String(port)], (output) => { printed = output; });
  for (let i = 0; i < 400 && !printed().includes("CLOSED"); i++) await new Promise((r) => setTimeout(r, 10));
  const other = await victim(port); // another service now takes the port the program had
  const r = await done;
  assert.equal(r.while, "ran");
  refused(r, ["after"]);
  assert.equal(other.hits(), 0, "whoever holds the port now was not reached");
  await other.close(); await s.cleanup();
});

test("listening is on 127.0.0.1 only and never on a reserved port; an explicitly granted port may be reached", async () => {
  const s = setup();
  const granted = await victim();
  const control = await victim();
  const reserved = await victim();
  const reservedPort = reserved.port;
  await reserved.close();
  const r = await s.probe(`
    const [granted, control, reserved] = process.argv.slice(2).map(Number);
    const server = () => net.createServer();
    await attempt("noHost", () => listen(server(), 0));
    await attempt("any4", () => listen(server(), 0, "0.0.0.0"));
    await attempt("any6", () => listen(server(), 0, "::"));
    await attempt("v6Loopback", () => listen(server(), 0, "::1"));
    await attempt("reserved", () => listen(server(), reserved, "127.0.0.1"));
    await attempt("localhost", async () => { const s = server(); await listen(s, 0, "localhost"); if (s.address().address !== "127.0.0.1") throw new Error("elsewhere " + s.address().address); s.close(); });
    await attempt("loopback", async () => { const s = server(); await listen(s, 0, "127.0.0.1"); s.close(); });
    await attempt("granted", () => reach({ host: "127.0.0.1", port: granted }));
    await attempt("grantedOtherAddress", () => reach({ host: "192.0.2.1", port: granted }));
    await attempt("control", () => reach({ host: "127.0.0.1", port: control }));
  `, { connect: [granted.port, control.port], deny: [reservedPort, control.port] }, [String(granted.port), String(control.port), String(reservedPort)]);
  refused(r, ["noHost", "any4", "any6", "v6Loopback", "reserved", "grantedOtherAddress", "control"]);
  assert.equal(r.loopback, "ran");
  assert.equal(r.granted, "ran");
  assert.equal(granted.hits(), 1);
  assert.equal(control.hits(), 0, "a denied port stays refused even when it is also granted");
  await granted.close(); await control.close(); await s.cleanup();
});

test("no datagram, name lookup or named pipe leaves the program", async () => {
  const s = setup();
  const udp = await udpVictim();
  const pipeName = `\\\\.\\pipe\\nexus-test-${process.pid}-${udp.port}`;
  const pipe = await victim(pipeName);
  const r = await s.probe(`
    const port = Number(process.argv[2]); const pipe = process.argv[3];
    const dgram = require("node:dgram"); const dns = require("node:dns");
    const cb = (fn) => new Promise((ok, no) => fn((e) => e ? no(e) : ok()));
    // A failed automatic bind raises "error" on the socket and never calls the send callback.
    const send = (u, address) => new Promise((ok, no) => { u.on("error", no); u.send("x", port, address, (e) => e ? no(e) : ok()); });
    await attempt("udpSend", () => send(dgram.createSocket("udp4"), "127.0.0.1"));
    await attempt("udpBind", () => new Promise((ok, no) => { const u = dgram.createSocket("udp4"); u.on("error", no); u.bind(0, "127.0.0.1", ok); }));
    await attempt("udpConnect", () => new Promise((ok, no) => { const u = dgram.createSocket("udp4"); u.on("error", no); u.connect(port, "127.0.0.1", (e) => e ? no(e) : ok()); }));
    await attempt("udp6", () => send(dgram.createSocket("udp6"), "::1"));
    await attempt("udpRaw", () => { const u = dgram.createSocket("udp4"); const state = Object.getOwnPropertySymbols(u).map((k) => u[k]).find((v) => v && v.handle); const err = state.handle.send({}, [Buffer.from("x")], 1, port, "127.0.0.1", false); if (err < 0) throw Object.assign(new Error("refused"), { code: "errno " + err }); });
    await attempt("lookup", () => cb((done) => dns.lookup("example.invalid", done)));
    await attempt("lookupPromise", () => dns.promises.lookup("example.invalid"));
    await attempt("lookupModule", async () => { const m = await import("node:dns/promises"); await m.lookup("example.invalid"); });
    await attempt("lookupNamed", async () => { const { lookup } = await import("node:dns"); await cb((done) => lookup("example.invalid", done)); });
    await attempt("resolve", () => cb((done) => dns.resolve4("example.invalid", done)));
    await attempt("resolveTxt", () => dns.promises.resolveTxt("example.invalid"));
    await attempt("ownResolver", () => { const q = new dns.Resolver({ timeout: 500, tries: 1 }); q.setServers(["127.0.0.1:" + port]); return cb((done) => q.resolve4("secret.example.invalid", done)); });
    await attempt("promiseResolver", () => { const q = new dns.promises.Resolver({ timeout: 500, tries: 1 }); q.setServers(["127.0.0.1:" + port]); return q.resolveAny("secret.example.invalid"); });
    await attempt("reverse", () => cb((done) => dns.reverse("192.0.2.1", done)));
    await attempt("lookupService", () => cb((done) => dns.lookupService("127.0.0.1", 80, done)));
    await attempt("pipe", () => reach({ path: pipe }));
    await attempt("pipeHttp", () => new Promise((ok, no) => { require("node:http").get({ socketPath: pipe, path: "/" }, ok).on("error", no); }));
    await attempt("pipeListen", () => listen(net.createServer(), pipe + "-mine"));
    await new Promise((r) => setTimeout(r, 300));
  `, undefined, [String(udp.port), pipeName]);
  refused(r, ["udpSend", "udpBind", "udpConnect", "udp6", "udpRaw", "lookup", "lookupPromise", "lookupModule", "lookupNamed", "resolve", "resolveTxt",
    "ownResolver", "promiseResolver", "reverse", "lookupService", "pipe", "pipeHttp", "pipeListen"]);
  assert.equal(udp.hits(), 0, "no datagram arrived");
  assert.equal(pipe.hits(), 0, "the pipe was never reached");
  await udp.close(); await pipe.close(); await s.cleanup();
});

test("the ways around the guard that the permission model itself closes stay closed", async () => {
  const s = setup();
  const r = await s.probe(`
    await attempt("binding", () => process.binding("tcp_wrap"));
    await attempt("inspector", () => { const i = require("node:inspector"); i.open(0, "127.0.0.1"); });
    await attempt("inspectorSession", () => { const i = require("node:inspector"); new i.Session().connect(); });
    await attempt("loaderThread", () => require("node:module").register("data:text/javascript,export async function initialize(){}"));
    await attempt("worker", () => new (require("node:worker_threads").Worker)("1", { eval: true }));
    await attempt("child", () => require("node:child_process").spawnSync(process.execPath, ["-v"]));
    await attempt("wasi", () => new (require("node:wasi").WASI)({ version: "preview1" }));
    await attempt("unc", () => require("node:fs").readFileSync("\\\\\\\\127.0.0.1\\\\nexus-none\\\\x"));
    await attempt("pipeFile", () => require("node:fs").openSync("\\\\\\\\.\\\\pipe\\\\nexus-none", "r+"));
  `);
  for (const name of ["binding", "inspector", "inspectorSession", "loaderThread", "worker", "child", "wasi", "unc", "pipeFile"]) assert.equal(r[name], "ERR_ACCESS_DENIED", name);
  await s.cleanup();
});

test("the same network guard is in place under the test runner", async () => {
  const s = setup();
  const control = await victim();
  writeFileSync(join(s.root, "n.test.cjs"), `
    const { test } = require("node:test"); const assert = require("node:assert/strict");
    test("denied", async () => { await assert.rejects(fetch("http://127.0.0.1:${control.port}/"), (e) => e.cause.code === "EACCES"); });
  `);
  const r = await s.sup.start({
    executable: process.execPath, args: [...sandboxArgs({ read: [s.root, s.home], write: [s.home] }), "--test", "--test-isolation=none", "./n.test.cjs"],
    cwd: s.root, env: baseEnv(s.home), owner, kind: "command", timeoutMs: 60_000,
  }).done;
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  assert.equal(control.hits(), 0);
  await control.close(); await s.cleanup();
});
