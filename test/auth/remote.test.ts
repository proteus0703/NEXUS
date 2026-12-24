// Requirement B1 and B3: what a remote request must show, who may pair, and what survives or ends a sign-in. Passwords are synthetic.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tempDir } from "../../testkit/tmp.ts";
import { codeOf, hasCode } from "../../testkit/helpers.ts";
import { DEVICE_MS, openOwnerAuth, PAIR_MS, PAIR_TRIES, REMOTE_ABSOLUTE_MS, REMOTE_IDLE_MS, type OwnerAuth } from "../../src/auth/service.ts";
import { classify, isPrivateAddress, remoteAccess, type RemoteAccess } from "../../src/auth/remote.ts";

const KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };
const PASSWORD = "synthetic-owner-passphrase-1";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

async function fresh() {
  const t = tempDir("remote-");
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const open: OwnerAuth[] = [];
  const make = (): OwnerAuth => { const a = openOwnerAuth({ dir: t.dir, kdf: KDF, now: () => clock.now }); open.push(a); return a; };
  cleanups.push(() => { for (const a of open) a.close(); t.cleanup(); });
  const auth = make();
  const host = await auth.register(PASSWORD);
  const paired = async (name = "Phone") => auth.pair((await auth.pairingCode(host.session.id, PASSWORD)).code, PASSWORD, name);
  return { auth, host, clock, dir: t.dir, reopen: make, paired };
}

test("a device pairs with a code made on the host and the password, and its session is good only there", async () => {
  const w = await fresh();
  const p = await w.paired("My phone");
  const device = w.auth.deviceOf(p.deviceToken)!;
  assert.ok(device);
  assert.ok(w.auth.session(p.token, { touch: true, device }));
  assert.throws(() => w.auth.session(p.token, { touch: true }), hasCode("SIGN_IN_REQUIRED"), "a remote session is not a host session");
  assert.throws(() => w.auth.session(w.host.token, { touch: true, device }), hasCode("SIGN_IN_REQUIRED"), "a host session is of no use remotely");
  assert.deepEqual(w.auth.devices().map((d) => d.name), ["My phone"]);
  const text = JSON.stringify([w.auth.auditLog(), w.auth.devices()]);
  for (const secret of [PASSWORD, p.token, p.deviceToken]) assert.ok(!text.includes(secret));
});

test("without the code nobody can try a password or lock the owner out, and a guessed-at code is thrown away", async () => {
  const w = await fresh();
  await assert.rejects(w.auth.pair("AAAAA-BBBBB", "wrong-passphrase-entirely", "x"), hasCode("PAIRING_REFUSED"), "no code is waiting");
  const { code } = await w.auth.pairingCode(w.host.session.id, PASSWORD);
  for (let i = 0; i < PAIR_TRIES; i++) await assert.rejects(w.auth.pair("AAAAA-BBBBB", "wrong-passphrase-entirely", "x"), hasCode("PAIRING_REFUSED"));
  await assert.rejects(w.auth.pair(code, PASSWORD, "x"), hasCode("PAIRING_REFUSED"));
  assert.equal(w.auth.lockedForMs(), 0);
  assert.equal(w.auth.auditLog().filter((r) => r.event === "pair" && r.detail === null).length, 0, "no password was checked");
});

test("a code works once and for ten minutes", async () => {
  const w = await fresh();
  const first = await w.auth.pairingCode(w.host.session.id, PASSWORD);
  await assert.rejects(w.auth.pair(first.code, "wrong-passphrase-entirely", "x"), hasCode("LOGIN_FAILED"));
  await w.auth.pair(first.code.toLowerCase(), PASSWORD, "x");
  await assert.rejects(w.auth.pair(first.code, PASSWORD, "x"), hasCode("PAIRING_REFUSED"));
  const late = await w.auth.pairingCode(w.host.session.id, PASSWORD);
  w.clock.now += PAIR_MS;
  await assert.rejects(w.auth.pair(late.code, PASSWORD, "x"), hasCode("PAIRING_REFUSED"));
});

test("a remote sign-in survives a restart, ends after 7 days unused or 30 days, and the device is forgotten after 30", async () => {
  const w = await fresh();
  const p = await w.paired();
  const device = w.auth.deviceOf(p.deviceToken)!;
  const again = w.reopen();
  assert.ok(again.session(p.token, { touch: false, device }));
  w.clock.now += REMOTE_IDLE_MS;
  assert.throws(() => again.session(p.token, { touch: true, device }), hasCode("SESSION_EXPIRED"));
  assert.equal(again.deviceOf(p.deviceToken), device, "still paired: the password signs it in again");
  const next = await again.login(PASSWORD, device);
  const started = w.clock.now;
  for (w.clock.now += REMOTE_IDLE_MS / 2; w.clock.now < started + REMOTE_ABSOLUTE_MS && again.deviceOf(p.deviceToken); w.clock.now += REMOTE_IDLE_MS / 2) again.session(next.token, { touch: true, device });
  w.clock.now = started + DEVICE_MS;
  assert.equal(again.deviceOf(p.deviceToken), null);
});

test("removing a device, signing out everywhere and changing the password each end what they should", async () => {
  const w = await fresh();
  const a = await w.paired("a");
  const b = await w.paired("b");
  const ids = [w.auth.deviceOf(a.deviceToken)!, w.auth.deviceOf(b.deviceToken)!];
  w.auth.revokeDevice(w.host.session.id, ids[0]);
  assert.equal(w.auth.deviceOf(a.deviceToken), null);
  assert.throws(() => w.auth.session(a.token, { touch: true, device: ids[0] }), hasCode("SIGN_IN_REQUIRED"));
  assert.ok(w.auth.session(b.token, { touch: true, device: ids[1] }));
  assert.equal(codeOf((() => { try { w.auth.revokeDevice(w.host.session.id, ids[0]); } catch (e) { return e; } })()), "DEVICE_NOT_FOUND");
  // Changed from the remote device: that device stays paired, every other one and every old session ends.
  const c = await w.paired("c");
  const next = await w.auth.changePassword(b.session.id, PASSWORD, "synthetic-owner-passphrase-2");
  assert.ok(w.auth.session(next.token, { touch: true, device: ids[1] }));
  assert.equal(w.auth.deviceOf(c.deviceToken), null);
  assert.throws(() => w.auth.session(w.host.token, { touch: true }), hasCode("SIGN_IN_REQUIRED"));
  w.auth.revokeAll("signed out everywhere");
  assert.equal(w.auth.deviceOf(b.deviceToken), null);
});

test("a record written before devices were paired is kept and gains the column", async () => {
  const w = await fresh();
  w.auth.close();
  const db = new DatabaseSync(join(w.dir, "auth.db"));
  db.exec("ALTER TABLE session DROP COLUMN device; DROP TABLE device;");
  db.close();
  const again = w.reopen();
  assert.ok(again.session(w.host.token, { touch: true }));
  assert.deepEqual(again.devices(), []);
});

const request = (headers: Record<string, string>, more: { address?: string; direct?: boolean; port?: number } = {}) =>
  ({ headers, socket: { localPort: more.port ?? 4780, remoteAddress: more.address ?? "127.0.0.1" }, direct: more.direct });
const proxied: RemoteAccess = { origin: "https://nexus.example", host: "nexus.example", direct: null, public: false };

test("only this computer's own requests are local; without remote access nothing else is heard", () => {
  assert.deepEqual(classify(request({ host: "127.0.0.1:4780" }), null), { ok: true, remote: false, origin: "http://127.0.0.1:4780" });
  for (const headers of [{ host: "nexus.example" }, { host: "192.168.1.5:4780" }, { host: "127.0.0.1:4780", "x-forwarded-for": "10.0.0.2" }] as Array<Record<string, string>>) {
    assert.equal(classify(request(headers), null).ok, false, JSON.stringify(headers));
  }
});

test("through a proxy a request is remote, must be HTTPS and, unless allowed, from a private address", () => {
  const ok = (r: ReturnType<typeof classify>) => (r.ok ? (r.remote ? "remote" : "local") : r.code);
  assert.equal(ok(classify(request({ host: "nexus.example", "x-forwarded-proto": "https", "x-forwarded-for": "100.101.1.2" }), proxied)), "remote");
  assert.equal(ok(classify(request({ host: "127.0.0.1:4780", "x-forwarded-for": "10.1.2.3", "x-forwarded-proto": "https" }), proxied)), "remote", "a proxy that rewrites Host is still a proxy");
  assert.equal(ok(classify(request({ host: "nexus.example", "x-forwarded-proto": "http" }), proxied)), "INSECURE_TRANSPORT");
  const sent = (more: Record<string, string>) => request({ host: "nexus.example", "x-forwarded-proto": "https", ...more });
  assert.equal(ok(classify(sent({ "x-forwarded-for": "203.0.113.9" }), proxied)), "PUBLIC_REFUSED");
  assert.equal(ok(classify(sent({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }), proxied)), "PUBLIC_REFUSED", "any public hop");
  assert.equal(ok(classify(sent({ "x-forwarded-for": "10.0.0.2", "tailscale-funnel-request": "?1" }), proxied)), "PUBLIC_REFUSED");
  assert.equal(ok(classify(sent({ "x-forwarded-for": "203.0.113.9" }), { ...proxied, public: true })), "remote");
  assert.equal(ok(classify(request({ host: "evil.example", "x-forwarded-for": "10.0.0.2" }), proxied)), "HOST_REFUSED");
  assert.equal(ok(classify(request({ host: "nexus.example" }, { direct: true, address: "203.0.113.9" }), proxied)), "PUBLIC_REFUSED");
  assert.equal(ok(classify(request({ host: "127.0.0.1:4780" }, { direct: true, address: "192.168.1.9" }), proxied)), "HOST_REFUSED", "a direct request cannot claim to be local");
});

test("private addresses are the loopback, private, VPN and link-local ranges and no others", () => {
  for (const a of ["127.0.0.1", "10.2.3.4", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "169.254.1.1", "::1", "fd7a:115c:a1e0::1", "fe80::1%12", "::ffff:192.168.0.2"]) assert.equal(isPrivateAddress(a), true, a);
  for (const a of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "203.0.113.9", "2001:db8::1", "::ffff:8.8.8.8", "0.0.0.0", "::", ""]) assert.equal(isPrivateAddress(a), false, a);
});

test("remote access is refused unless it is HTTPS with a certificate for the name, on an address that cannot expose it", { skip: openssl() === null && "openssl not found" }, () => {
  const { cert, key } = certificate();
  const direct = { url: "https://localhost:8443", listen: "127.0.0.1", cert, key };
  assert.equal(remoteAccess({ url: "https://nexus.example" }).direct, null);
  assert.deepEqual(remoteAccess(direct).direct, { address: "127.0.0.1", port: 8443, cert, key });
  for (const [bad, why] of [
    [{ url: "http://nexus.example" }, /must be https/],
    [{ url: "https://nexus.example/path" }, /a host and a port only/],
    [{ url: "https://localhost", listen: "127.0.0.1" }, /together/],
    [{ ...direct, listen: "0.0.0.0" }, /public internet/],
    [{ ...direct, listen: "203.0.113.9" }, /public internet/],
    [{ ...direct, listen: "my-host" }, /IP address/],
    [{ ...direct, url: "https://other.example" }, /not for other\.example/],
    [{ ...direct, cert: "not a certificate" }, /PEM/],
  ] as const) assert.throws(() => remoteAccess(bad), why, JSON.stringify(Object.keys(bad)));
  assert.throws(() => remoteAccess(direct, Date.now() + 40 * 86_400_000), /valid from/);
  assert.equal(remoteAccess({ ...direct, listen: "0.0.0.0", public: true }).public, true);
});

export function openssl(): string | null {
  return ["C:/Program Files/Git/usr/bin/openssl.exe", "C:/Program Files/Git/mingw64/bin/openssl.exe", "/usr/bin/openssl"].find((p) => existsSync(p)) ?? null;
}
/** A throwaway certificate for localhost and 127.0.0.1, made for this test and deleted after it. */
export function certificate(): { cert: Buffer; key: Buffer } {
  const t = tempDir("cert-");
  cleanups.push(() => t.cleanup());
  const cert = join(t.dir, "cert.pem"), key = join(t.dir, "key.pem");
  execFileSync(openssl()!, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

// B-F1: the contract of a trusted proxy. Nothing missing, unreadable or the client's own counts as evidence.
const answerOf = (r: ReturnType<typeof classify>) => (r.ok ? (r.remote ? "remote" : "local") : r.code);
const through = (headers: Record<string, string>, remote: RemoteAccess = proxied, more: { address?: string } = {}) => answerOf(classify(request(headers, more), remote));
const good = { host: "nexus.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.168.1.7" };
const without = (name: string) => Object.fromEntries(Object.entries(good).filter(([k]) => k !== name));
const open: RemoteAccess = { ...proxied, public: true };

test("a proxy that says where the request came from and that it came over HTTPS is believed", () => {
  assert.equal(through(good), "remote");
  for (const from of ["100.101.1.2", "fd7a:115c:a1e0::1", "[fd00::5]:51000", "10.0.0.2:51000", "192.168.1.7, 10.0.0.1"]) assert.equal(through({ ...good, "x-forwarded-for": from }), "remote", from);
  assert.equal(through({ ...good, host: "127.0.0.1:4780" }), "remote");
});

test("missing forwarding evidence is neither HTTPS nor a private address", () => {
  assert.equal(through(without("x-forwarded-proto")), "INSECURE_TRANSPORT");
  assert.equal(through(without("x-forwarded-proto"), open), "INSECURE_TRANSPORT", "also when the public is allowed");
  assert.equal(through(without("x-forwarded-for")), "PUBLIC_REFUSED", "an unknown origin is not a private one");
  assert.equal(through({ host: "nexus.example" }), "INSECURE_TRANSPORT");
  assert.equal(through(without("x-forwarded-for"), open), "remote", "with the public allowed there is no origin to establish");
});

test("invalid forwarding evidence is refused", () => {
  for (const proto of ["", "http", "https, http", "https, https", "wss"]) assert.equal(through({ ...good, "x-forwarded-proto": proto }), "INSECURE_TRANSPORT", proto);
  for (const from of ["", "unknown", "10.0.0.2, unknown", "10.0.0.2,", "nexus.local", "999.1.1.1"]) assert.equal(through({ ...good, "x-forwarded-for": from }), "PUBLIC_REFUSED", from);
});

test("what a client can write itself establishes nothing", () => {
  // A proxy appends the address it saw: a private one the client put in front changes nothing, nor one behind.
  assert.equal(through({ ...good, "x-forwarded-for": "10.0.0.1, 203.0.113.9" }), "PUBLIC_REFUSED");
  assert.equal(through({ ...good, "x-forwarded-for": "203.0.113.9, 10.0.0.1" }), "PUBLIC_REFUSED");
  // Other headers never stand in for X-Forwarded-For; they can only add a reason to refuse.
  for (const other of [{ "x-real-ip": "10.0.0.2" }, { forwarded: "for=10.0.0.2;proto=https" }] as Array<Record<string, string>>) assert.equal(through({ ...without("x-forwarded-for"), ...other }), "PUBLIC_REFUSED");
  for (const other of [{ "x-real-ip": "203.0.113.9" }, { forwarded: "for=203.0.113.9" }] as Array<Record<string, string>>) assert.equal(through({ ...good, ...other }), "PUBLIC_REFUSED");
  assert.equal(through({ ...without("x-forwarded-proto"), forwarded: "for=10.0.0.2;proto=https" }), "INSECURE_TRANSPORT");
});

test("forwarding information is taken only from a proxy on this computer, and only where one was set up", () => {
  assert.equal(through(good, proxied, { address: "192.168.1.9" }), "UNTRUSTED_PROXY");
  const direct: RemoteAccess = { ...proxied, direct: { address: "192.168.1.5", port: 8443, cert: "", key: "" } };
  assert.equal(through(good, direct), "UNTRUSTED_PROXY", "with NEXUS serving HTTPS itself there is no proxy to trust");
  assert.equal(answerOf(classify(request({ host: "nexus.example", "x-forwarded-for": "10.0.0.2", "x-forwarded-proto": "http" }, { direct: true, address: "192.168.1.9" }), direct)), "remote", "on its own listener NEXUS goes by the connection, not by headers");
});

test("a request that shows any sign of having been forwarded is never taken for this computer's own", () => {
  for (const sign of ["via", "x-forwarded-port", "x-forwarded-server", "cf-connecting-ip", "true-client-ip", "tailscale-user-login", "tailscale-funnel-request"]) {
    assert.notEqual(answerOf(classify(request({ host: "127.0.0.1:4780", [sign]: "x" }), proxied)), "local", sign);
  }
  assert.notEqual(answerOf(classify(request({ host: "127.0.0.1:4780", origin: "https://nexus.example" }), proxied)), "local", "a browser at the remote address");
});
