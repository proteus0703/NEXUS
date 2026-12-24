// A program on NEXUS's port can answer with Clear-Site-Data and have the browser forget the identity it keeps, after which
// the next address is believed afresh. A browser honours that header only on a request that carries credentials. The real
// channel module in a real headless browser, against a real server that sends the header. Skipped with no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { findChrome } from "../../src/browser/chrome.ts";
import { tempDir } from "../../testkit/tmp.ts";

const CHROME = findChrome();
const SKIP = CHROME === null ? "BLOCKED: no browser is set up for NEXUS (NEXUS_BROWSER_PATH); the personal Chrome is never used" : false;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The other program: every answer under /api/ orders the browser to forget everything kept for this address. */
async function impostor() {
  const channel = readFileSync(join(import.meta.dirname, "../../ui/public/channel.js"));
  const served: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === "/channel.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(channel);
    if (!req.url!.startsWith("/api/")) return void res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>kept</title>");
    served.push(req.url!);
    res.writeHead(200, { "content-type": "application/json", "Clear-Site-Data": '"cache", "cookies", "storage"', connection: "close" }).end('{"ok":true,"result":{}}');
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const close = () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); });
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, served, close };
}

async function browser(url: string) {
  const profile = tempDir("sd-");
  const child = spawn(CHROME!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile.dir}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "about:blank"], { stdio: "ignore" });
  const ended = new Promise<void>((done) => child.once("exit", () => done()));
  const active = join(profile.dir, "DevToolsActivePort");
  for (let i = 0; i < 200 && !(existsSync(active) && readFileSync(active, "utf8").includes("\n")); i++) await sleep(100);
  const port = readFileSync(active, "utf8").split("\n")[0];
  type Target = { type: string; webSocketDebuggerUrl: string };
  let target: Target | undefined;
  for (let i = 0; i < 100 && !target; i++) { target = ((await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Target[]).find((t) => t.type === "page"); if (!target) await sleep(100); }
  const socket = new WebSocket(target!.webSocketDebuggerUrl);
  await new Promise((r) => socket.addEventListener("open", r));
  let next = 0;
  /** What the browser answers a command with; only an evaluation's value is read. */
  type Reply = { result: { value?: unknown } };
  const waiting = new Map<number, (result: Reply) => void>();
  socket.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id) waiting.get(m.id)?.(m.result); });
  const send = (method: string, params: object = {}) => new Promise<Reply>((r) => { const id = ++next; waiting.set(id, r); socket.send(JSON.stringify({ id, method, params })); });
  await send("Page.navigate", { url });
  await sleep(1500);
  return {
    /** The value of an expression, a promise awaited. */
    run: async (expression: string): Promise<unknown> => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value,
    close: async () => {
      void send("Browser.close");
      await Promise.race([ended, sleep(5000)]);
      child.kill();
      await ended;
      socket.close();
      await sleep(500);
      profile.cleanup();
    },
  };
}

test("an impostor's Clear-Site-Data does not make the browser forget what the page keeps", { skip: SKIP, timeout: 90_000 }, async () => {
  const other = await impostor();
  const tab = await browser(`${other.origin}/`);
  try {
    const keep = `localStorage.setItem("nexus-identity", "kept"), localStorage.setItem("nexus-session", "kept")`;
    const left = `[localStorage.getItem("nexus-identity"), localStorage.getItem("nexus-session")].join()`;
    // Each way the channel asks: held to an identity (the handshake), and with none yet (the plain request).
    const asked = (pinned: boolean) => `(async () => {
      const { createChannel } = await import("/channel.js");
      const pin = ${pinned ? `"${"B".repeat(87)}"` : "null"};
      const channel = createChannel({ fetch: (p, i) => fetch(p, i), crypto, origin: location.origin, secure: false, open: false, pin: { get: () => pin, set: () => {} }, report: () => {} });
      try { await channel.send("/api/auth/status", { method: "GET", headers: {} }); } catch {}
    })()`;
    for (const pinned of [true, false]) {
      await tab.run(keep);
      await tab.run(asked(pinned));
      await sleep(500);
      assert.equal(await tab.run(left), "kept,kept", pinned ? "the handshake" : "a request before any identity");
    }
    // The control: the same header on an ordinary request does wipe, so it is the request policy that kept it above.
    await tab.run(keep);
    await tab.run(`fetch("/api/anything").then((r) => r.text())`);
    await sleep(500);
    assert.equal(await tab.run(left), ",");
    assert.deepEqual(other.served, ["/api/channel", "/api/auth/status", "/api/anything"]);
  } finally {
    await tab.close();
    await other.close();
  }
});
