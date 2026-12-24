// @ts-check
// The one way the page sends its sign-in: sealed to the NEXUS it belongs to (src/auth/channel.ts is the other half).
//
// A program that takes NEXUS's port while this tab is open answers at the same address. So the access key, the session, the
// device token and every body are sent only encrypted to the installation's public key, which this browser learned from the
// address NEXUS printed (over HTTPS: the first time) and keeps, and an answer counts only if it opens with the same
// channel's key: it is sealed too, so that nothing on the way reads a new sign-in out of it. An identity is kept once the
// NEXUS answering has shown it holds it. What cannot be established is not sent. Nothing that changes anything is ever sent a second time.

/** Headers that are the owner's to keep. */
const SECRET = ["x-nexus-ui-token", "x-nexus-session", "x-nexus-device", "x-nexus-step-up"];
const NOT_PROVEN = "Something is answering at this address that could not be shown to be your NEXUS. Nothing of your sign-in was sent to it. Do not reload this page or type a password. Check that NEXUS is running; if it is, open the address it printed in its terminal. If something else is using the port: close every tab of this address, stop that program, and only then clear this site's data in your browser. NEXUS's security guide gives the whole order.";
const NOT_KNOWN = "This browser does not yet hold your NEXUS's identity, so nothing of your sign-in was sent. Open the address NEXUS printed in its terminal once (it carries the identity); from then on this is not needed.";
const NOT_SENT = JSON.stringify({ ok: false, error: { code: "NOT_SENT", message: "NEXUS was restarted while this was being done. Nothing was sent again: look, and do it once more if it is still wanted." } });

const text = new TextEncoder();
/** @param {ArrayBuffer | Uint8Array} bytes */
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** @param {string} s */
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
/** @param {...Uint8Array} parts */
const join = (...parts) => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
};

export class NotProven extends Error {
  /** @param {string} message */
  constructor(message) { super(message); this.identity = true; }
}

/**
 * @typedef {{ id: string, enc: CryptoKey, back: CryptoKey }} Open
 * @typedef {{ identity?: unknown, channel?: unknown, salt?: unknown, confirm?: unknown }} Offered What the server sends to start with.
 * @param {{ fetch: (path: string, init: RequestInit) => Promise<Response>, crypto: Crypto, origin: string, secure: boolean,
 *   open: boolean, pin: { get(): string | null, set(value: string): void }, report: (warning: string | null) => void }} deps
 *   `secure`: the page came over HTTPS. `open`: the key in hand was given out with the page itself, so it is no secret.
 */
export function createChannel(deps) {
  const { subtle } = deps.crypto;
  /** @type {Promise<Open | null> | null} */
  let current = null;

  /** @param {string} message @returns {never} */
  const refuse = (message) => { deps.report(message); throw new NotProven(message); };
  /**
   * The one way out. Over plain HTTP no credential of the browser's goes with a request (NEXUS uses none), so the browser
   * takes no order from the answer either: a program on the port could otherwise send Clear-Site-Data and have the kept
   * identity forgotten. Over HTTPS the certificate says who answers, and a proxy in front may need its own cookie.
   * @param {string} path @param {RequestInit} init
   */
  const ask = (path, init) => deps.fetch(path, { ...init, cache: "no-store", credentials: deps.secure ? "same-origin" : "omit" });
  /** An answer that is not the proven one asked for. A server error may be a gateway's, so it only counts as no answer. @param {Response} res @returns {never} */
  const distrust = (res) => {
    if (res.status >= 500) throw new Error("NEXUS did not answer");
    return refuse(NOT_PROVEN);
  };
  /** @param {Response} res @returns {Promise<Offered | undefined>} */
  const offered = (res) => res.json().then((v) => /** @type {{ result?: Offered } | null} */ (v)?.result, () => undefined);

  /** A channel to the pinned NEXUS; null where there is no identity to hold it to and none may be taken. @returns {Promise<Open | null>} */
  const establish = async () => {
    let pin = deps.pin.get();
    if (!pin) {
      // Over HTTPS the certificate says which computer answers, so its identity is taken the first time.
      if (!deps.secure) return null;
      const res = await ask("/api/identity", { method: "GET", headers: {} });
      const identity = (await offered(res))?.identity;
      if (typeof identity !== "string") return distrust(res);
      pin = identity;
    }
    const mine = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const res = await ask("/api/channel", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pub: b64(await subtle.exportKey("raw", mine.publicKey)) }) });
    const got = await offered(res);
    if (typeof got?.channel !== "string" || typeof got.salt !== "string" || typeof got.confirm !== "string") return distrust(res);
    let enc, back, confirmed;
    try {
      const theirs = await subtle.importKey("raw", unb64(pin), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const shared = await subtle.importKey("raw", await subtle.deriveBits({ name: "ECDH", public: theirs }, mine.privateKey, 256), "HKDF", false, ["deriveBits"]);
      const keys = new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: unb64(got.salt), info: text.encode(`nexus-channel-1\n${deps.origin}`) }, shared, 768));
      enc = await subtle.importKey("raw", keys.slice(0, 32), "AES-GCM", false, ["encrypt"]);
      const mac = await subtle.importKey("raw", keys.slice(32, 64), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
      back = await subtle.importKey("raw", keys.slice(64), "AES-GCM", false, ["decrypt"]);
      confirmed = await subtle.verify("HMAC", mac, unb64(got.confirm), text.encode(`confirm\n${got.channel}`));
    } catch { confirmed = false; }
    if (!confirmed || !enc || !back) return distrust(res);
    deps.pin.set(pin);
    return { id: got.channel, enc, back };
  };

  const channel = () => {
    current ??= establish().then((c) => { if (!c) current = null; return c; }, (e) => { current = null; throw e; });
    return current;
  };

  /**
   * @param {string} path @param {{ method?: string, headers?: Record<string, string>, body?: string }} init
   * @param {boolean} [again] @returns {Promise<Response>}
   */
  const send = async (path, init, again = false) => {
    const method = init.method ?? "GET";
    /** @type {Record<string, string>} */
    const plain = {};
    /** @type {Record<string, string>} */
    const carried = {};
    for (const [name, value] of Object.entries(init.headers ?? {})) {
      const low = name.toLowerCase();
      if (SECRET.includes(low)) { if (value) carried[low] = value; } else plain[name] = value;
    }
    const open = await channel();
    if (!open) {
      const secret = Object.keys(carried).some((n) => !(deps.open && n === "x-nexus-ui-token")) || (init.body !== undefined && !deps.open);
      if (secret) return refuse(NOT_KNOWN);
      // Nothing shows whose this answer is: it is marked, and nothing kept is given up on its word.
      return Object.assign(await ask(path, { method, headers: init.headers ?? {}, ...(init.body === undefined ? {} : { body: init.body }) }), { unproven: true });
    }
    const iv = deps.crypto.getRandomValues(new Uint8Array(12));
    const inside = text.encode(`${JSON.stringify(carried)}\n${init.body ?? ""}`);
    const sealed = join(iv, new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: text.encode(`${method}\n${path}`) }, open.enc, inside)));
    const res = await ask(path, {
      method,
      headers: { ...plain, "X-NEXUS-Sealed": method === "POST" ? open.id : `${open.id}.${b64(sealed)}` },
      ...(method === "POST" ? { body: sealed } : {}),
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const answer = bytes.length < 28 ? null : await subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: text.encode(`response\n${b64(iv)}\n${res.status}`) }, open.back, bytes.subarray(12)).catch(() => null);
    if (answer !== null) {
      deps.report(null);
      const headers = new Headers(res.headers);
      headers.delete("content-length"); // the sealed answer's
      return new Response(answer.byteLength ? answer : null, { status: res.status, headers });
    }
    if (res.status === 409 && !again) {
      // It does not know the channel: restarted, most likely. Which is only believed once a new channel is proven.
      current = null;
      let code = "";
      try { code = JSON.parse(new TextDecoder().decode(bytes))?.error?.code; } catch { /* not NEXUS's words */ }
      if (code === "CHANNEL_UNKNOWN") {
        if (!await channel()) return refuse(NOT_KNOWN);
        if (method === "GET") return send(path, init, true);
        deps.report(null);
        return new Response(NOT_SENT, { status: 409, headers: { "content-type": "application/json" } });
      }
    }
    current = null;
    return distrust(res);
  };

  return {
    send,
    /** True when what answers here now is shown to be NEXUS: before the page lets itself be loaded again from this address. */
    proven: async () => {
      current = null;
      try { return await channel() !== null; } catch { return false; }
    },
  };
}
