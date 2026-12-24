// Local owner authentication (NEXUS-06): registration, passwords, lockout, sessions, step-up, approvals, audit.
// Every password here is synthetic.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tempDir } from "../../testkit/tmp.ts";
import { codeOf, hasCode, hostile } from "../../testkit/helpers.ts";
import { DEMO_ROOT } from "../../src/ui/confine.ts";
import { DEFAULT_KDF, LOCAL_IDLE_MS, openOwnerAuth, PASSWORD_MIN, STEP_UP_MS, type AuthOptions, type OwnerAuth } from "../../src/auth/service.ts";

export const FAST_KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };
const PASSWORD = "synthetic-owner-passphrase-1";
const OTHER = "synthetic-owner-passphrase-2";
const WRONG = "synthetic-wrong-passphrase";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

function fresh(opts: Partial<AuthOptions> = {}): { auth: OwnerAuth; dir: string; clock: { now: number }; reopen(): OwnerAuth } {
  const t = tempDir("auth-");
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const open: OwnerAuth[] = [];
  const make = (): OwnerAuth => {
    const a = openOwnerAuth({ dir: t.dir, kdf: FAST_KDF, now: () => clock.now, ...opts });
    open.push(a);
    return a;
  };
  cleanups.push(() => { for (const a of open) a.close(); t.cleanup(); });
  return { auth: make(), dir: t.dir, clock, reopen: make };
}

test("the production password hash is scrypt with N=2^17, r=8, p=1, 32 bytes and a 16-byte salt, and they are stored with the hash", async () => {
  assert.deepEqual(DEFAULT_KDF, { N: 131072, r: 8, p: 1, keyLength: 32, saltBytes: 16 });
  const t = tempDir("auth-");
  const auth = openOwnerAuth({ dir: t.dir });
  cleanups.push(() => { auth.close(); t.cleanup(); });
  await auth.register(PASSWORD);
  const db = new DatabaseSync(join(t.dir, "auth.db"), { readOnly: true });
  const row = db.prepare("SELECT kdf, length(salt) s, length(hash) h FROM owner").get() as { kdf: string; s: number; h: number };
  db.close();
  assert.deepEqual(JSON.parse(row.kdf), { algorithm: "scrypt", ...DEFAULT_KDF });
  assert.equal(row.s, 16);
  assert.equal(row.h, 32);
  assert.ok((await auth.login(PASSWORD)).token);
});

test("first-run registration works once; a second one is refused, also when both arrive together", async () => {
  const { auth } = fresh();
  assert.equal(auth.registered(), false);
  await assert.rejects(auth.login(PASSWORD), hasCode("NOT_REGISTERED"));
  const results = await Promise.allSettled([auth.register(PASSWORD), auth.register(OTHER)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(codeOf((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), "ALREADY_REGISTERED");
  assert.equal(auth.registered(), true);
  await assert.rejects(auth.register(OTHER), hasCode("ALREADY_REGISTERED"));
  assert.ok((await auth.login(PASSWORD)).token, "the first registration stands");
  await assert.rejects(auth.login(OTHER), hasCode("LOGIN_FAILED"));
});

test("a weak or malformed password is refused at registration", async () => {
  const { auth } = fresh();
  assert.equal(PASSWORD_MIN, 12);
  for (const bad of ["short", "a".repeat(11), "a".repeat(40), "x".repeat(2000), "", 123456789012, null]) {
    await assert.rejects(auth.register(hostile<string>(bad)), hasCode("PASSWORD_REJECTED"), JSON.stringify(bad)?.slice(0, 40));
  }
  assert.equal(auth.registered(), false);
});

test("a session token is 256 random bits; only its hash is stored, and no password or token reaches any file", async () => {
  const { auth, dir } = fresh();
  const a = await auth.register(PASSWORD);
  const b = await auth.login(PASSWORD);
  assert.match(a.token, /^[0-9a-f]{64}$/);
  assert.notEqual(a.token, b.token);
  auth.close();
  for (const suffix of ["", "-wal"]) {
    let bytes: Buffer;
    try { bytes = readFileSync(join(dir, `auth.db${suffix}`)); } catch { continue; }
    for (const secret of [PASSWORD, a.token, b.token]) {
      assert.equal(bytes.includes(Buffer.from(secret, "utf8")), false, `auth.db${suffix} holds a secret`);
      assert.equal(bytes.includes(Buffer.from(secret, "utf16le")), false);
    }
  }
});

test("five wrong passwords lock sign-in; the lock doubles, is kept across a restart, and a success clears it", async () => {
  const { auth, clock, reopen } = fresh();
  await auth.register(PASSWORD);
  for (let i = 0; i < 5; i++) await assert.rejects(auth.login(WRONG), hasCode("LOGIN_FAILED"), `attempt ${i + 1}`);
  assert.equal(auth.lockedForMs(), 30_000);
  await assert.rejects(auth.login(PASSWORD), (e: unknown) => codeOf(e) === "LOCKED_OUT" && (e as { retryAfterMs: number }).retryAfterMs === 30_000);
  const again = reopen();
  await assert.rejects(again.login(PASSWORD), hasCode("LOCKED_OUT"));
  clock.now += 30_000;
  await assert.rejects(again.login(WRONG), hasCode("LOGIN_FAILED"));
  assert.equal(again.lockedForMs(), 60_000);
  clock.now += 60_000;
  assert.ok((await again.login(PASSWORD)).token);
  for (let i = 0; i < 4; i++) await assert.rejects(again.login(WRONG), hasCode("LOGIN_FAILED"));
  assert.equal(again.lockedForMs(), 0, "the count started again after the success");
});

test("the lock never exceeds 15 minutes", async () => {
  const { auth, clock } = fresh();
  await auth.register(PASSWORD);
  for (let i = 0; i < 30; i++) {
    clock.now += 24 * 3_600_000;
    await assert.rejects(auth.login(WRONG), hasCode("LOGIN_FAILED"));
  }
  assert.equal(auth.lockedForMs(), 15 * 60_000);
});

test("attempts made at the same moment cannot get past the lock: at most five are ever checked", async () => {
  const { auth } = fresh();
  await auth.register(PASSWORD);
  const results = await Promise.allSettled(Array.from({ length: 40 }, () => auth.login(WRONG)));
  const codes = results.map((r) => (r.status === "rejected" ? codeOf(r.reason) : "SIGNED_IN"));
  assert.equal(codes.filter((c) => c === "LOGIN_FAILED").length, 5);
  assert.ok(codes.every((c) => c === "LOGIN_FAILED" || c === "LOCKED_OUT" || c === "AUTH_BUSY"), codes.join(","));
});

test("a session on the host lasts through ordinary inactivity, and ends only after 30 days unused", async () => {
  const { auth, clock } = fresh();
  assert.equal(LOCAL_IDLE_MS, 30 * 24 * 3_600_000);
  const first = await auth.register(PASSWORD);
  clock.now += 12 * 3_600_000;
  assert.ok(auth.session(first.token, { touch: true }), "a night away signs nobody out");
  clock.now += LOCAL_IDLE_MS - 1;
  assert.ok(auth.session(first.token, { touch: false }));
  clock.now += 1;
  assert.throws(() => auth.session(first.token, { touch: false }), hasCode("SESSION_EXPIRED"), "looking at a session does not keep it alive");

  const busy = await auth.login(PASSWORD);
  for (let day = 0; day < 90; day += 20) {
    clock.now += 20 * 24 * 3_600_000;
    assert.ok(auth.session(busy.token, { touch: true }), "one in use is not ended for its age");
  }
});

test("an unknown, malformed or missing token is not a session", async () => {
  const { auth } = fresh();
  await auth.register(PASSWORD);
  for (const t of [undefined, "", "abc", "0".repeat(64), "z".repeat(64), ["0".repeat(64)]]) {
    assert.throws(() => auth.session(hostile<string>(t), { touch: true }), hasCode("SIGN_IN_REQUIRED"), JSON.stringify(t));
  }
});

test("logout ends one session, revoke-all ends every one, and restarting NEXUS ends none", async () => {
  const { auth, reopen } = fresh();
  const a = await auth.register(PASSWORD);
  const b = await auth.login(PASSWORD);
  auth.logout(auth.session(a.token, { touch: true }).id);
  assert.throws(() => auth.session(a.token, { touch: true }), hasCode("SIGN_IN_REQUIRED"));
  assert.ok(auth.session(b.token, { touch: true }));
  const c = await auth.login(PASSWORD);
  auth.revokeAll("test");
  for (const t of [b.token, c.token]) assert.throws(() => auth.session(t, { touch: true }), hasCode("SIGN_IN_REQUIRED"));
  const d = await auth.login(PASSWORD);
  const again = reopen();
  assert.ok(again.session(d.token, { touch: true }), "a restart, or a reboot, signs nobody out");
  assert.throws(() => again.session(b.token, { touch: true }), hasCode("SIGN_IN_REQUIRED"), "what was ended stays ended");
});

test("changing the password needs the current one, revokes every session and issues a new one", async () => {
  const { auth } = fresh();
  const a = await auth.register(PASSWORD);
  const b = await auth.login(PASSWORD);
  const id = auth.session(a.token, { touch: true }).id;
  await assert.rejects(auth.changePassword(id, WRONG, OTHER), hasCode("LOGIN_FAILED"));
  await assert.rejects(auth.changePassword(id, PASSWORD, "short"), hasCode("PASSWORD_REJECTED"));
  const next = await auth.changePassword(id, PASSWORD, OTHER);
  for (const t of [a.token, b.token]) assert.throws(() => auth.session(t, { touch: true }), hasCode("SIGN_IN_REQUIRED"));
  assert.ok(auth.session(next.token, { touch: true }));
  await assert.rejects(auth.login(PASSWORD), hasCode("LOGIN_FAILED"));
  assert.ok((await auth.login(OTHER)).token);
});

test("a step-up confirmation is for one action on one target, once, for one minute, in one session", async () => {
  const { auth, clock } = fresh();
  const a = await auth.register(PASSWORD);
  const b = await auth.login(PASSWORD);
  const sa = auth.session(a.token, { touch: true });
  const sb = auth.session(b.token, { touch: true });
  assert.equal(STEP_UP_MS, 60_000);
  await assert.rejects(auth.stepUp(sa.id, WRONG, "approval.confirm", "REQ-1"), hasCode("LOGIN_FAILED"));
  await assert.rejects(auth.stepUp(sa.id, PASSWORD, hostile("anything.else"), null), hasCode("INVALID_INPUT"));
  const issue = (target = "REQ-1") => auth.stepUp(sa.id, PASSWORD, "approval.confirm", target);
  const refused = (fn: () => unknown) => assert.throws(fn, hasCode("STEP_UP_REQUIRED"));

  refused(() => auth.consumeStepUp(sa, undefined, "approval.confirm", "REQ-1"));
  const one = await issue();
  assert.equal(auth.consumeStepUp(sa, one.stepUp, "approval.confirm", "REQ-1").stepUp, "approval.confirm");
  refused(() => auth.consumeStepUp(sa, one.stepUp, "approval.confirm", "REQ-1")); // used
  const wrongAction = (await issue()).stepUp;
  refused(() => auth.consumeStepUp(sa, wrongAction, "halt.clear", "REQ-1"));
  refused(() => auth.consumeStepUp(sa, wrongAction, "approval.confirm", "REQ-1")); // burnt by the wrong use
  const wrongTarget = (await issue()).stepUp;
  refused(() => auth.consumeStepUp(sa, wrongTarget, "approval.confirm", "REQ-2"));
  const otherSession = (await issue()).stepUp;
  refused(() => auth.consumeStepUp(sb, otherSession, "approval.confirm", "REQ-1"));
  const late = (await issue()).stepUp;
  clock.now += STEP_UP_MS;
  refused(() => auth.consumeStepUp(sa, late, "approval.confirm", "REQ-1"));
});

test("guessing the password through step-up is limited too, and ends the session that was doing it", async () => {
  const { auth } = fresh();
  const a = await auth.register(PASSWORD);
  const id = auth.session(a.token, { touch: true }).id;
  for (let i = 0; i < 5; i++) await assert.rejects(auth.stepUp(id, WRONG, "halt.clear", null), hasCode("LOGIN_FAILED"));
  assert.throws(() => auth.session(a.token, { touch: true }), hasCode("SIGN_IN_REQUIRED"));
  await assert.rejects(auth.login(PASSWORD), hasCode("LOCKED_OUT"));
});

test("the authenticator accepts only a live session's own grant and says honestly how the owner was identified", async () => {
  const { auth } = fresh();
  const a = await auth.register(PASSWORD);
  const session = auth.session(a.token, { touch: true });
  const principal = auth.authenticator.authenticate(session.credential);
  assert.deepEqual(principal, { kind: "owner", id: "local-owner", assurance: "authenticated", method: "local-password", session: session.id, stepUp: null });
  // Nothing that could be typed, copied or sent over the wire is a credential.
  for (const forged of [a.token, PASSWORD, session.id, {}, { ...session.credential }, JSON.parse(JSON.stringify(session.credential)), null, undefined, 7]) {
    assert.equal(auth.authenticator.authenticate(forged), null, JSON.stringify(forged));
  }
  const stepped = auth.consumeStepUp(session, (await auth.stepUp(session.id, PASSWORD, "halt.clear", null)).stepUp, "halt.clear", null);
  assert.equal((auth.authenticator.authenticate(stepped.credential) as unknown as { stepUp: string }).stepUp, "halt.clear");
  auth.logout(session.id);
  assert.equal(auth.authenticator.authenticate(session.credential), null);
  assert.equal(auth.authenticator.authenticate(stepped.credential), null);
});

test("a grant stops working when its session expires, without anything else happening", async () => {
  const { auth, clock } = fresh();
  const session = auth.session((await auth.register(PASSWORD)).token, { touch: true });
  clock.now += LOCAL_IDLE_MS;
  assert.equal(auth.authenticator.authenticate(session.credential), null);
});

test("the audit log records what happened, holds no secret, and cannot be rewritten", async () => {
  const { auth, dir } = fresh();
  const a = await auth.register(PASSWORD);
  await assert.rejects(auth.login(WRONG), hasCode("LOGIN_FAILED"));
  const s = auth.session(a.token, { touch: true });
  const up = await auth.stepUp(s.id, PASSWORD, "approval.confirm", "REQ-7");
  auth.consumeStepUp(s, up.stepUp, "approval.confirm", "REQ-7");
  auth.logout(s.id);
  const log = auth.auditLog();
  assert.deepEqual(log.map((r) => `${r.event} ${r.outcome}`), ["register ok", "login refused", "step-up ok", "step-up.use ok", "logout ok"]);
  assert.equal(log[3]!.detail, "approval.confirm REQ-7");
  const text = JSON.stringify(log);
  for (const secret of [PASSWORD, WRONG, a.token, up.stepUp]) assert.equal(text.includes(secret), false);
  const db = new DatabaseSync(join(dir, "auth.db"));
  assert.throws(() => db.exec("UPDATE audit SET outcome='ok'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM audit"), /append-only/);
  db.close();
});

test("a target that is not a plain identifier is refused, so nothing free-form reaches the audit log", async () => {
  const { auth } = fresh();
  const s = auth.session((await auth.register(PASSWORD)).token, { touch: true });
  for (const target of ["a b", "x".repeat(81), "password=hunter2hunter2", "<script>"]) {
    await assert.rejects(auth.stepUp(s.id, PASSWORD, "halt.clear", target), hasCode("INVALID_INPUT"), target);
  }
});

test("owner accounts are refused inside the demonstration folder: the two modes never share a data folder", () => {
  assert.throws(() => openOwnerAuth({ dir: DEMO_ROOT }), hasCode("AUTH_FOLDER_REFUSED"));
  assert.throws(() => openOwnerAuth({ dir: join(DEMO_ROOT, "nexus-05") }), hasCode("AUTH_FOLDER_REFUSED"));
});

test("an auth.db from another schema version is refused rather than opened", () => {
  const { auth, dir } = fresh();
  auth.close();
  const db = new DatabaseSync(join(dir, "auth.db"));
  db.exec("UPDATE meta SET value='99' WHERE key='schema_version'");
  db.close();
  assert.throws(() => openOwnerAuth({ dir }), hasCode("AUTH_SCHEMA_UNSUPPORTED"));
});

// NEXUS-07 §9: signing out is final also for what that session had already asked for.
test("a session ended while its password is being checked gets nothing: no new password, no new session, no confirmation", async () => {
  const slow = { ...FAST_KDF, N: 2 ** 15 };
  const midway = () => new Promise<void>((done) => setImmediate(done));
  const endings: Array<[string, (auth: OwnerAuth, session: string) => void]> = [
    ["signed out", (auth, session) => auth.logout(session)],
    ["signed out everywhere", (auth) => auth.revokeAll("signed out everywhere")],
  ];
  for (const [how, end] of endings) {
    const { auth } = fresh({ kdf: slow });
    const { session } = await auth.register(PASSWORD);
    const change = auth.changePassword(session.id, PASSWORD, OTHER);
    await midway();
    end(auth, session.id);
    await assert.rejects(change, hasCode("SIGN_IN_REQUIRED"), how);
    await assert.rejects(auth.login(OTHER), hasCode("LOGIN_FAILED"), how);
    const again = (await auth.login(PASSWORD)).session;
    const confirmation = auth.stepUp(again.id, PASSWORD, "halt.clear", null);
    await midway();
    end(auth, again.id);
    await assert.rejects(confirmation, hasCode("SIGN_IN_REQUIRED"), how);
    assert.ok(!auth.auditLog().some((row) => row.event === "step-up" && row.outcome === "ok" && row.session === again.id), how);
  }
});

// NEXUS-07 §9: the owner can see where they are signed in and what has happened.
test("the overview lists live sessions, the lock and recent events, newest first, with no secret in it", async () => {
  const { auth, clock } = fresh();
  const first = await auth.register(PASSWORD);
  clock.now += 60_000;
  const second = await auth.login(PASSWORD);
  await assert.rejects(auth.login(WRONG), hasCode("LOGIN_FAILED"));
  const seen = auth.overview(second.session.id);
  assert.deepEqual(seen.sessions.map((s) => [s.id, s.current]), [[second.session.id, true], [first.session.id, false]]);
  assert.equal(seen.sessionsTotal, 2);
  assert.deepEqual(seen.sessions[0], {
    id: second.session.id, current: true, createdAt: "2026-01-01T00:01:00.000Z", lastSeenAt: "2026-01-01T00:01:00.000Z",
    expiresAt: new Date(clock.now + LOCAL_IDLE_MS).toISOString(),
  });
  assert.deepEqual([seen.failedAttempts, seen.lockedForMs, seen.passwordSetAt, seen.passwordChangedAt], [1, 0, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"]);
  assert.deepEqual(seen.recent.slice(0, 3).map((r) => [r.event, r.outcome]), [["login", "refused"], ["login", "ok"], ["register", "ok"]]);
  for (const secret of [first.token, second.token, PASSWORD, WRONG]) assert.ok(!JSON.stringify(seen).includes(secret));

  // A session that has idled out is not listed as signed in, and reading ends nothing.
  clock.now += LOCAL_IDLE_MS - 30_000;
  assert.deepEqual(auth.overview(second.session.id).sessions.map((s) => s.id), [second.session.id]);
  auth.logout(second.session.id);
  assert.throws(() => auth.overview(second.session.id), hasCode("SIGN_IN_REQUIRED"));
});

test("the overview is bounded however much has happened", async () => {
  const { auth } = fresh();
  let session = (await auth.register(PASSWORD)).session;
  for (let i = 0; i < 24; i++) session = (await auth.login(PASSWORD)).session;
  const seen = auth.overview(session.id);
  assert.deepEqual([seen.sessions.length, seen.sessionsTotal, seen.recent.length], [20, 25, 20]);
  assert.equal(seen.sessions[0]!.id, session.id, "this one is always among them");
});
