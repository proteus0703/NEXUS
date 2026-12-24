/**
 * What lets a page send its sign-in only to the NEXUS it belongs to (ui/public/channel.js is the other half).
 *
 * A program that takes NEXUS's port while a tab is open would be sent the tab's session, key or device token. So the page
 * sends them, and every body, only sealed to a P-256 key of this installation, whose public half it learned from the address
 * NEXUS printed (from another computer: over HTTPS, the first time) and keeps. The key outlasts restarts. Only its holder
 * can derive the keys of a channel, so only it can open a request or answer it; the address the server is serving is part of
 * the derivation, so what another NEXUS or port answers is not taken. Answers are sealed too: what passes them on, such as a
 * program that took the same port on another loopback address, reads no new session or device token.
 *
 * Starting a channel needs no sign-in, so it stores nothing: the channel's name carries what its keys are derived from,
 * signed with a key of this run. Nothing anyone starts can push another's channel out. What is remembered is each request
 * taken, so that none is taken twice: those made with a credential apart from the others, so that nobody without one can
 * use up the room. A restart, or that room running out, ends every channel; the page makes a new one.
 *
 * It keeps nothing from a program that can read the data folder, which holds the private key.
 */
import { createCipheriv, createDecipheriv, createECDH, createHmac, hkdfSync, randomBytes, timingSafeEqual, type ECDH } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SEALED_HEADER = "x-nexus-sealed";
const FILE = "server-identity.key";
const CARRIED = new Set(["x-nexus-ui-token", "x-nexus-session", "x-nexus-device", "x-nexus-step-up"]);
const MAX_SEALED = 1024 * 1024 + 4096;
/** Requests remembered: those with a credential (then every channel is ended), and those without (the oldest is forgotten). */
const MAX_TAKEN = 100_000, MAX_STRANGERS = 1024;
/** A channel's name: the page's public key, the salt, and this run's signature over them and the address. */
const POINT = 65, SALT = 32, TAG = 16;

/** The installation's key: made once, kept in the data folder. A server without one (an in-memory database) makes its own. */
export function openIdentity(dir: string | undefined): { pin: string; ecdh: ECDH } {
  const ecdh = createECDH("prime256v1");
  const file = dir === undefined ? undefined : join(dir, FILE);
  let kept: string | undefined;
  if (file) { try { kept = readFileSync(file, "utf8").trim(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } }
  if (kept !== undefined) ecdh.setPrivateKey(Buffer.from(kept, "base64url"));
  else {
    ecdh.generateKeys();
    if (file) writeFileSync(file, ecdh.getPrivateKey().toString("base64url"), { flag: "wx", mode: 0o600 });
  }
  return { pin: ecdh.getPublicKey().toString("base64url"), ecdh };
}

/** What is used of node:http's request and response; this module does not import it. */
export interface SealedRequest {
  method?: string; url?: string; headers: Record<string, string | string[] | undefined>; socket?: unknown; direct?: boolean;
  on(event: string, listener: (...args: never[]) => void): unknown;
}
export interface SealedResponse {
  writeHead(status: number, headers: Record<string, string | number>): unknown;
  end(body?: string | Buffer): unknown;
}
/** The request as it was before the page sealed it, to be read as the one that arrived would have been. */
export interface Unsealed extends SealedRequest { destroy(): void }

export interface Channels {
  /** Public: the installation's key, and the start of a channel from the page's own one-time key. */
  pin: string;
  start(pagePublic: string, origin: string): { channel: string; salt: string; confirm: string };
  /**
   * The request as it was before the page sealed it, and a response sealed for the page that sent it; null where the
   * channel is not one of this run's, the request was taken before, or it does not open. The response is changed in place.
   * `origin` is the address the request came to; `known` says whether what was sealed holds a credential NEXUS knows.
   */
  unseal(req: SealedRequest, res: SealedResponse, origin: string, known: (headers: SealedRequest["headers"]) => boolean): Promise<Unsealed | null>;
}

/** `room`: how many requests with a credential are remembered before every channel is ended. */
export function createChannels(identity: { pin: string; ecdh: ECDH }, room = MAX_TAKEN): Channels {
  let run = randomBytes(32);
  const taken = new Set<string>(), strangers = new Set<string>();
  const hmac = (key: Buffer, ...parts: Array<string | Buffer>): Buffer => { const h = createHmac("sha256", key); for (const p of parts) h.update(p); return h.digest(); };
  const signed = (pub: Buffer, salt: Buffer, origin: string): Buffer => hmac(run, pub, salt, origin).subarray(0, TAG);
  /** Request key, confirmation key, answer key. Throws on what is not a point. */
  const keysOf = (pub: Buffer, salt: Buffer, origin: string): [Buffer, Buffer, Buffer] => {
    const keys = Buffer.from(hkdfSync("sha256", identity.ecdh.computeSecret(pub), salt, `nexus-channel-1\n${origin}`, 96));
    return [keys.subarray(0, 32), keys.subarray(32, 64), keys.subarray(64)];
  };

  const read = (req: SealedRequest): Promise<Buffer | null> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => { size += c.length; if (size <= MAX_SEALED) chunks.push(c); });
    req.on("end", () => resolve(size > MAX_SEALED ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });

  return {
    pin: identity.pin,
    start: (pagePublic, origin) => {
      const pub = Buffer.from(pagePublic, "base64url");
      if (pub.length !== POINT) throw new Error("not a public key");
      const salt = randomBytes(SALT);
      const [, mac] = keysOf(pub, salt, origin);
      const id = Buffer.concat([pub, salt, signed(pub, salt, origin)]).toString("base64url");
      return { channel: id, salt: salt.toString("base64url"), confirm: hmac(mac, `confirm\n${id}`).toString("base64url") };
    },
    unseal: async (req, res, origin, known) => {
      const [id = "", inHeader] = String(req.headers[SEALED_HEADER]).split(".");
      const body = req.method === "POST" ? await read(req) : null;
      const sealed = req.method === "POST" ? body : Buffer.from(inHeader ?? "", "base64url");
      const name = Buffer.from(id, "base64url");
      if (!sealed || sealed.length < 28 || name.length !== POINT + SALT + TAG) return null;
      const pub = name.subarray(0, POINT), salt = name.subarray(POINT, POINT + SALT);
      if (!timingSafeEqual(name.subarray(POINT + SALT), signed(pub, salt, origin))) return null;
      const iv = sealed.subarray(0, 12);
      const ivText = iv.toString("base64url");
      let plain: Buffer, back: Buffer;
      try {
        const [enc, , answer] = keysOf(pub, salt, origin);
        back = answer;
        const open = createDecipheriv("aes-256-gcm", enc, iv);
        open.setAAD(Buffer.from(`${req.method}\n${req.url}`));
        open.setAuthTag(sealed.subarray(sealed.length - 16));
        plain = Buffer.concat([open.update(sealed.subarray(12, sealed.length - 16)), open.final()]);
      } catch { return null; }

      const end = plain.indexOf(10);
      const carried = JSON.parse(plain.subarray(0, end).toString("utf8")) as Record<string, string>;
      const headers = { ...req.headers };
      for (const n of CARRIED) delete headers[n]; // only what was sealed counts
      delete headers[SEALED_HEADER];
      for (const [n, value] of Object.entries(carried)) if (CARRIED.has(n)) headers[n] = value;

      // Nothing here waits: a request is found not taken and marked taken at once.
      const once = `${salt.toString("base64url")}.${ivText}`;
      if (taken.has(once) || strangers.has(once)) return null;
      if (known(headers)) {
        if (taken.size >= room) { run = randomBytes(32); taken.clear(); strangers.clear(); return null; }
        taken.add(once);
      } else {
        strangers.add(once);
        if (strangers.size > MAX_STRANGERS) strangers.delete(strangers.values().next().value!);
      }
      const rest = plain.subarray(end + 1);
      if (req.method === "POST") headers["content-length"] = String(rest.length);

      const writeHead = res.writeHead.bind(res), finish = res.end.bind(res);
      let status = 200, out: Record<string, string | number> = {};
      res.writeHead = (s, h) => { status = s; out = h; return res; };
      res.end = (chunk) => {
        const nonce = randomBytes(12);
        const seal = createCipheriv("aes-256-gcm", back, nonce);
        seal.setAAD(Buffer.from(`response\n${ivText}\n${status}`));
        const bytes = Buffer.concat([nonce, seal.update(chunk === undefined ? Buffer.alloc(0) : Buffer.from(chunk)), seal.final(), seal.getAuthTag()]);
        writeHead(status, { ...out, "Content-Length": bytes.length });
        return finish(bytes);
      };

      const opened: Unsealed = {
        headers, method: req.method, url: req.url, socket: req.socket, direct: req.direct,
        // Listeners are added in the order data, end, so this delivers them in that order.
        on: (event, given) => {
          const listener = given as (chunk?: Buffer) => void;
          if (event === "data" && rest.length) queueMicrotask(() => listener(rest));
          if (event === "end") queueMicrotask(() => listener());
          return opened;
        },
        destroy: () => {},
      };
      return opened;
    },
  };
}
