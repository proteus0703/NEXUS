/**
 * The HTTP side of owner authentication: the /api/auth/ endpoints and the guards the UI server puts in front of its own.
 *
 * No cookies. A cookie for 127.0.0.1 is sent to EVERY port on 127.0.0.1, so a development server an agent built and
 * started on another loopback port would receive the owner's session. The session token travels in a request header the
 * page adds itself, which no other origin can make a browser add, and every state-changing request is also checked for a
 * same-origin Origin, a same-origin Sec-Fetch-Site and a JSON body.
 *
 * A request on the host must also carry the launcher's key (X-NEXUS-UI-Token), printed to the owner's terminal, or a live
 * session. The key is what stops another program on this computer from registering first, guessing passwords, or locking the
 * owner out; a session is proof the password was known, and it outlasts the key, which is new at every start.
 *
 * A remote request (requirement B1, only where the owner switched remote access on) carries no launcher's key: it carries
 * the token of a paired device (X-NEXUS-Device). Without one it can do nothing but ask where it stands and pair with a code
 * made on the host.
 *
 * This module does not import node:http; it is handed the server's request and response objects.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { NexusError } from "../errors.ts";
import { AuthError, LOCAL_IDLE_MS, PASSWORD_MIN, REMOTE_IDLE_MS, type Issued, type OwnerAuth, type SessionContext } from "./service.ts";
import { classify, type RemoteAccess } from "./remote.ts";
import type { StepUpAction } from "./step-up.ts";

export const LAUNCH_KEY_HEADER = "x-nexus-ui-token";
export const SESSION_HEADER = "x-nexus-session";
export const STEP_UP_HEADER = "x-nexus-step-up";
export const DEVICE_HEADER = "x-nexus-device";
const PREFIX = "/api/auth/";
const MAX_BODY = 8 * 1024;
const DRAIN_CAP = 1024 * 1024;

/** The parts of node:http's IncomingMessage and ServerResponse that are used. */
export interface AuthRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  socket?: { localPort?: number; remoteAddress?: string };
  direct?: boolean;
  on(event: string, listener: (...args: never[]) => void): unknown;
}
export interface AuthResponse {
  writeHead(status: number, headers: Record<string, string | number>): unknown;
  end(body: string): unknown;
}
export interface AuthHttp {
  /**
   * Throws unless the request may be heard: from the host with the launcher's key or a live session, or from a paired
   * remote device. For anything that changes state, same origin.
   */
  access(req: AuthRequest): Access;
  /** Serves /api/auth/*. False for any other path, which is left to the caller. */
  handle(req: AuthRequest, res: AuthResponse, url: string | URL): Promise<boolean>;
  /** Throws an AuthError unless the request comes from a signed-in owner. `touch` defaults to true except for GET. */
  requireSession(req: AuthRequest, opts?: { touch?: boolean }): SessionContext;
  /**
   * As requireSession, and uses up a password confirmation for exactly this action, target and, where given, digest.
   * A refusal carries the digest and the words to show, so that the owner confirms what the server will do.
   */
  requireStepUp(req: AuthRequest, action: StepUpAction, target: string | null, what?: { digest: string; summary: readonly string[] }): SessionContext;
  /** Writes an AuthError as a reply. False if `e` is something else. */
  sendError(res: AuthResponse, e: unknown): boolean;
}

/** `device`: the paired device a remote request came from, null on the host. `keyed`: it showed the launcher's key. */
export interface Access { remote: boolean; device: string | null; keyed: boolean }

const DEFAULT_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

const digest = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
const header = (req: AuthRequest, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
};

export function createAuthHttp(auth: OwnerAuth, opts: { launchKey: string; headers?: Record<string, string>; remote?: RemoteAccess | null; registered?: () => void }): AuthHttp {
  const remote = opts.remote ?? null;
  if (typeof opts.launchKey !== "string" || opts.launchKey.length < 32) throw new NexusError("INVALID_INPUT", "the launch key must be a random value of at least 32 characters");
  const keyDigest = digest(opts.launchKey);
  const baseHeaders = { ...DEFAULT_HEADERS, ...opts.headers };

  const send = (res: AuthResponse, status: number, value: unknown, extra: Record<string, string> = {}): void => {
    const body = JSON.stringify(value);
    res.writeHead(status, { ...baseHeaders, ...extra, "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };

  const sendError = (res: AuthResponse, e: unknown): boolean => {
    if (!(e instanceof AuthError)) return false;
    const need = e.detail as { action?: string; target?: string | null; digest?: string; summary?: readonly string[] } | undefined;
    send(res, e.status, { ok: false, error: { code: e.code, message: e.message, retryAfterMs: e.retryAfterMs, action: need?.action, target: need?.target, digest: need?.digest, summary: need?.summary } },
      e.retryAfterMs === undefined ? {} : { "Retry-After": String(Math.ceil(e.retryAfterMs / 1000)) });
    return true;
  };

  const deviceHeader = (req: AuthRequest): string | null => auth.deviceOf(header(req, DEVICE_HEADER));
  const liveSession = (req: AuthRequest, device: string | null): boolean => {
    try { auth.session(header(req, SESSION_HEADER), { touch: false, device }); return true; }
    catch (e) { if (e instanceof AuthError) return false; throw e; }
  };

  /**
   * A known name of this server (DNS rebinding), the launcher's key or a session on the host and a paired device from
   * elsewhere, and for anything that changes state, same origin. `open`: a remote request without a device is let through,
   * for the two things it may do.
   */
  const guard = (req: AuthRequest, open = false): Access => {
    const from = classify(req, remote);
    if (!from.ok) throw new AuthError(403, from.code, from.message);
    let device: string | null = null, keyed = false;
    if (from.remote) {
      device = deviceHeader(req);
      if (device === null && !open) throw new AuthError(401, "DEVICE_REQUIRED", "this device is not paired with NEXUS; pair it with a code made on the host");
    } else {
      const key = header(req, LAUNCH_KEY_HEADER);
      keyed = key !== undefined && timingSafeEqual(digest(key), keyDigest);
      if (!keyed && !liveSession(req, null)) throw new AuthError(403, "ACCESS_KEY_REQUIRED", "open the address NEXUS printed in its terminal; it carries the access key");
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = header(req, "origin");
      if (req.headers.origin !== undefined && origin?.toLowerCase() !== from.origin) throw new AuthError(403, "ORIGIN_REFUSED", "cross-origin requests are refused");
      const site = header(req, "sec-fetch-site");
      if (site !== undefined && site !== "same-origin" && site !== "none") throw new AuthError(403, "ORIGIN_REFUSED", "cross-site requests are refused");
    }
    return { remote: from.remote, device, keyed };
  };

  const sessionOf = (req: AuthRequest, touch: boolean): SessionContext => {
    const from = classify(req, remote);
    const device = from.ok && from.remote ? deviceHeader(req) : null;
    return auth.session(header(req, SESSION_HEADER), { touch, device });
  };

  const requireSession = (req: AuthRequest, o: { touch?: boolean } = {}): SessionContext => {
    guard(req);
    return sessionOf(req, o.touch ?? (req.method !== "GET" && req.method !== "HEAD"));
  };

  /** Where a password is what is being tried: on the host only with the launcher's key, from elsewhere only from a paired device. */
  const signingIn = (req: AuthRequest): Access => {
    const a = guard(req);
    if (!a.remote && !a.keyed) throw new AuthError(403, "ACCESS_KEY_REQUIRED", "open the address NEXUS printed in its terminal; it carries the access key");
    return a;
  };
  const onHost = (req: AuthRequest): void => {
    if (guard(req).remote) throw new AuthError(403, "HOST_ONLY", "this is done on the computer NEXUS runs on");
  };

  const readJson = (req: AuthRequest): Promise<Record<string, unknown>> => new Promise((resolve, reject) => {
    const tooLarge = () => new AuthError(413, "BODY_TOO_LARGE", "request body is too large");
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
      else if (size > DRAIN_CAP) reject(tooLarge());
    });
    req.on("error", (e: Error) => reject(e));
    req.on("end", () => {
      if (size > MAX_BODY) { reject(tooLarge()); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { parsed = null; }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) reject(new AuthError(400, "INVALID_JSON", "the body must be a JSON object"));
      else resolve(parsed as Record<string, unknown>);
    });
  });

  const issued = (i: Issued) => ({ token: i.token, expiresAt: i.session.expiresAt });
  const text = (v: unknown): string => v as string; // the service checks every value itself

  const posts: Record<string, (req: AuthRequest, body: Record<string, unknown>) => Promise<unknown>> = {
    "register": async (req, b) => { onHost(req); signingIn(req); const done = issued(await auth.register(text(b.password))); opts.registered?.(); return done; },
    "login": async (req, b) => issued(await auth.login(text(b.password), signingIn(req).device)),
    "pair-code": async (req, b) => {
      onHost(req);
      if (!remote) throw new AuthError(409, "REMOTE_OFF", "remote access is switched off; start NEXUS with --remote-url to use it");
      return { ...await auth.pairingCode(sessionOf(req, true).id, text(b.password)), address: remote.origin };
    },
    "pair": async (req, b) => {
      if (!guard(req, true).remote) throw new AuthError(409, "PAIRING_REFUSED", "pairing is for a remote device; on this computer, sign in");
      const p = await auth.pair(b.code, text(b.password), b.name);
      return { ...issued(p), deviceToken: p.deviceToken };
    },
    "revoke-device": async (req, b) => { auth.revokeDevice(sessionOf(req, true).id, b.id); return {}; },
    "logout": async (req) => { auth.logout(sessionOf(req, true).id); return {}; },
    "revoke-all": async (req) => { sessionOf(req, true); auth.revokeAll("requested by the owner"); return {}; },
    "password": async (req, b) => issued(await auth.changePassword(sessionOf(req, true).id, text(b.current), text(b.next))),
    "step-up": async (req, b) => auth.stepUp(sessionOf(req, true).id, text(b.password), b.action as StepUpAction, (b.target ?? null) as string | null, (b.digest ?? null) as string | null),
    "activity": async (req) => ({ expiresAt: sessionOf(req, true).expiresAt }),
  };

  const status = (req: AuthRequest) => {
    const from = guard(req, true);
    let expiresAt: number | null = null;
    try { expiresAt = sessionOf(req, false).expiresAt; } catch (e) { if (!(e instanceof AuthError)) throw e; }
    const unpaired = from.remote && from.device === null;
    return {
      registered: auth.registered(), signedIn: expiresAt !== null, lockedForMs: unpaired ? 0 : auth.lockedForMs(), passwordMin: PASSWORD_MIN,
      idleDays: (from.remote ? REMOTE_IDLE_MS : LOCAL_IDLE_MS) / 86_400_000, expiresAt,
      remote: from.remote, paired: from.remote && from.device !== null, remoteAddress: from.remote ? null : remote?.origin ?? null,
    };
  };

  const gets: Record<string, (req: AuthRequest) => unknown> = {
    "status": status,
    "security": (req) => auth.overview(sessionOf(req, false).id),
  };

  return {
    access: (req) => guard(req),
    requireSession,
    sendError,
    requireStepUp: (req, action, target, what) => {
      const session = requireSession(req);
      try {
        return auth.consumeStepUp(session, header(req, STEP_UP_HEADER), action, target, what?.digest ?? null);
      } catch (e) {
        if (e instanceof AuthError && e.code === "STEP_UP_REQUIRED" && what) e.detail = { action, target, digest: what.digest, summary: what.summary };
        throw e;
      }
    },
    handle: async (req, res, url) => {
      const path = typeof url === "string" ? url.split("?")[0]! : url.pathname;
      if (!path.startsWith(PREFIX)) return false;
      const name = path.slice(PREFIX.length);
      try {
        // Each of these says itself who may ask it; what a remote request without a paired device may reach is named here.
        guard(req, name === "status" || name === "pair");
        const post = Object.hasOwn(posts, name) ? posts[name] : undefined;
        const get = Object.hasOwn(gets, name) ? gets[name] : undefined;
        if (!post && !get) throw new AuthError(404, "NOT_FOUND", "not found");
        if (req.method !== (post ? "POST" : "GET")) throw new AuthError(405, "METHOD_NOT_ALLOWED", post ? "use POST" : "use GET");
        if (!post) { send(res, 200, { ok: true, result: get!(req) }); return true; }
        const type = (header(req, "content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        if (type !== "application/json") throw new AuthError(415, "UNSUPPORTED_MEDIA_TYPE", "application/json is required");
        send(res, 200, { ok: true, result: await post(req, await readJson(req)) });
      } catch (e) {
        if (!sendError(res, e)) send(res, 500, { ok: false, error: { code: "INTERNAL", message: "internal error" } });
      }
      return true;
    },
  };
}
