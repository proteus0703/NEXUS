// Requirement B1, B4 and B6 against the real operational server: disposable data, synthetic passwords, loopback only. The
// "remote" listener is bound to 127.0.0.1 too, so nothing is ever reachable from a network.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { request as plain } from "node:http";
import { request as tls } from "node:https";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { remoteAccess, type RemoteOptions } from "../../src/auth/remote.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { certificate, openssl } from "../auth/remote.test.ts";

const KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };
const PASSWORD = "synthetic-owner-passphrase-1";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

interface Reply { status: number; headers: Record<string, unknown>; body: { ok: boolean; result: Record<string, string> & Record<string, unknown>; error: { code: string } } }

async function world(options?: RemoteOptions) {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: KDF });
  const env = createOperationalEnv({ dir, auth, syntheticForTests: true, delayMs: 0 });
  const remote = options ? remoteAccess(options) : undefined;
  const server = await createUiServer({ engine: env.engine, db: env.db, port: 0, scheduler: env.scheduler, auth, requireAccessKey: true, remote });
  cleanups.push(async () => { env.scheduler.close(); await server.close(); env.close(); auth.close(); rmSync(dir, { recursive: true, force: true }); });

  const send = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown, direct = false): Promise<Reply> => new Promise((resolve, reject) => {
    const all = { connection: "close", ...(method === "POST" ? { "content-type": "application/json" } : {}), ...headers };
    const o = direct
      ? { host: "127.0.0.1", port: server.remote!.port, method, path, headers: all, servername: "localhost", ca: options!.cert as Buffer }
      : { host: "127.0.0.1", port: server.port, method, path, headers: all };
    const req = (direct ? tls : plain)(o, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = {} as Reply["body"];
        try { json = JSON.parse(text) as Reply["body"]; } catch { /* a page or a script */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
  const key = { "x-nexus-ui-token": server.token };
  const owner = (await send("POST", "/api/auth/register", key, { password: PASSWORD })).body.result.token!;
  const host = { "x-nexus-session": owner };
  return { server, send, key, host, env };
}

/** As a proxy on this computer forwards a remote browser's request. */
const via = (more: Record<string, string> = {}) => ({ host: "nexus.example", "x-forwarded-proto": "https", "x-forwarded-for": "100.101.102.103", ...more });

test("by default only this computer is answered: there is no other listener and no remote way in", async () => {
  const w = await world();
  assert.equal(w.server.remote, null);
  assert.equal(w.server.host, "127.0.0.1");
  assert.equal((await w.send("GET", "/api/overview", via(w.host))).status, 403);
  assert.equal((await w.send("GET", "/", via())).status, 403);
  assert.equal((await w.send("POST", "/api/auth/pair-code", w.host, { password: PASSWORD })).body.error.code, "REMOTE_OFF");
});

test("after a restart of NEXUS the host's signed-in browser carries on: its old launch key does not stop it", async () => {
  const w = await world();
  const stale = { "x-nexus-ui-token": "0".repeat(64), ...w.host };
  assert.equal((await w.send("GET", "/api/overview", stale)).status, 200);
  assert.equal((await w.send("GET", "/api/overview", { "x-nexus-ui-token": "0".repeat(64) })).status, 403);
  assert.equal((await w.send("POST", "/api/auth/login", stale, { password: PASSWORD })).status, 403, "a password is tried only with the key");
  assert.equal((await w.send("POST", "/api/halt", stale, { reason: "from a browser that stayed open" })).status, 200);
});

test("a remote browser can do nothing until it is paired, then only with its device and session together", async () => {
  const w = await world({ url: "https://nexus.example" });
  assert.equal((await w.send("GET", "/", via())).status, 200, "the page itself can be loaded");
  const status = await w.send("GET", "/api/auth/status", via());
  assert.deepEqual([status.body.result.remote, status.body.result.paired, status.body.result.signedIn], [true, false, false]);
  for (const [method, path] of [["GET", "/api/overview"], ["GET", "/api/config"], ["GET", "/api/export"], ["POST", "/api/halt"], ["POST", "/api/auth/login"], ["POST", "/api/auth/register"], ["POST", "/api/emergency-halt"]] as const) {
    const refused = await w.send(method, path, via(), method === "POST" ? { password: PASSWORD } : undefined);
    assert.ok([401, 403].includes(refused.status), `${method} ${path} ${refused.status}`);
  }
  // The launcher's key and a host session are of no use from elsewhere.
  assert.equal((await w.send("GET", "/api/overview", via({ ...w.key, ...w.host }))).status, 401);
  assert.equal((await w.send("POST", "/api/auth/pair-code", via(w.host), { password: PASSWORD })).status, 401);

  const code = (await w.send("POST", "/api/auth/pair-code", w.host, { password: PASSWORD })).body.result.code;
  const paired = await w.send("POST", "/api/auth/pair", via(), { code, password: PASSWORD, name: "phone" });
  assert.equal(paired.status, 200, JSON.stringify(paired.body));
  const device = { "x-nexus-device": paired.body.result.deviceToken! };
  const session = { ...device, "x-nexus-session": paired.body.result.token! };
  assert.equal((await w.send("GET", "/api/overview", via(session))).status, 200);
  assert.equal((await w.send("POST", "/api/emergency-halt", via(device), {})).status, 200, "a paired device can always stop the work");
  assert.equal((await w.send("POST", "/api/clear-halt", via(device), {})).status, 401, "stopping is all it can do signed out");
  assert.equal((await w.send("GET", "/api/overview", via(device))).status, 401, "paired is not signed in");
  assert.equal((await w.send("GET", "/api/overview", via({ "x-nexus-session": paired.body.result.token! }))).status, 401);
  assert.equal((await w.send("GET", "/api/overview", session)).status, 403, "a remote session is no session on the host");
  assert.equal((await w.send("GET", "/api/overview", { ...w.key, ...session })).status, 401, "even beside the launch key");
  assert.equal((await w.send("POST", "/api/halt", via({ ...session, origin: "https://evil.example" }), { reason: "x" })).status, 403);
  assert.equal((await w.send("POST", "/api/halt", via({ ...session, origin: "https://nexus.example" }), { reason: "from the phone" })).status, 200);
  assert.ok(w.env.engine.haltInfo());
  const [listed] = (await w.send("GET", "/api/auth/security", w.host)).body.result.devices as unknown as Array<{ id: string }>;
  assert.equal((await w.send("POST", "/api/auth/revoke-device", w.host, { id: listed!.id })).status, 200);
  assert.equal((await w.send("GET", "/api/overview", via(session))).status, 401);
});

test("a remote browser cannot have a folder or a page opened on the computer NEXUS runs on", async () => {
  const w = await world({ url: "https://nexus.example" });
  const code = (await w.send("POST", "/api/auth/pair-code", w.host, { password: PASSWORD })).body.result.code;
  const paired = await w.send("POST", "/api/auth/pair", via(), { code, password: PASSWORD, name: "phone" });
  const session = { "x-nexus-device": paired.body.result.deviceToken!, "x-nexus-session": paired.body.result.token! };
  const refused = await w.send("POST", "/api/delivery-open", via(session), { projectId: "P-none", assignmentId: "A-1", what: "folder" });
  assert.deepEqual([refused.status, refused.body.error.code], [403, "HOST_ONLY"]);
  // From the computer itself the same request is looked at: this project does not exist.
  assert.equal((await w.send("POST", "/api/delivery-open", w.host, { projectId: "P-none", assignmentId: "A-1", what: "folder" })).status, 404);
});

test("NEXUS's own HTTPS listener takes remote requests only, and tells the browser to stay on HTTPS", { skip: openssl() === null && "openssl not found" }, async () => {
  const { cert, key } = certificate();
  const w = await world({ url: "https://localhost:8443", listen: "127.0.0.1:0", cert, key });
  assert.ok(w.server.remote!.port > 0);
  const host = { host: "localhost:8443" };
  const status = await w.send("GET", "/api/auth/status", host, undefined, true);
  assert.equal(status.body.result.remote, true);
  assert.match(String(status.headers["strict-transport-security"]), /max-age=/);
  assert.equal((await w.send("GET", "/api/overview", { ...host, ...w.key, ...w.host }, undefined, true)).status, 401);
  assert.equal((await w.send("GET", "/api/overview", { host: `127.0.0.1:${w.server.remote!.port}`, ...w.key, ...w.host }, undefined, true)).status, 403);
});

test("decisions from two browsers on one question: the first stands and the second is refused as out of date", async () => {
  const w = await world();
  const created = await w.send("POST", "/api/project-create", w.host, { name: "P", requirements: "It greets the user." });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const projectId = String(created.body.result.projectId);
  const made = await w.send("POST", "/api/assignments", w.host, { projectId, title: "Greeting", requirements: "greet(name) returns a greeting." });
  const where = { projectId, assignmentId: String(made.body.result.assignmentId) };
  assert.equal((await w.send("POST", "/api/start", w.host, where)).status, 200);
  await w.send("POST", "/api/run", w.host, where);
  await w.env.scheduler.idle();
  const request = w.env.engine.approvals.openRequest(where.projectId, where.assignmentId)!;
  const other = (await w.send("POST", "/api/auth/login", w.key, { password: PASSWORD })).body.result.token!;
  const answer = { ...where, requestId: request.id, requirementsDigest: request.requirementsSnapshotDigest, candidateId: request.candidateId, requestedDecision: request.requestedDecision, verdict: "approve" };
  const first = await w.send("POST", "/api/decision", w.host, answer);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await w.send("POST", "/api/decision", { "x-nexus-session": other }, { ...answer, verdict: "reject" });
  assert.notEqual(second.status, 200);
  await w.env.scheduler.idle();
  assert.notEqual(w.env.engine.get(where.projectId, where.assignmentId)!.state, "REJECTED");
});

test("the page says so while NEXUS cannot be reached, asks again, and remembers where the owner was", () => {
  const app = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "app.js"), "utf8");
  const page = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "index.html"), "utf8");
  assert.match(page, /id="offline"[^>]*role="status"[^>]*hidden/);
  assert.match(app, /connection\(false\)/);
  assert.match(app, /addEventListener\("online", wake\)/);
  assert.match(app, /viewStore\(window\)\.set\(h\)/);
});

test("on a phone nothing zooms or is clipped: fields are 16px, approval controls large and long words break", () => {
  const read = (f: string) => readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", f), "utf8");
  const phone = read("style.css").split("@media (max-width: 600px)").slice(1).join("");
  for (const rule of [/input, select, textarea \{ font-size: 16px/, /\.actions button \{ min-height: 44px/, /overflow-wrap: anywhere/, /#decision \{ max-height: none; overflow: visible/]) assert.match(phone, rule);
  assert.match(read("auth.css"), /@media \(max-width: 600px\)[\s\S]*\.auth button \{ min-height: 44px/);
  assert.match(read("index.html"), /name="viewport"/);
});
