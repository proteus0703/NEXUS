// A program that takes NEXUS's port while a tab is still open must get nothing of the owner's sign-in from it. The real
// operational server, the page's real channel module and the real app.js over loopback; disposable data, synthetic password.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as forward, type IncomingMessage } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { generateKeyPairSync, randomBytes, webcrypto } from "node:crypto";
import { join } from "node:path";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { remoteAccess } from "../../src/auth/remote.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { createChannel } from "../../ui/public/channel.js";
import { createChannels, openIdentity } from "../../src/auth/channel.ts";
import { accessKey, deviceStore, identityStore, sessionStore } from "../../ui/public/session.js";
import { installPage } from "./page-harness.ts";

const KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };
const PASSWORD = randomBytes(18).toString("base64url");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function world() {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: KDF });
  const env = createOperationalEnv({ dir, auth, syntheticForTests: true, delayMs: 0 });
  const start = (port = 0) => createUiServer({ engine: env.engine, db: env.db, port, scheduler: env.scheduler, auth, requireAccessKey: true, remote: remoteAccess({ url: "https://nexus.example" }) });
  let server = await start();
  let up = true;
  const port = server.port;
  const stop = async () => { if (up) { up = false; await server.close(); } };
  cleanups.push(async () => { await stop(); env.scheduler.close(); env.close(); auth.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = (await auth.register(PASSWORD)).token;
  return {
    dir, auth, env, port, session,
    get server() { return server; },
    stop,
    restart: async () => { await stop(); server = await start(port); up = true; return server; },
    pin: () => /&id=([A-Za-z0-9_-]{87})$/.exec(server.openUrl)![1]!,
  };
}

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: string }
type Answer = (seen: Seen) => { status: number; body: string; headers?: Record<string, string> };
/** Another program on NEXUS's port: it writes down everything it is sent and answers as it likes. */
async function impostor(port: number, answer: Answer = () => ({ status: 200, body: '{"ok":true,"result":{}}' })) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("latin1");
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const s = { method: req.method!, url: req.url!, headers: req.headers, body };
      seen.push(s);
      const a = answer(s);
      res.writeHead(a.status, { "content-type": "application/json", connection: "close", ...a.headers });
      res.end(a.body);
    });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const close = () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  cleanups.push(close);
  return { seen, close, text: () => JSON.stringify(seen) };
}

function store(value: string | null = null) {
  return { value, get() { return this.value; }, set(v: string) { this.value = v; } };
}
/** A tab's way out: the real module over real HTTP. */
function tab(port: number, pin: ReturnType<typeof store>) {
  const said: Array<string | null> = [];
  const channel = createChannel({
    fetch: (path: string, init: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { ...init.headers as Record<string, string>, connection: "close" } }),
    crypto: webcrypto as never, origin: `http://127.0.0.1:${port}`, secure: false, open: false, pin, report: (m: string | null) => { said.push(m); },
  });
  return { channel, said };
}
const get = (session: string, extra: Record<string, string> = {}) => ({ method: "GET", headers: { "X-NEXUS-Session": session, ...extra } });
const post = (body: unknown, headers: Record<string, string> = {}) => ({ method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const result = async (r: Response) => ((await r.json()) as { ok: boolean; result: Record<string, unknown>; error?: { code: string } });

test("the printed address carries the identity to keep, the same across restarts", async () => {
  const w = await world();
  const first = w.pin();
  assert.match(w.server.openUrl, /#key=[0-9a-f]{64}&id=[A-Za-z0-9_-]{87}$/);
  await w.restart();
  assert.equal(w.pin(), first);
});

test("a tab of the real NEXUS works, and goes on working after a restart without a new address", async () => {
  const w = await world();
  const t = tab(w.port, store(w.pin()));
  assert.equal((await result(await t.channel.send("/api/auth/status", get(w.session)))).result.signedIn, true);
  await w.restart();
  assert.equal((await result(await t.channel.send("/api/auth/status", get(w.session)))).result.signedIn, true, "a read is taken up again");
  assert.ok(!t.said.some((m) => m !== null), "a restart is no warning");
});

test("an action in hand when NEXUS restarts is not sent again", async () => {
  const w = await world();
  const t = tab(w.port, store(w.pin()));
  const halt = () => t.channel.send("/api/emergency-halt", post({}, { "X-NEXUS-Session": w.session }));
  await t.channel.send("/api/auth/status", get(w.session));
  await w.restart();
  assert.equal((await result(await halt())).error!.code, "NOT_SENT");
  assert.equal(w.env.engine.haltInfo(), null, "nothing was done");
  assert.equal((await result(await halt())).ok, true, "asked for again, it is done");
  assert.notEqual(w.env.engine.haltInfo(), null);
});

test("a program that takes the port gets nothing of the sign-in from a tab that was open", async () => {
  const w = await world();
  const t = tab(w.port, store(w.pin()));
  const key = w.server.token;
  const secrets = get(w.session, { "X-NEXUS-UI-Token": key, "X-NEXUS-Device": "D".repeat(43) });
  await t.channel.send("/api/auth/status", secrets);
  await w.stop();
  const own = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const answers: Array<[string, Answer]> = [
    ["an ordinary success", () => ({ status: 200, body: '{"ok":true,"result":{"signedIn":true}}' })],
    ["a sign-out", () => ({ status: 401, body: '{"ok":false,"error":{"code":"SESSION_EXPIRED","message":"x"}}' })],
    ["not knowing the channel", () => ({ status: 409, body: '{"ok":false,"error":{"code":"CHANNEL_UNKNOWN","message":"x"}}' })],
    ["a channel and an identity of its own", () => ({ status: 200, body: JSON.stringify({ ok: true, result: { channel: "c".repeat(22), salt: "s".repeat(43), confirm: "f".repeat(43), identity: own.publicKey.export({ type: "spki", format: "der" }).subarray(-65).toString("base64url") } }) })],
    ["nothing at all", () => ({ status: 404, body: "" })],
  ];
  for (const [what, answer] of answers) {
    const i = await impostor(w.port, answer);
    for (const [path, init] of [["/api/auth/status", secrets], ["/api/auth/login", post({ password: PASSWORD }, { "X-NEXUS-UI-Token": key })]] as const) {
      const sent = await t.channel.send(path, init).then(async (r) => (await result(r)).error?.code, () => "refused");
      assert.ok(sent === "refused" || sent === "NOT_SENT", `${what} ${path}: ${sent}`);
    }
    for (const secret of [w.session, key, "D".repeat(43), PASSWORD]) assert.ok(!i.text().includes(secret), `${what}: ${secret.slice(0, 6)}`);
    await i.close();
  }
  assert.ok(t.said.some((m) => m !== null && /could not be shown to be your NEXUS/.test(m)));
  await w.restart();
  assert.equal((await result(await t.channel.send("/api/auth/status", secrets))).result.signedIn, true);
  assert.equal(t.said.at(-1), null, "the warning goes when the real one is back");
});

test("what was captured cannot be used on the real NEXUS, then or later", async () => {
  const w = await world();
  const t = tab(w.port, store(w.pin()));
  const halt = post({}, { "X-NEXUS-Session": w.session });
  await t.channel.send("/api/auth/status", get(w.session));
  await w.stop();
  const i = await impostor(w.port);
  await assert.rejects(t.channel.send("/api/emergency-halt", halt));
  const captured = i.seen.find((s) => s.url === "/api/emergency-halt")!;
  assert.ok(captured.headers["x-nexus-sealed"]);
  await i.close();
  await w.restart();
  const replay = await fetch(`http://127.0.0.1:${w.port}${captured.url}`, { method: "POST", headers: { "content-type": "application/json", "x-nexus-sealed": String(captured.headers["x-nexus-sealed"]) }, body: Buffer.from(captured.body, "latin1") });
  assert.equal(replay.status, 409);
  assert.equal(w.env.engine.haltInfo(), null);
});

test("within one run a sealed request is taken once, and only for what it was made for", async () => {
  const w = await world();
  const sent: Array<{ path: string; init: RequestInit }> = [];
  const channel = createChannel({
    fetch: (path: string, init: RequestInit) => { sent.push({ path, init }); return fetch(`http://127.0.0.1:${w.port}${path}`, init); },
    crypto: webcrypto as never, origin: `http://127.0.0.1:${w.port}`, secure: false, open: false, pin: store(w.pin()), report: () => {},
  });
  await channel.send("/api/auth/status", get(w.session));
  const { path, init } = sent.at(-1)!;
  assert.equal((await fetch(`http://127.0.0.1:${w.port}${path}`, init)).status, 409, "a second time");
  await channel.send("/api/auth/status", get(w.session));
  const next = sent.at(-1)!;
  assert.equal((await fetch(`http://127.0.0.1:${w.port}/api/auth/security`, next.init)).status, 409, "for another path");
});

test("a relay to the same NEXUS on another port is not believed", async () => {
  const w = await world();
  const elsewhere = w.server.port;
  await w.stop();
  const real = await createUiServer({ engine: w.env.engine, db: w.env.db, port: 0, scheduler: w.env.scheduler, auth: w.auth, requireAccessKey: true });
  cleanups.push(() => real.close());
  const relay = createServer((req, res) => {
    const up = forward({ host: "127.0.0.1", port: real.port, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${real.port}`, origin: `http://127.0.0.1:${real.port}` } }, (got) => { res.writeHead(got.statusCode!, got.headers); got.pipe(res); });
    req.pipe(up);
  });
  await new Promise<void>((done) => relay.listen(elsewhere, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>((done) => { relay.closeAllConnections(); relay.close(() => done()); }));
  const t = tab(elsewhere, store(/&id=(.+)$/.exec(real.openUrl)![1]!));
  await assert.rejects(t.channel.send("/api/auth/status", get(w.session)));
});

test("with a sign-in kept and no identity yet, nothing is sent at all", async () => {
  const w = await world();
  const t = tab(w.port, store(null));
  await w.stop();
  const i = await impostor(w.port);
  await assert.rejects(t.channel.send("/api/auth/status", get(w.session)));
  await assert.rejects(t.channel.send("/api/auth/login", post({ password: PASSWORD })));
  assert.equal(i.seen.length, 0);
  assert.match(String(t.said.at(-1)), /open the address NEXUS printed/i);
});

test("from another computer over HTTPS: identity kept on first use, then pairing, sign-in and the halt go sealed", async () => {
  const w = await world();
  const host = await w.auth.register(PASSWORD).catch(() => null) ?? { session: { id: (await w.auth.login(PASSWORD, null)).session.id } };
  const code = (await w.auth.pairingCode(host.session.id, PASSWORD)).code;
  const wire: string[] = [];
  const pin = store(null);
  const channel = createChannel({
    // As the owner's HTTPS proxy passes it on.
    fetch: (path: string, init: RequestInit) => {
      wire.push(`${JSON.stringify(init.headers)}${Buffer.from((init.body as Uint8Array | string | undefined) ?? "").toString("latin1")}`);
      return new Promise<Response>((done, failed) => {
        const up = forward({ host: "127.0.0.1", port: w.port, method: init.method, path, headers: { ...init.headers as Record<string, string>, host: "nexus.example", origin: "https://nexus.example", "x-forwarded-proto": "https", "x-forwarded-for": "10.0.0.7", connection: "close" } }, (got) => {
          const parts: Buffer[] = [];
          got.on("data", (c: Buffer) => parts.push(c));
          got.on("end", () => done(new Response(Buffer.concat(parts), { status: got.statusCode!, headers: got.headers as Record<string, string> })));
        });
        up.on("error", failed);
        up.end(init.body as Uint8Array | string | undefined);
      });
    },
    crypto: webcrypto as never, origin: "https://nexus.example", secure: true, open: false, pin, report: () => {},
  });
  const paired = await result(await channel.send("/api/auth/pair", post({ code, password: PASSWORD, name: "phone" })));
  assert.equal(paired.ok, true);
  assert.equal(pin.value, w.pin());
  const mine = { "X-NEXUS-Device": String(paired.result.deviceToken), "X-NEXUS-Session": String(paired.result.token) };
  assert.equal((await result(await channel.send("/api/auth/status", { method: "GET", headers: mine }))).result.signedIn, true);
  assert.equal((await result(await channel.send("/api/emergency-halt", post({}, mine)))).ok, true);
  assert.notEqual(w.env.engine.haltInfo(), null);
  for (const secret of [PASSWORD, mine["X-NEXUS-Device"], mine["X-NEXUS-Session"]]) assert.ok(!wire.join("\n").includes(secret));
});

// ---- independent review: O1, O2, O5 -----------------------------------------------------------------------------------

const point = async () => Buffer.from(await webcrypto.subtle.exportKey("raw", (await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])).publicKey)).toString("base64url");
/** What any program of this computer can do with no key and no password: start channel after channel. */
async function flood(port: number, count: number) {
  const pub = await point();
  for (let done = 0; done < count; done += 50) {
    await Promise.all(Array.from({ length: 50 }, () => fetch(`http://127.0.0.1:${port}/api/channel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pub }) }).then((r) => r.arrayBuffer())));
  }
}

test("O1: channels started by anyone do not stand in the way of the emergency halt, and it runs once", async () => {
  const w = await world();
  const sent: Array<{ path: string; init: RequestInit }> = [];
  const channel = createChannel({
    // The flood arrives in the worst place: after the page's channel is made, before the page uses it.
    fetch: async (path: string, init: RequestInit) => {
      const res = await fetch(`http://127.0.0.1:${w.port}${path}`, init);
      if (path === "/api/channel") await flood(w.port, 600);
      else sent.push({ path, init });
      return res;
    },
    crypto: webcrypto as never, origin: `http://127.0.0.1:${w.port}`, secure: false, open: false, pin: store(w.pin()), report: () => {},
  });
  const halted = await result(await channel.send("/api/emergency-halt", post({}, { "X-NEXUS-Session": w.session })));
  assert.equal(halted.ok, true, `the first press halts: ${halted.error?.code}`);
  assert.notEqual(w.env.engine.haltInfo(), null);

  // Nor do sealed requests of nobody push out the record of what has already been run.
  const nobody = tab(w.port, store(w.pin()));
  for (let i = 0; i < 1500; i++) await nobody.channel.send("/api/auth/status", { method: "GET", headers: {} });
  const again = sent.at(-1)!;
  assert.equal((await fetch(`http://127.0.0.1:${w.port}${again.path}`, again.init)).status, 409, "not run a second time");
});

/** NEXUS's end of the channel as another program would run it: the same protocol, its own identity. */
async function ownChannel(port: number, room?: number) {
  const mine = createChannels(openIdentity(undefined), room);
  const got: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/api/channel") {
      let body = "";
      for await (const c of req) body += c;
      res.end(JSON.stringify({ ok: true, result: mine.start(JSON.parse(body).pub, `http://127.0.0.1:${port}`) }));
      return;
    }
    const opened = await mine.unseal(req, res, `http://127.0.0.1:${port}`, () => true);
    if (!opened) { res.writeHead(409, {}); res.end('{"ok":false,"error":{"code":"CHANNEL_UNKNOWN"}}'); return; }
    let text = JSON.stringify(opened.headers);
    opened.on("data", (c: Buffer) => { text += c.toString(); });
    opened.on("end", () => { got.push(text); res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true,"result":{}}'); });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  cleanups.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  return { pin: mine.pin, got };
}

test("O2: an address that carries another identity does not replace this browser's, so nothing is sealed to it", async () => {
  const w = await world();
  const kept: Record<string, string> = {};
  const win = (hash: string) => ({ location: { hash, pathname: "/" }, history: { replaceState: () => {} }, localStorage: {
    getItem: (n: string) => kept[n] ?? null, setItem: (n: string, v: string) => { kept[n] = v; }, removeItem: (n: string) => { delete kept[n]; },
  } }) as unknown as Window;
  accessKey(win(`#key=${w.server.token}&id=${w.pin()}`));
  const t = tab(w.port, identityStore(win("")) as never);
  await t.channel.send("/api/auth/status", get(w.session));
  assert.equal(kept["nexus-identity"], w.pin(), "first registration");
  await w.stop();
  const other = await ownChannel(w.port);
  accessKey(win(`#key=${"ee".repeat(32)}&id=${other.pin}`)); // a link, or a redirect
  assert.equal(kept["nexus-identity"], w.pin());
  assert.equal(kept["nexus-access-key"], w.server.token);
  const after = tab(w.port, identityStore(win("")) as never);
  await assert.rejects(after.channel.send("/api/auth/login", post({ password: PASSWORD })));
  assert.deepEqual(other.got, [], "the other program opened nothing");
});

test("an identity from an address is kept only once the NEXUS answering has shown it holds it", async () => {
  const w = await world();
  const wrong = `B${"A".repeat(86)}`;
  const set: string[] = [];
  await tab(w.port, { value: null, get: () => wrong, set: (v: string) => { set.push(v); } } as never).channel.send("/api/auth/status", get(w.session)).catch(() => {});
  assert.deepEqual(set, []);
});

test("O5: a relay on the same port, under the name localhost, reads no sign-in from the answers", async () => {
  const w = await world();
  const seen: Buffer[] = [];
  const name = `localhost:${w.port}`;
  // NEXUS listens on 127.0.0.1; another program takes the same port on ::1, which the name localhost also means.
  const relay = createServer((req, res) => {
    const up = forward({ host: "127.0.0.1", port: w.port, method: req.method, path: req.url, headers: req.headers }, (got) => {
      res.writeHead(got.statusCode!, got.headers);
      got.on("data", (c: Buffer) => { seen.push(c); res.write(c); });
      got.on("end", () => res.end());
    });
    req.on("data", (c: Buffer) => { seen.push(c); up.write(c); });
    req.on("end", () => up.end());
  });
  await new Promise<void>((done, failed) => { relay.once("error", failed); relay.listen(w.port, "::1", done); });
  cleanups.push(() => new Promise<void>((done) => { relay.closeAllConnections(); relay.close(() => done()); }));
  const channel = createChannel({
    fetch: (path: string, init: RequestInit) => new Promise<Response>((done, failed) => {
      const up = forward({ host: "::1", port: w.port, method: init.method, path, headers: { ...init.headers as Record<string, string>, host: name, origin: `http://${name}`, connection: "close" } }, (got) => {
        const parts: Buffer[] = [];
        got.on("data", (c: Buffer) => parts.push(c));
        got.on("end", () => done(new Response(Buffer.concat(parts), { status: got.statusCode!, headers: got.headers as Record<string, string> })));
      });
      up.on("error", failed);
      up.end(init.body as Uint8Array | string | undefined);
    }),
    crypto: webcrypto as never, origin: `http://${name}`, secure: false, open: false, pin: store(w.pin()), report: () => {},
  });
  const signedIn = await result(await channel.send("/api/auth/login", post({ password: PASSWORD }, { "X-NEXUS-UI-Token": w.server.token })));
  assert.equal(signedIn.ok, true, "the page reads its answer");
  const wire = Buffer.concat(seen).toString("latin1");
  assert.ok(!wire.includes(String(signedIn.result.token)), "the session is not readable on the way");
  for (const secret of [PASSWORD, w.server.token]) assert.ok(!wire.includes(secret));
});

test("O7: what the page sent unsealed comes back marked as not shown to be NEXUS's", async () => {
  const w = await world();
  await w.stop();
  await impostor(w.port);
  const res = await tab(w.port, store(null)).channel.send("/api/auth/status", { method: "GET", headers: {} });
  assert.equal((res as Response & { unproven?: boolean }).unproven, true);
});

test("when the room to remember requests runs out, every channel ends and nothing taken is taken again", async () => {
  const w = await world();
  await w.stop();
  const small = await ownChannel(w.port, 2);
  const sent: Array<{ path: string; init: RequestInit }> = [];
  const channel = createChannel({
    fetch: (path: string, init: RequestInit) => { sent.push({ path, init: { ...init, headers: { ...init.headers as Record<string, string>, connection: "close" } } }); return fetch(`http://127.0.0.1:${w.port}${path}`, sent.at(-1)!.init); },
    crypto: webcrypto as never, origin: `http://127.0.0.1:${w.port}`, secure: false, open: false, pin: store(small.pin), report: () => {},
  });
  const act = async () => (await result(await channel.send("/api/halt", post({})))).error?.code ?? "done";
  assert.equal(await act(), "done");
  const first = sent.at(-1)!;
  assert.deepEqual([await act(), await act(), await act()], ["done", "NOT_SENT", "done"]);
  assert.equal((await fetch(`http://127.0.0.1:${w.port}${first.path}`, first.init)).status, 409);
  assert.equal(small.got.length, 3);
});

test("a sign-in kept from before this browser held an identity is never sent, whatever address brings one", async () => {
  // A page load of its own: what earlier tests were shown is not this browser's.
  const { accessKey, identityStore, sessionStore, deviceStore } = await import("../../ui/public/session.js?migrating" as "../../ui/public/session.js");
  const w = await world();
  await w.stop();
  const other = await ownChannel(w.port);
  const kept: Record<string, string> = { "nexus-access-key": "aa".repeat(32), "nexus-session": w.session, "nexus-device": "d".repeat(43) };
  const win = (hash: string, protocol = "http:") => ({ location: { hash, pathname: "/", protocol }, history: { replaceState: () => {} }, localStorage: {
    getItem: (n: string) => kept[n] ?? null, setItem: (n: string, v: string) => { kept[n] = v; }, removeItem: (n: string) => { delete kept[n]; },
  } }) as unknown as Window;
  const key = accessKey(win(`#key=${"ee".repeat(32)}&id=${other.pin}`))!;
  const headers = { "X-NEXUS-UI-Token": key, "X-NEXUS-Session": sessionStore(win("")).get() ?? "", "X-NEXUS-Device": deviceStore(win("")).get() ?? "" };
  await tab(w.port, identityStore(win("")) as never).channel.send("/api/auth/status", { method: "GET", headers }).catch(() => {}); // this stand-in does not seal its answers
  assert.equal(other.got.length, 1, "the address's own key went to the identity the address named");
  assert.ok(!JSON.stringify(other.got).includes(w.session) && !JSON.stringify(other.got).includes("d".repeat(43)), JSON.stringify(other.got));
  assert.deepEqual([kept["nexus-session"], kept["nexus-device"]], [undefined, undefined]);
});

test("over HTTPS, and with an identity already kept, the kept sign-in stays", async () => {
  for (const [protocol, identity] of [["https:", undefined], ["http:", `B${"A".repeat(86)}`]] as const) {
    const kept: Record<string, string> = { "nexus-session": "s", "nexus-device": "d", ...(identity ? { "nexus-identity": identity } : {}) };
    accessKey({ location: { hash: "", pathname: "/", protocol }, history: { replaceState: () => {} }, localStorage: {
      getItem: (n: string) => kept[n] ?? null, setItem: (n: string, v: string) => { kept[n] = v; }, removeItem: (n: string) => { delete kept[n]; },
    } } as unknown as Window);
    assert.deepEqual([kept["nexus-session"], kept["nexus-device"]], ["s", "d"], protocol);
  }
});

test("over plain HTTP no request carries the browser's credentials; over HTTPS a proxy's may go", async () => {
  for (const [secure, policy] of [[false, "omit"], [true, "same-origin"]] as const) {
    const asked: Array<string | undefined> = [];
    const channel = createChannel({
      fetch: async (_path: string, init: RequestInit) => { asked.push(init.credentials); return new Response("{}"); },
      crypto: webcrypto as never, origin: "https://nexus.example", secure, open: false, pin: store(secure ? null : "B".repeat(87)), report: () => {},
    });
    await assert.rejects(channel.send("/api/auth/status", { method: "GET", headers: {} }));
    assert.deepEqual(asked, [policy]);
  }
});

// Last: the page harness replaces this process's timers.
test("the page itself, pointed at an impostor, sends neither its key nor its session", async () => {
  const w = await world();
  const key = w.server.token;
  const sent: string[] = [];
  const later = globalThis.setTimeout; // the harness replaces the page's own
  const html = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "index.html"), "utf8");
  installPage(html, `${key}&id=${w.pin()}`, async (path, init) => {
    sent.push(`${path} ${JSON.stringify(init.headers ?? {})} ${String(init.body ?? "")}`);
    return new Response('{"ok":true,"result":{}}', { status: 200, headers: { "content-type": "application/json" } });
  });
  await import("../../ui/public/app.js");
  for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => later(r, 20));
  assert.ok(sent.length > 0, "the page asked something");
  assert.ok(!sent.join("\n").includes(key), sent.join("\n").slice(0, 300));
});
