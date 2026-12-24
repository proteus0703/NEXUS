// B-F4: a gateway in front of NEXUS that fails for a while. The real operational server, the real sign-in module and the
// real reading of the workspace, over real HTTP through a fault-injecting proxy on loopback. Disposable data, synthetic password.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as forward } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { remoteAccess } from "../../src/auth/remote.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { byTag, FakeElement, textOf } from "../../testkit/fakedom.ts";
import { createAuthUi, nexusAnswer } from "../../ui/public/auth.js";
import { readWorkspace } from "../../ui/public/view.js";

const KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };
const PASSWORD = "synthetic-owner-passphrase-1";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

type Fault = null | { status: number; type: string; body: string } | "drop";
const FAULTS: Array<[string, Fault]> = [
  ["a 502 page", { status: 502, type: "text/html", body: "<h1>Bad gateway</h1>" }],
  ["a 503 with its own JSON", { status: 503, type: "application/json", body: '{"message":"no healthy upstream"}' }],
  ["a 504 that imitates a sign-out", { status: 504, type: "application/json", body: '{"ok":false,"error":{"code":"SIGN_IN_REQUIRED","message":"x"}}' }],
  ["a 200 page of something else", { status: 200, type: "text/html", body: "<h1>Sign in to this network</h1>" }],
  ["a 401 of the proxy's own", { status: 401, type: "text/plain", body: "unauthorised" }],
  ["a 200 of another service", { status: 200, type: "application/json", body: '{"ok":true}' }],
  ["a dropped connection", "drop"],
];

async function world() {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: KDF });
  const env = createOperationalEnv({ dir, auth, syntheticForTests: true, delayMs: 0 });
  const server = await createUiServer({ engine: env.engine, db: env.db, port: 0, scheduler: env.scheduler, auth, requireAccessKey: true, remote: remoteAccess({ url: "https://nexus.example" }) });
  const state = { fault: null as Fault, posts: [] as string[], forwardThenFail: false };
  const gateway = createServer((req, res) => {
    const fail = (f: Fault) => { if (f === "drop" || f === null) req.socket.destroy(); else { res.writeHead(f.status, { "content-type": f.type }); res.end(f.body); } };
    if (state.fault !== null && !state.forwardThenFail) return fail(state.fault);
    if (req.method === "POST") state.posts.push(req.url!);
    const up = forward({ host: "127.0.0.1", port: server.port, method: req.method, path: req.url, headers: { ...req.headers, host: "nexus.example", "x-forwarded-proto": "https", "x-forwarded-for": "10.0.0.7" } }, (got) => {
      if (state.fault !== null) { got.resume(); got.on("end", () => fail(state.fault)); return; }
      res.writeHead(got.statusCode!, got.headers);
      got.pipe(res);
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
  cleanups.push(async () => {
    await new Promise<void>((r) => { gateway.close(() => r()); gateway.closeAllConnections(); });
    env.scheduler.close(); await server.close(); env.close(); auth.close(); rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;

  // A paired, signed-in remote device, as a browser would keep it.
  const host = await auth.register(PASSWORD);
  const paired = await auth.pair((await auth.pairingCode(host.session.id, PASSWORD)).code, PASSWORD, "phone");
  const kept = { session: paired.token as string | null, device: paired.deviceToken as string | null };

  const body = new FakeElement("body");
  const retries: Array<() => void> = [];
  const signedIn: number[] = [];
  const request = async (method: string, path: string, data: unknown, headers: Record<string, string>) => {
    const res = await fetch(base + path, { method, headers: { connection: "close", ...(method === "POST" ? { "content-type": "application/json" } : {}), ...headers }, ...(method === "POST" ? { body: JSON.stringify(data ?? {}) } : {}) });
    return { status: res.status, body: await res.json().catch(() => null) as unknown };
  };
  const ui = createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body } as unknown as Document,
    request,
    store: { get: () => kept.session, set: (v: string) => { kept.session = v; }, clear: () => { kept.session = null; } },
    device: { get: () => kept.device, set: (v: string) => { kept.device = v; }, clear: () => { kept.device = null; } },
    onSignedIn: () => { signedIn.push(1); },
    later: (run) => { retries.push(run); },
  });
  /** As app.js asks: anything that is not NEXUS's own answer counts as no answer at all. */
  const api = async (path: string, data?: unknown) => {
    const r = await request(data === undefined ? "GET" : "POST", path, data, ui.headers());
    if (!nexusAnswer(r.status, r.body)) throw new Error("no answer from NEXUS");
    return { status: r.status, json: r.body };
  };
  const dialog = () => byTag(body, "dialog")[0]!;
  const settled = async (n: number) => { for (let i = 0; i < 200 && retries.length + signedIn.length < n; i++) await new Promise((r) => setTimeout(r, 10)); };
  return { state, ui, api, kept, env, retries, signedIn, dialog, settled };
}

for (const [name, fault] of FAULTS) {
  test(`${name} while signing back in: the page keeps what it has, tries again and restores the session`, async () => {
    const w = await world();
    const before = { ...w.kept };
    w.state.fault = fault;
    await w.ui.start();
    assert.deepEqual([w.signedIn.length, w.retries.length], [0, 1]);
    assert.match(textOf(w.dialog()), /keep trying/);
    w.retries.shift()!();
    await w.settled(1);
    assert.equal(w.retries.length, 1, "still away: it asks again");
    w.state.fault = null;
    w.retries.shift()!();
    await w.settled(1);
    assert.equal(w.signedIn.length, 1);
    assert.equal(w.dialog().open, false);
    assert.deepEqual(w.kept, before, "nothing of the sign-in was thrown away");
  });

  test(`${name} while polling: not connected, not signed out, and everything is back once NEXUS is`, async () => {
    const w = await world();
    const before = { ...w.kept };
    assert.equal((await readWorkspace(w.api)).reached, true);
    w.state.fault = fault;
    const away = await readWorkspace(w.api);
    assert.deepEqual([away.reached, away.overview, away.config], [false, undefined, undefined]);
    w.state.fault = null;
    const back = await readWorkspace(w.api);
    assert.equal(back.reached, true);
    assert.ok(Array.isArray(back.overview!.projects) && back.config);
    assert.deepEqual(w.kept, before);
  });
}

test("a sign-out, an expiry and a removed device are NEXUS's own answers, and are still taken as such", async () => {
  const w = await world();
  w.kept.session = "0".repeat(64);
  const read = await readWorkspace(w.api);
  assert.deepEqual([read.reached, read.overview, read.o!.status], [true, undefined, 401]);
  assert.equal((read.o!.json as { error: { code: string } }).error.code, "SIGN_IN_REQUIRED");
  w.kept.device = "0".repeat(64);
  assert.equal(((await w.api("/api/overview")).json as { error: { code: string } }).error.code, "DEVICE_REQUIRED");
});

test("an action whose answer the gateway lost is sent once and never again by the page", async () => {
  const w = await world();
  w.state.fault = FAULTS[0]![1];
  w.state.forwardThenFail = true;
  await assert.rejects(w.api("/api/halt", { reason: "from the phone" }), /no answer/);
  w.state.fault = null;
  await readWorkspace(w.api);
  await w.ui.start();
  await readWorkspace(w.api);
  assert.deepEqual(w.state.posts, ["/api/halt"]);
  assert.ok(w.env.engine.haltInfo(), "it did reach NEXUS");
});

test("what counts as an answer from NEXUS", () => {
  for (const [status, body] of [[200, { ok: true, result: {} }], [401, { ok: false, error: { code: "SESSION_EXPIRED", message: "m" } }], [429, { ok: false, error: { code: "LOCKED_OUT", message: "m" } }], [500, { ok: false, error: { code: "INTERNAL", message: "m" } }]] as const) assert.equal(nexusAnswer(status, body), true, `${status}`);
  for (const [status, body] of [[502, { ok: false, error: { code: "X_Y", message: "m" } }], [503, { ok: true, result: {} }], [200, null], [200, "text"], [200, { ok: true }], [404, { error: "not found" }], [400, { ok: false, error: { code: "bad-request" } }]] as const) assert.equal(nexusAnswer(status, body), false, `${status} ${JSON.stringify(body)}`);
});

test("app.js reads through the same checks", async () => {
  const app = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "app.js"), "utf8");
  assert.match(app, /await readWorkspace\(api\)/);
  assert.match(app, /if \(!nexusAnswer\(res\.status, answer\)\) throw/);
  assert.match(app, /connection\(read\.reached\)/);
});
