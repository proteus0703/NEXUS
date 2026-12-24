// app.js as it is, in the fake DOM: what a test of the page itself needs to start it. No layout and no styles.
import { installFakeDom, FakeElement } from "../../testkit/fakedom.ts";
import { createChannels, openIdentity, SEALED_HEADER } from "../../src/auth/channel.ts";

type Init = { method?: string; headers?: Record<string, string>; body?: string };
type Answer = { status?: number; headers?: { get(name: string): string | null }; json?: () => Promise<unknown> };

/**
 * NEXUS's end of the page's sealed channel (the real one) in front of a test's own forwarding, so that the test goes on
 * seeing the requests as the page made them.
 */
function sealedServer(channels: ReturnType<typeof createChannels>, send: (path: string, init: Init) => Promise<unknown>) {
  return async (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown }): Promise<unknown> => {
    const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
    if (path === "/api/channel") return json({ ok: true, result: channels.start((JSON.parse(String(init.body)) as { pub: string }).pub, "http://nexus.invalid") });
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    if (headers[SEALED_HEADER] === undefined) return send(path, init as Init);
    let status = 200, head: Record<string, string> = {}, body = Buffer.alloc(0);
    const res = { writeHead: (s: number, h: Record<string, string | number>) => { status = s; head = Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v)])); }, end: (b?: string | Buffer) => { body = Buffer.from(b ?? ""); } };
    const sealed = {
      method: init.method, url: path, headers,
      on(event: string, given: (...args: never[]) => void) { const listener = given as (chunk?: Buffer) => void; if (event === "data" && init.body) queueMicrotask(() => listener(Buffer.from(init.body as Uint8Array))); if (event === "end") queueMicrotask(() => listener()); },
    };
    const opened = await channels.unseal(sealed, res, "http://nexus.invalid", () => true);
    if (!opened) return json({ ok: false, error: { code: "CHANNEL_UNKNOWN" } }, 409);
    const chunks: Buffer[] = [];
    opened.on("data", (c: Buffer) => { chunks.push(c); });
    await new Promise<void>((done) => { opened.on("end", () => done()); });
    const answer = (await send(path, { method: init.method, headers: opened.headers as Record<string, string>, ...(chunks.length ? { body: Buffer.concat(chunks).toString("utf8") } : {}) })) as Answer;
    res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(await answer.json!()));
    return new Response(body, { status, headers: head });
  };
}

/** What app.js asks of a page beyond what the fake DOM records: enough to start, and nothing that draws. */
export function installPage(html: string, key: string, send: (path: string, init: Init) => Promise<unknown>): Map<string, FakeElement> {
  installFakeDom();
  // A key alone: the harness stands in for NEXUS's end of the channel, with an identity of its own. A key that comes with an
  // identity is used as given, and what the page sends goes to `send` as it is.
  const whole = key.includes("&id=");
  const channels = whole ? null : createChannels(openIdentity(undefined));
  const byId = new Map<string, FakeElement>();
  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*?\sid="([^"]+)"/g)) byId.set(m[2]!, Object.assign(new FakeElement(m[1]!), { id: m[2]! }));
  const list = { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false };
  Object.assign(FakeElement.prototype, {
    querySelector: () => null, querySelectorAll: () => [], contains: () => false, closest: () => null, matches: () => false, focus: () => {}, blur: () => {}, select: () => {},
    insertBefore: () => {}, prepend: () => {}, remove: () => {}, removeAttribute(this: FakeElement, name: string) { this.attributes.delete(name); }, removeEventListener: () => {},
    scrollIntoView: () => {}, hidePopover: () => {}, showPopover: () => {}, getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 }),
    showModal(this: FakeElement) { this.open = true; }, close(this: FakeElement) { this.open = false; this.dispatch("close"); },
    classList: list, style: { setProperty: () => {}, removeProperty: () => {} }, dataset: {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, isConnected: true, files: [],
  });
  const nothing = () => {};
  const media = () => ({ matches: false, addEventListener: nothing, removeEventListener: nothing });
  const store = () => ({ getItem: () => null, setItem: nothing, removeItem: nothing });
  const location = { hash: `#key=${key}${channels ? `&id=${channels.pin}` : ""}`, pathname: "/", search: "", origin: "http://nexus.invalid", reload: nothing };
  const history = { state: null, replaceState: nothing };
  Object.assign(document, {
    getElementById: (id: string) => byId.get(id) ?? null, querySelector: () => null, querySelectorAll: () => [], addEventListener: nothing, removeEventListener: nothing,
    body: new FakeElement("body"), head: new FakeElement("head"), documentElement: new FakeElement("html"), activeElement: null, hidden: false, title: "",
  });
  const window = { location, history, document, localStorage: store(), sessionStorage: store(), setTimeout: () => 0, clearTimeout: nothing, addEventListener: nothing };
  for (const [name, value] of Object.entries({
    window, location, history, matchMedia: media, localStorage: window.localStorage, sessionStorage: window.sessionStorage, addEventListener: nothing, removeEventListener: nothing,
    getComputedStyle: () => ({ visibility: "visible", getPropertyValue: () => "" }), requestAnimationFrame: nothing, Element: FakeElement, fetch: channels ? sealedServer(channels, send) : send,
    setInterval: () => 0, setTimeout: () => 0,
  })) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  return byId;
}

