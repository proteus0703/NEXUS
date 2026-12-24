/**
 * Local owner authentication (NEXUS-06, operational mode). One owner per data folder, identified by a password.
 *
 * Stored in its own SQLite file, auth.db: the scrypt hash of the password, the SHA-256 of each session token, the count
 * of failed attempts and an append-only audit log. No password and no token is ever stored or logged.
 *
 * What "authenticated" means here: someone knew this data folder's password. It is not proof that a person, rather than
 * a program that learnt the password, made the decision, and it does not protect against another program running as the
 * same operating-system user.
 *
 * This module knows nothing about HTTP; src/auth/http.ts does.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OwnerAuthenticator, Principal } from "../approvals.ts";
import { NexusError } from "../errors.ts";
import { STOP_ONLY_ID } from "../assignments.ts";
import { redact } from "../redact.ts";
import { isInsideDemoRoot } from "../ui/confine.ts";
import { isStepUpAction, needsPasswordEachTime, STEP_UP_TARGET, type StepUpAction } from "./step-up.ts";

export interface Kdf { N: number; r: number; p: number; keyLength: number; saltBytes: number }
/** 128 MiB and a few tenths of a second per attempt. */
export const DEFAULT_KDF: Readonly<Kdf> = Object.freeze({ N: 2 ** 17, r: 8, p: 1, keyLength: 32, saltBytes: 16 });
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 1024;
const DAY_MS = 24 * 3_600_000;
/** A session on the host ends when the owner signs out, or after this long without use. It survives a restart of NEXUS. */
export const LOCAL_IDLE_MS = 30 * DAY_MS;
/** A session of a paired remote device: unused for this long, or this old, and it is over. */
export const REMOTE_IDLE_MS = 7 * DAY_MS;
export const REMOTE_ABSOLUTE_MS = 30 * DAY_MS;
/** How long a device stays paired. */
export const DEVICE_MS = 30 * DAY_MS;
export const PAIR_MS = 10 * 60_000;
/** A pairing code guessed at this many times is thrown away. */
export const PAIR_TRIES = 5;
/** No confusable characters: the code is read off one screen and typed on another. */
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Idle and absolute limits of a session, by whether it is on the host (no device) or of a remote device. */
const limitsOf = (device: string | null): { idle: number; absolute: number } => (device === null ? { idle: LOCAL_IDLE_MS, absolute: Number.MAX_SAFE_INTEGER } : { idle: REMOTE_IDLE_MS, absolute: REMOTE_ABSOLUTE_MS });
const endOf = (row: { device: string | null; created_at: number; last_seen: number }): number => {
  const l = limitsOf(row.device);
  return Math.min(row.last_seen + l.idle, l.absolute === Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : row.created_at + l.absolute);
};
export const STEP_UP_MS = 60_000;
export const LOCKOUT = Object.freeze({ threshold: 5, baseMs: 30_000, maxMs: 15 * 60_000 });
/** Password checks run one at a time; this many may be running or waiting. */
const MAX_WAITING = 8;
const OWNER_ID = "local-owner";
const DB_NAME = "auth.db";
const SCHEMA_VERSION = "1";
const TOKEN = /^[0-9a-f]{64}$/;
/** A digest of what is being confirmed, as src/ui/confirmation.ts makes it. */
const DIGEST = /^[0-9a-f]{64}$/;

export interface AuthOptions {
  /** The data folder of the operational installation. Never the demonstration folder. */
  dir: string;
  now?: () => number;
  /** Only for tests; an installation uses DEFAULT_KDF. */
  kdf?: Kdf;
  /**
   * The owner's option to be asked for the password for every change, as before NEXUS-15 (started with --confirm-every-change). Without it only
   * the actions that cannot be taken back ask (auth/step-up.ts).
   */
  confirmEvery?: boolean;
}

export class AuthError extends NexusError {
  status: number;
  retryAfterMs?: number;
  constructor(status: number, code: string, message: string, detail?: unknown) {
    super(code, message, detail);
    this.name = "AuthError";
    this.status = status;
  }
}

declare const grant: unique symbol;
/** An in-process proof of one authenticated request. It has no content, so it cannot be typed, copied or sent. */
export interface OwnerGrant { readonly [grant]?: true }
export interface OwnerPrincipal extends Principal { method: "local-password"; session: string; stepUp: StepUpAction | null }
export interface SessionContext {
  id: string;
  /** When it ends if nothing more happens: idle or absolute expiry, whichever is first. Milliseconds since 1970. */
  expiresAt: number;
  /** Pass this to the engine and the approval broker as the owner credential. */
  credential: OwnerGrant;
  /** Set when this request also carried a fresh password confirmation for that action. */
  stepUp: StepUpAction | null;
}
export interface Issued { token: string; session: SessionContext }
export interface Paired extends Issued { deviceToken: string; deviceExpiresAt: number }
export interface Device { id: string; name: string; createdAt: string; lastSeenAt: string; expiresAt: string }
export interface AuditRow { seq: number; at: string; event: string; outcome: "ok" | "refused"; session: string | null; detail: string | null }

interface OwnerRow { kdf: string; salt: Uint8Array; hash: Uint8Array }
interface SessionRow { id: string; created_at: number; last_seen: number; ended_reason: string | null; device: string | null }
interface StepUpRecord { session: string; action: StepUpAction; target: string | null; digest: string | null; expiresAt: number }

const DDL = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1), kdf TEXT NOT NULL, salt BLOB NOT NULL, hash BLOB NOT NULL, created_at TEXT NOT NULL, changed_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, ended_reason TEXT);
CREATE TABLE IF NOT EXISTS device(id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS throttle(id INTEGER PRIMARY KEY CHECK(id=1), failures INTEGER NOT NULL, locked_until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, event TEXT NOT NULL, outcome TEXT NOT NULL, session TEXT, detail TEXT);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
INSERT OR IGNORE INTO throttle(id,failures,locked_until) VALUES(1,0,0);`;

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
/** What the audit log says a confirmation was for. The digest is enough to tell two apart, and reveals no value. */
const about = (action: string, target: string | null, digest: string | null): string =>
  [action, target, digest === null ? null : digest.slice(0, 16)].filter((part) => part !== null).join(" ");
const derive = (password: string, salt: Uint8Array, k: Kdf): Promise<Buffer> => new Promise((resolve, reject) => {
  // Node's default memory ceiling (32 MiB) is below what N=2^17 needs.
  scrypt(password.normalize("NFC"), salt, k.keyLength, { N: k.N, r: k.r, p: k.p, maxmem: 256 * k.N * k.r }, (e, key) => (e ? reject(e) : resolve(key)));
});

function checkNewPassword(password: unknown): asserts password is string {
  const ok = typeof password === "string" && password.normalize("NFC").length >= PASSWORD_MIN && password.length <= PASSWORD_MAX && new Set(password).size >= 5;
  if (!ok) throw new AuthError(400, "PASSWORD_REJECTED", `the password must have ${PASSWORD_MIN} to ${PASSWORD_MAX} characters, at least five of them different`);
}

/** How much of a list is shown to the owner. */
const SHOWN = 20;

/** What the signed-in owner is shown about signing in. It holds no password, hash or token. */
export interface SecurityOverview {
  sessions: Array<{ id: string; current: boolean; createdAt: string; lastSeenAt: string; expiresAt: string }>;
  /** Live sessions, of which `sessions` holds at most the current one and the newest others. */
  sessionsTotal: number;
  failedAttempts: number;
  lockedForMs: number;
  passwordSetAt: string;
  passwordChangedAt: string;
  /** The newest first. */
  recent: Array<{ at: string; event: string; outcome: string; session: string | null; detail: string | null }>;
  /** The paired remote devices that may still sign in. */
  devices: Device[];
}

export class OwnerAuth {
  #db: DatabaseSync;
  #open = true;
  #now: () => number;
  #kdf: Kdf;
  #confirmEvery: boolean;
  #grants = new WeakMap<object, { session: string; stepUp: StepUpAction | null }>();
  #stepUps = new Map<string, StepUpRecord>();
  /** The one pairing code that is waiting to be used. Never stored: a restart forgets it. */
  #pairing: { hash: string; expiresAt: number; tries: number } | null = null;
  /** Grants for a halt asked for without a session; each is accepted once. */
  #stopGrants = new WeakSet<object>();
  #tail: Promise<unknown> = Promise.resolve();
  #waiting = 0;
  /** Accepts only the grants this object issued, and only while their session is live. */
  readonly authenticator: OwnerAuthenticator;

  constructor(opts: AuthOptions) {
    const path = join(opts.dir, DB_NAME);
    if (isInsideDemoRoot(path)) throw new NexusError("AUTH_FOLDER_REFUSED", "owner accounts are never kept in the demonstration folder; use a separate data folder");
    this.#now = opts.now ?? Date.now;
    this.#kdf = { ...(opts.kdf ?? DEFAULT_KDF) };
    this.#confirmEvery = opts.confirmEvery === true;
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path);
    // A file that cannot be used is left closed, so that the owner can move or restore it while NEXUS is still stopping.
    try {
      this.#db.exec("PRAGMA recursive_triggers = ON");
      this.#db.exec("PRAGMA journal_mode = WAL");
      this.#db.exec("PRAGMA synchronous = FULL");
      this.#db.exec(DDL);
      this.#db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('schema_version',?)").run(SCHEMA_VERSION);
      const version = (this.#db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value;
      if (version !== SCHEMA_VERSION) throw new NexusError("AUTH_SCHEMA_UNSUPPORTED", `auth.db has schema version ${version}; expected ${SCHEMA_VERSION}`);
      // Sessions survive a restart (requirement B3). A record written before devices were paired gets the column for it.
      if (!(this.#db.prepare("PRAGMA table_info(session)").all() as Array<{ name: string }>).some((c) => c.name === "device")) this.#db.exec("ALTER TABLE session ADD COLUMN device TEXT");
    } catch (e) {
      this.#db.close();
      throw e;
    }
    this.authenticator = { authenticate: (credential) => this.#principal(credential) };
  }

  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.#stepUps.clear();
    this.#db.close();
  }

  registered(): boolean {
    return this.#owner() !== undefined;
  }

  /** How long sign-in is still locked after repeated failures; 0 when it is not. */
  lockedForMs(): number {
    const row = this.#db.prepare("SELECT locked_until FROM throttle WHERE id=1").get() as { locked_until: number };
    return Math.max(0, row.locked_until - this.#now());
  }

  /** First run only. The caller (the HTTP layer) requires the launcher's key before this is reached. */
  register(password: string): Promise<Issued> {
    return this.#exclusive(async () => {
      if (this.registered()) throw new AuthError(409, "ALREADY_REGISTERED", "an owner is already registered for this data folder");
      checkNewPassword(password);
      const salt = randomBytes(this.#kdf.saltBytes);
      const hash = await derive(password, salt, this.#kdf);
      const at = this.#iso();
      this.#db.prepare("INSERT INTO owner(id,kdf,salt,hash,created_at,changed_at) VALUES(1,?,?,?,?,?)")
        .run(JSON.stringify({ algorithm: "scrypt", ...this.#kdf }), salt, hash, at, at);
      const issued = this.#issue();
      this.#audit("register", "ok", issued.session.id);
      return issued;
    });
  }

  /** `device`: the paired device the request came from, to which the session is then bound; null on the host. */
  login(password: string, device: string | null = null): Promise<Issued> {
    return this.#exclusive(async () => {
      await this.#check(password, "login", null);
      const issued = this.#issue(device);
      this.#audit("login", "ok", issued.session.id);
      return issued;
    });
  }

  /**
   * `touch` counts this as the owner doing something; polling by the page must not, or nothing would ever idle out.
   * `device`: where the request came from. A session is good only there: a remote device's on that device, the host's on the host.
   */
  session(token: string | undefined, opts: { touch: boolean; device?: string | null }): SessionContext {
    const row = typeof token === "string" && TOKEN.test(token)
      ? (this.#db.prepare("SELECT id,created_at,last_seen,ended_reason,device FROM session WHERE token_hash=?").get(sha256(token)) as unknown as SessionRow | undefined)
      : undefined;
    if (!row || row.device !== (opts.device ?? null)) throw new AuthError(401, "SIGN_IN_REQUIRED", "sign in to continue");
    const state = this.#state(row);
    if (state === "expired") throw new AuthError(401, "SESSION_EXPIRED", "the session has expired; sign in again");
    if (state === "ended") throw new AuthError(401, "SIGN_IN_REQUIRED", "sign in to continue");
    if (opts.touch) {
      row.last_seen = this.#now();
      this.#db.prepare("UPDATE session SET last_seen=? WHERE id=?").run(row.last_seen, row.id);
    }
    return this.#context(row, null);
  }

  logout(sessionId: string): void {
    this.#end(sessionId, "logout");
    this.#audit("logout", "ok", sessionId);
  }

  /** Ends every session and unpairs every device, but for `keep`, the one the owner is changing the password from. */
  revokeAll(reason: string, keep: string | null = null): void {
    this.#db.prepare("UPDATE session SET ended_reason=? WHERE ended_reason IS NULL").run("revoked");
    this.#db.prepare("UPDATE device SET revoked_at=? WHERE revoked_at IS NULL AND id IS NOT ?").run(this.#now(), keep);
    this.#pairing = null;
    this.#stepUps.clear();
    this.#audit("sessions.ended", "ok", null, reason);
  }

  changePassword(sessionId: string, current: string, next: string): Promise<Issued> {
    return this.#exclusive(async () => {
      this.#requireLive(sessionId);
      checkNewPassword(next);
      await this.#check(current, "password.change", sessionId);
      const salt = randomBytes(this.#kdf.saltBytes);
      const hash = await derive(next, salt, this.#kdf);
      // Signing out, here or everywhere, happens while the two hashes above are being worked out. It is final.
      this.#requireLive(sessionId);
      this.#db.prepare("UPDATE owner SET kdf=?, salt=?, hash=?, changed_at=? WHERE id=1").run(JSON.stringify({ algorithm: "scrypt", ...this.#kdf }), salt, hash, this.#iso());
      const device = (this.#db.prepare("SELECT device FROM session WHERE id=?").get(sessionId) as { device: string | null }).device;
      this.revokeAll("password changed", device);
      const issued = this.#issue(device);
      this.#audit("password.change", "ok", issued.session.id);
      return issued;
    });
  }

  // ---- remote devices (requirement B1) ------------------------------------------------------------------

  /** A code that pairs one remote device, for ten minutes. Asked for on the host, signed in, with the password again. */
  pairingCode(sessionId: string, password: string): Promise<{ code: string; expiresAt: number }> {
    return this.#exclusive(async () => {
      this.#requireLive(sessionId);
      await this.#check(password, "pair.code", sessionId);
      this.#requireLive(sessionId);
      const bytes = randomBytes(10);
      const code = [...bytes].map((b) => CODE_LETTERS[b % CODE_LETTERS.length]).join("");
      const expiresAt = this.#now() + PAIR_MS;
      this.#pairing = { hash: sha256(code), expiresAt, tries: 0 };
      this.#audit("pair.code", "ok", sessionId);
      return { code: `${code.slice(0, 5)}-${code.slice(5)}`, expiresAt };
    });
  }

  /**
   * Pairs a device and signs it in. The code is looked at first, so that someone without one can neither try passwords nor
   * lock the owner out.
   */
  pair(code: unknown, password: string, name: unknown): Promise<Paired> {
    return this.#exclusive(async () => {
      const refused = () => new AuthError(401, "PAIRING_REFUSED", "that pairing code is not valid; make a new one on the host");
      const waiting = this.#pairing;
      if (!waiting || waiting.expiresAt <= this.#now()) throw refused();
      const typed = typeof code === "string" && code.length <= 40 ? code.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
      if (sha256(typed) !== waiting.hash) {
        if (++waiting.tries >= PAIR_TRIES) { this.#pairing = null; this.#audit("pair", "refused", null, "code guessed at; thrown away"); }
        throw refused();
      }
      await this.#check(password, "pair", null);
      if (this.#pairing !== waiting) throw refused();
      this.#pairing = null;
      const label = (typeof name === "string" ? name.replace(/[^\p{L}\p{N} ._'-]/gu, "").trim().slice(0, 40) : "") || "Remote device";
      const deviceToken = randomBytes(32).toString("hex");
      const now = this.#now();
      const id = `D-${randomBytes(6).toString("hex")}`;
      const deviceExpiresAt = now + DEVICE_MS;
      this.#db.prepare("INSERT INTO device(id,token_hash,name,created_at,last_seen,expires_at) VALUES(?,?,?,?,?,?)").run(id, sha256(deviceToken), redact(label), now, now, deviceExpiresAt);
      const issued = this.#issue(id);
      this.#audit("pair", "ok", issued.session.id, id);
      return { ...issued, deviceToken, deviceExpiresAt };
    });
  }

  /** The id of the paired device this token is of, or null when it is of none that may still be used. */
  deviceOf(token: string | undefined): string | null {
    if (typeof token !== "string" || !TOKEN.test(token)) return null;
    const row = this.#db.prepare("SELECT id FROM device WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?").get(sha256(token), this.#now()) as { id: string } | undefined;
    if (!row) return null;
    // Written at most once a minute: the page asks every second.
    this.#db.prepare("UPDATE device SET last_seen=? WHERE id=? AND last_seen<?").run(this.#now(), row.id, this.#now() - 60_000);
    return row.id;
  }

  devices(): Device[] {
    const iso = (t: number): string => new Date(t).toISOString();
    return (this.#db.prepare("SELECT id,name,created_at,last_seen,expires_at FROM device WHERE revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC, rowid DESC").all(this.#now()) as unknown as Array<{ id: string; name: string; created_at: number; last_seen: number; expires_at: number }>)
      .map((d) => ({ id: d.id, name: d.name, createdAt: iso(d.created_at), lastSeenAt: iso(d.last_seen), expiresAt: iso(d.expires_at) }));
  }

  /** Unpairs one device and ends its sessions. */
  revokeDevice(sessionId: string, deviceId: unknown): void {
    this.#requireLive(sessionId);
    if (typeof deviceId !== "string" || this.#db.prepare("UPDATE device SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(this.#now(), deviceId).changes === 0) {
      throw new AuthError(404, "DEVICE_NOT_FOUND", "there is no such paired device");
    }
    for (const row of this.#db.prepare("SELECT id FROM session WHERE device=? AND ended_reason IS NULL").all(deviceId) as Array<{ id: string }>) this.#end(row.id, "revoked");
    this.#audit("device.revoked", "ok", sessionId, deviceId);
  }

  /**
   * Password re-entry for one high-impact action: short lived, single use, bound to this session, target and, where
   * given, the digest of exactly what was shown to be confirmed.
   */
  stepUp(sessionId: string, password: string, action: StepUpAction, target: string | null, digest: string | null = null): Promise<{ stepUp: string; expiresAt: number }> {
    return this.#exclusive(async () => {
      this.#requireLive(sessionId);
      if (!isStepUpAction(action)) throw new AuthError(400, "INVALID_INPUT", "unknown action");
      if (target !== null && !(typeof target === "string" && STEP_UP_TARGET.test(target))) throw new AuthError(400, "INVALID_INPUT", "the target must be an identifier or null");
      if (digest !== null && !(typeof digest === "string" && DIGEST.test(digest))) throw new AuthError(400, "INVALID_INPUT", "the digest must be the one the server gave, or null");
      await this.#check(password, "step-up", sessionId);
      this.#requireLive(sessionId);
      const token = randomBytes(32).toString("hex");
      const expiresAt = this.#now() + STEP_UP_MS;
      for (const [key, r] of this.#stepUps) if (r.expiresAt <= this.#now()) this.#stepUps.delete(key);
      this.#stepUps.set(sha256(token), { session: sessionId, action, target, digest, expiresAt });
      this.#audit("step-up", "ok", sessionId, about(action, target, digest));
      return { stepUp: token, expiresAt };
    });
  }

  /** Uses up a confirmation. Presenting it at all burns it, whether or not it fits. */
  consumeStepUp(session: SessionContext, token: string | undefined, action: StepUpAction, target: string | null, digest: string | null = null): SessionContext {
    this.#requireLive(session.id);
    // An ordinary action, asked for without a confirmation: the signed-in session is what allows it. A confirmation that was given is still checked.
    if (token === undefined && !this.#confirmEvery && isStepUpAction(action) && !needsPasswordEachTime(action)) {
      this.#audit("step-up.use", "ok", session.id, `${about(action, target, digest)} (signed-in session)`);
      return { ...session, stepUp: action, credential: this.#grant(session.id, action) };
    }
    const key = typeof token === "string" && TOKEN.test(token) ? sha256(token) : null;
    const record = key === null ? undefined : this.#stepUps.get(key);
    if (key !== null) this.#stepUps.delete(key);
    if (!record || record.session !== session.id || record.action !== action || record.target !== target || record.digest !== digest || record.expiresAt <= this.#now()) {
      if (token !== undefined) this.#audit("step-up.use", "refused", session.id, about(action, target, digest));
      const message = token === undefined ? "confirm this action with your password" : "that confirmation does not fit this request: it was used, has expired, or what would be done has changed";
      throw new AuthError(403, "STEP_UP_REQUIRED", message, { action, target });
    }
    this.#audit("step-up.use", "ok", session.id, about(action, target, digest));
    return { ...session, stepUp: action, credential: this.#grant(session.id, action) };
  }

  /**
   * For an emergency halt asked for without a session: stopping work is never behind a password. Who may ask is the
   * server's business (the launcher's key). The server passes the grant to the halt and to nothing else; lifting a halt
   * needs a session and the password. `record` is false when work is already halted, so asking again cannot fill the log.
   */
  stopGrant(record: boolean): OwnerGrant {
    if (record) this.#audit("halt.signed-out", "ok", null);
    const g: OwnerGrant = Object.freeze({});
    this.#stopGrants.add(g);
    return g;
  }

  /** Reading it changes nothing: no session is kept alive by it, and none is ended. */
  overview(sessionId: string): SecurityOverview {
    this.#requireLive(sessionId);
    const now = this.#now();
    const iso = (t: number): string => new Date(t).toISOString();
    const live = (this.#db.prepare("SELECT id,created_at,last_seen,device FROM session WHERE ended_reason IS NULL ORDER BY (id = ?) DESC, created_at DESC, rowid DESC").all(sessionId) as unknown as SessionRow[])
      .filter((r) => now < endOf(r));
    const owner = this.#db.prepare("SELECT created_at,changed_at FROM owner WHERE id=1").get() as { created_at: string; changed_at: string };
    return {
      sessions: live.slice(0, SHOWN).map((r) => ({
        id: r.id, current: r.id === sessionId, createdAt: iso(r.created_at), lastSeenAt: iso(r.last_seen),
        expiresAt: iso(endOf(r)),
      })),
      devices: this.devices(),
      sessionsTotal: live.length,
      failedAttempts: (this.#db.prepare("SELECT failures FROM throttle WHERE id=1").get() as { failures: number }).failures,
      lockedForMs: this.lockedForMs(),
      passwordSetAt: owner.created_at,
      passwordChangedAt: owner.changed_at,
      recent: (this.#db.prepare("SELECT at,event,outcome,session,detail FROM audit ORDER BY seq DESC LIMIT ?").all(SHOWN) as unknown as SecurityOverview["recent"]).map((r) => ({ ...r })),
    };
  }

  auditLog(): AuditRow[] {
    return this.#db.prepare("SELECT seq,at,event,outcome,session,detail FROM audit ORDER BY seq").all() as unknown as AuditRow[];
  }

  // ---- internals ------------------------------------------------------------------------------------------

  #owner(): OwnerRow | undefined {
    return this.#db.prepare("SELECT kdf,salt,hash FROM owner WHERE id=1").get() as unknown as OwnerRow | undefined;
  }

  #iso(): string {
    return new Date(this.#now()).toISOString();
  }

  #audit(event: string, outcome: "ok" | "refused", session: string | null, detail: string | null = null): void {
    this.#db.prepare("INSERT INTO audit(at,event,outcome,session,detail) VALUES(?,?,?,?,?)").run(this.#iso(), event, outcome, session, detail === null ? null : redact(detail));
  }

  /** One password operation at a time, so that attempts made together cannot all pass the lock check. */
  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#waiting >= MAX_WAITING) return Promise.reject(new AuthError(429, "AUTH_BUSY", "too many attempts at once; try again shortly"));
    this.#waiting++;
    const run = this.#tail.then(fn);
    this.#tail = run.then(() => { this.#waiting--; }, () => { this.#waiting--; });
    return run;
  }

  /** Throws unless the password is the owner's. Counts failures and locks. Call only inside #exclusive. */
  async #check(password: unknown, event: string, session: string | null): Promise<void> {
    const locked = this.lockedForMs();
    if (locked > 0) {
      const e = new AuthError(429, "LOCKED_OUT", `too many wrong passwords; try again in ${Math.ceil(locked / 1000)} seconds`);
      e.retryAfterMs = locked;
      throw e;
    }
    const owner = this.#owner();
    if (!owner) throw new AuthError(409, "NOT_REGISTERED", "no owner is registered yet");
    let right = false;
    if (typeof password === "string" && password.length <= PASSWORD_MAX) {
      const kdf = JSON.parse(owner.kdf) as Kdf;
      right = timingSafeEqual(await derive(password, owner.salt, kdf), owner.hash);
    }
    if (right) {
      this.#db.prepare("UPDATE throttle SET failures=0, locked_until=0 WHERE id=1").run();
      return;
    }
    const failures = (this.#db.prepare("SELECT failures FROM throttle WHERE id=1").get() as { failures: number }).failures + 1;
    const lockMs = failures < LOCKOUT.threshold ? 0 : Math.min(LOCKOUT.maxMs, LOCKOUT.baseMs * 2 ** Math.min(failures - LOCKOUT.threshold, 20));
    this.#db.prepare("UPDATE throttle SET failures=?, locked_until=? WHERE id=1").run(failures, lockMs === 0 ? 0 : this.#now() + lockMs);
    this.#audit(event, "refused", session, lockMs === 0 ? "wrong password" : "wrong password; locked");
    // A session that keeps guessing the password is not the owner's to keep.
    if (lockMs > 0 && session !== null) this.#end(session, "lockout");
    throw new AuthError(401, "LOGIN_FAILED", "the password is not correct");
  }

  #issue(device: string | null = null): Issued {
    const token = randomBytes(32).toString("hex");
    const now = this.#now();
    const row: SessionRow = { id: `S-${randomBytes(6).toString("hex")}`, created_at: now, last_seen: now, ended_reason: null, device };
    this.#db.prepare("INSERT INTO session(id,token_hash,created_at,last_seen,device) VALUES(?,?,?,?,?)").run(row.id, sha256(token), now, now, device);
    return { token, session: this.#context(row, null) };
  }

  #context(row: SessionRow, stepUp: StepUpAction | null): SessionContext {
    return { id: row.id, expiresAt: endOf(row), credential: this.#grant(row.id, stepUp), stepUp };
  }

  #grant(session: string, stepUp: StepUpAction | null): OwnerGrant {
    const g: OwnerGrant = Object.freeze({});
    this.#grants.set(g, { session, stepUp });
    return g;
  }

  #state(row: SessionRow): "live" | "expired" | "ended" {
    if (row.ended_reason !== null) return row.ended_reason === "expired" ? "expired" : "ended";
    const now = this.#now();
    if (now < endOf(row)) return "live";
    this.#end(row.id, "expired");
    this.#audit("session.expired", "ok", row.id);
    return "expired";
  }

  #end(sessionId: string, reason: string): void {
    this.#db.prepare("UPDATE session SET ended_reason=? WHERE id=? AND ended_reason IS NULL").run(reason, sessionId);
    for (const [key, r] of this.#stepUps) if (r.session === sessionId) this.#stepUps.delete(key);
  }

  #requireLive(sessionId: string): void {
    const row = this.#db.prepare("SELECT id,created_at,last_seen,ended_reason,device FROM session WHERE id=?").get(sessionId) as unknown as SessionRow | undefined;
    if (!row || this.#state(row) !== "live") throw new AuthError(401, "SIGN_IN_REQUIRED", "sign in to continue");
  }

  #principal(credential: unknown): OwnerPrincipal | Principal | null {
    if (!this.#open || typeof credential !== "object" || credential === null) return null;
    // Nobody signed in, and it says so: the engine takes it for a halt, and everything else refuses it.
    if (this.#stopGrants.delete(credential)) return { kind: "owner", id: STOP_ONLY_ID, assurance: "launcher-key", stepUp: null };
    const held = this.#grants.get(credential);
    if (!held) return null;
    const row = this.#db.prepare("SELECT id,created_at,last_seen,ended_reason,device FROM session WHERE id=?").get(held.session) as unknown as SessionRow | undefined;
    if (!row || this.#state(row) !== "live") return null;
    return { kind: "owner", id: OWNER_ID, assurance: "authenticated", method: "local-password", session: row.id, stepUp: held.stepUp };
  }
}

export const openOwnerAuth = (opts: AuthOptions): OwnerAuth => new OwnerAuth(opts);
