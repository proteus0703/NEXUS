// Development servers: real loopback servers started inside the permission model. Nothing leaves this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer as createListener } from "node:http";
import { owner, setup, until } from "./helpers.ts";

const SERVER = `
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const server = createServer((req, res) => {
  let outcome = "written";
  if (req.url?.startsWith("/write?")) { try { writeFileSync(decodeURIComponent(req.url.slice(7)), "from the server"); } catch (e) { outcome = e.code; } }
  res.end(req.url?.startsWith("/write?") ? outcome : "hello from " + process.env.HOST + " asked port " + process.env.PORT + " pid " + process.pid);
});
server.listen(Number(process.env.PORT), process.env.HOST, () => console.log("listening on http://127.0.0.1:" + server.address().port + "/"));
`;
/** Listens on the loopback ports it is told to announce, when they are free, then announces exactly what it is told to. */
const ANNOUNCE = `import { createServer } from "node:http"; for (const m of process.argv.slice(2).join("").matchAll(/http:\\/\\/127\\.0\\.0\\.1:(\\d+)/g)) { const port = Number(m[1]); if (port < 1 || port > 65535) continue; const s = createServer(); await new Promise((done) => { s.once("error", done); s.listen(port, "127.0.0.1", done); }); } for (const part of process.argv.slice(2)) { process.stdout.write(part); await new Promise((r) => setTimeout(r, 150)); } setInterval(() => {}, 1000);`;
const FILES = { "package.json": `{"type":"module"}`, "server.js": SERVER, "announce.js": ANNOUNCE, "quit.js": `console.error("cannot start"); process.exit(1);` };

function project(options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  return { ...s, ws: s.host.createWorkspace("P1", FILES) };
}
const get = async (url: string): Promise<string> => (await fetch(url, { signal: AbortSignal.timeout(5000) })).text();
const serverPid = async (origin: string): Promise<number> => Number((await get(origin)).split(" pid ")[1]);
const refusing = (origin: string) => assert.rejects(get(origin));
const announce = (...parts: string[]) => ({ script: "announce.js", args: parts });

test("a server gets PORT=0 on 127.0.0.1, its printed origin is returned, and stop ends it", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const server = await session.startServer({ script: "server.js" });
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(await get(server.origin), /hello from 127\.0\.0\.1 asked port 0/);
  assert.equal(s.host.records({ kind: "process" })[0]!.outcome, "running");
  await server.stop();
  await server.stop();
  await refusing(server.origin);
  assert.equal(s.host.records({ kind: "process" })[0]!.outcome, "cancelled");
  assert.match(s.host.readEvidence("P1", session.evidence()[0]!.id).data.toString(), /listening on/);
  await s.cleanup();
});

test("closing the session stops its servers", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const a = await session.startServer({ script: "server.js" });
  const b = await session.startServer({ script: "server.js" });
  assert.notEqual(a.origin, b.origin);
  await session.close();
  await refusing(a.origin);
  await refusing(b.origin);
  assert.ok(s.host.records({ kind: "process" }).every((r) => r.outcome === "cancelled"));
  await s.cleanup();
});

test("a reviewer's server serves its copy and can write neither it nor the workspace", async () => {
  const s = project();
  const session = await s.host.openSession(owner("P1", "reviewer"));
  const server = await session.startServer({ script: "server.js" });
  for (const target of [join(s.ws, "new.txt"), join(s.ws, "server.js"), join(session.root, "new.txt"), "new.txt"]) {
    assert.equal(await get(`${server.origin}/write?${encodeURIComponent(target)}`), "ERR_ACCESS_DENIED", target);
  }
  assert.equal(existsSync(join(s.ws, "new.txt")), false);
  assert.equal(readFileSync(join(s.ws, "server.js"), "utf8"), SERVER);
  await s.cleanup();
});

test("a server that announces a reserved port, or one another session holds, is refused and ended", async () => {
  let reserved: number[] = [];
  const s = project({ reservedPorts: () => reserved });
  s.host.createWorkspace("P2", FILES);
  const one = await s.host.openSession(owner());
  const two = await s.host.openSession(owner("P2"));
  reserved = [45_001];
  await assert.rejects(one.startServer(announce("http://127.0.0.1:45001\n")), { code: "ORIGIN_REFUSED" });
  const held = await one.startServer({ script: "server.js" });
  await assert.rejects(two.startServer(announce(`${held.origin}\n`)), { code: "ORIGIN_REFUSED" });
  assert.match(await get(held.origin), /hello/, "the holder is not disturbed");
  await held.stop();
  // NEXUS-08: NEXUS owns the port, so it stays the first run's until that run ends, not just until its server does.
  await assert.rejects(two.startServer(announce(`${held.origin}\n`)), { code: "ORIGIN_REFUSED" });
  await one.close();
  assert.equal((await two.startServer(announce(`${held.origin}\n`))).origin, held.origin, "a run that has ended holds nothing");
  assert.equal(s.host.records({ kind: "refusal" }).filter((r) => r.outcome === "ORIGIN_REFUSED").length, 3);
  await until(() => s.host.records({ kind: "process" }).filter((r) => r.outcome === "running").length === 1);
  await s.cleanup();
});

test("a server that announces a port some other program is listening on is refused", async () => {
  const other = createListener((_req, res) => { res.end("another program"); });
  await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
  const s = project();
  const session = await s.host.openSession(owner());
  const port = (other.address() as { port: number }).port;
  await assert.rejects(session.startServer(announce(`http://127.0.0.1:${port}\n`)), { code: "ORIGIN_REFUSED", message: /not listening on it itself/ });
  assert.equal((await session.startServer({ script: "server.js" })).origin.startsWith("http://127.0.0.1:"), true, "its own port is accepted");
  await new Promise((done) => { other.close(done); other.closeAllConnections(); });
  await s.cleanup();
});

test("the origin is the first loopback address printed, even in pieces; other addresses are not origins", async () => {
  const s = project({ serverStartTimeoutMs: 1500 });
  const session = await s.host.openSession(owner());
  assert.equal((await session.startServer(announce("at http://127.0.0.1:45", "678/app\n"))).origin, "http://127.0.0.1:45678");
  assert.equal((await session.startServer(announce("http://127.0.0.1:45679 and http://127.0.0.1:45680\n"))).origin, "http://127.0.0.1:45679");
  await assert.rejects(
    session.startServer(announce("http://0.0.0.0:45690 http://localhost:45691 http://example.test:80 http://127.0.0.1:0 http://127.0.0.1:99999\n")),
    { code: "SERVER_FAILED" });
  await s.cleanup();
});

test("a server that ends or says nothing fails to start and leaves no process", async () => {
  // Two projects, because the cases want different clocks. A program that ends must be given the time to end: Node can take
  // most of a second to start on a loaded computer. One that says nothing is given up on quickly.
  const ends = project();
  const silent = project({ serverStartTimeoutMs: 600 });
  await assert.rejects((await ends.host.openSession(owner())).startServer({ script: "quit.js" }), { code: "SERVER_FAILED", message: /cannot start/ });
  await assert.rejects((await silent.host.openSession(owner())).startServer(announce("no address here\n")), { code: "SERVER_FAILED" });
  for (const s of [ends, silent]) {
    assert.ok(s.host.records({ kind: "process" }).every((r) => r.outcome !== "running"));
    await s.cleanup();
  }
});

test("starting a server needs terminal access and a script of the workspace", async () => {
  const s = project();
  const architect = await s.host.openSession(owner("P1", "architect"));
  await assert.rejects(architect.startServer({ script: "server.js" }), { code: "PERMISSION_DENIED" });
  const session = await s.host.openSession(owner());
  await assert.rejects(session.startServer({ script: "../P1/server.js" }), { code: "PATH_REFUSED" });
  await assert.rejects(session.startServer({ script: "--inspect" }), { code: "COMMAND_REFUSED" });
  s.host.restrict("P1", "implementer", { terminal: "none" });
  await assert.rejects(session.startServer({ script: "server.js" }), { code: "PERMISSION_DENIED" });
  await s.cleanup();
});

test("a server that dies serves nothing, and its port stays its run's until the run ends", async () => {
  const s = project();
  s.host.createWorkspace("P2", FILES);
  const one = await s.host.openSession(owner());
  const server = await one.startServer({ script: "server.js" });
  const pid = await serverPid(server.origin);
  process.kill(pid); // the process this test just started through the host
  await until(() => s.host.records({ kind: "process" })[0]!.outcome !== "running");
  await refusing(server.origin);
  const two = await s.host.openSession(owner("P2"));
  await assert.rejects(two.startServer(announce(`${server.origin}\n`)), { code: "ORIGIN_REFUSED" });
  await one.close();
  assert.equal((await two.startServer(announce(`${server.origin}\n`))).origin, server.origin);
  await s.cleanup();
});
