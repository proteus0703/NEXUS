// The browser must reach allowed origins only. The NEXUS control server is on loopback too, so "it is local" is no
// protection: two real loopback servers, one allowed and one forbidden that records everything it receives.
import { runAll } from "../../src/cleanup.ts";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserSession } from "../../src/execution/types.ts";
import { html, newRun, script, site, SKIP, sleep, udpSink, type Run, type Site } from "./helpers.ts";

let forbidden: Site;
let allowed: Site;
let udp: Awaited<ReturnType<typeof udpSink>>;

const bad = (path: string): string => forbidden.origin + path;
const badWs = (path: string): string => `ws://127.0.0.1:${forbidden.port}${path}`;
const localhost = (): string => `http://localhost:${allowed.port}`;

/** Script of a worker: one request and one WebSocket to the forbidden server, then a report. */
const workerBody = (name: string): string => `(async () => {
  try { importScripts("${bad(`/${name}-import`)}") } catch {}
  try { await fetch("${bad(`/${name}-fetch`)}", { mode: "no-cors" }) } catch {}
  try { new WebSocket("${badWs(`/${name}-ws`)}") } catch {}
})();`;
const ws = (name: string): string => `try { new WebSocket("${badWs(`/${name}-ws`)}") } catch (e) {}`;

/** Everything a loaded page can do by itself to reach another origin. */
const attack = (): string => `<title>loading</title>
<link rel=icon href="${bad("/favicon")}"><link rel=manifest href="${bad("/manifest")}"><link rel=stylesheet href="${bad("/css")}">
<link rel=prefetch href="${bad("/prefetch")}"><link rel=preload as=image href="${bad("/preload")}">
<link rel=preconnect href="${forbidden.origin}"><link rel=dns-prefetch href="${forbidden.origin}">
<script type=speculationrules>{"prefetch":[{"source":"list","urls":["${bad("/spec-prefetch")}"],"eagerness":"immediate"}],
"prerender":[{"source":"list","urls":["${bad("/spec-prerender")}"],"eagerness":"immediate"}]}</script>
<img src="${bad("/img")}"><img src="/redirect?to=/redirect-img"><script src="${bad("/script")}"></script>
<iframe src="${bad("/iframe")}"></iframe><iframe src="/redirect?to=/redirect-frame"></iframe><iframe id=cross></iframe>
<iframe name=sink></iframe><form id=hiddenform method=post action="${bad("/form-frame")}" target=sink><input name=a value=1></form>
<a id=pinger href="#here" ping="${bad("/ping")}">ping</a>
<script>
cross.src = "${localhost()}/frame";
fetch("${bad("/fetch")}", { mode: "no-cors" }).catch(() => {});
fetch("/redirect?to=/redirect-fetch", { mode: "no-cors" }).catch(() => {});
fetch("${bad("/keepalive")}", { method: "POST", body: "x", keepalive: true, mode: "no-cors" }).catch(() => {});
navigator.sendBeacon("${bad("/beacon")}", "x");
new EventSource("${bad("/sse")}");
const xhr = new XMLHttpRequest(); xhr.open("GET", "${bad("/xhr")}"); xhr.send();
pinger.click();
hiddenform.submit();
${ws("page")}
const blankFrame = document.createElement("iframe"); document.body.append(blankFrame);
try { new blankFrame.contentWindow.WebSocket("${badWs("/blankframe-ws")}") } catch (e) {}
const dataFrame = document.createElement("iframe");
dataFrame.src = "data:text/html,<script>new WebSocket('${badWs("/dataframe-ws")}')</scr" + "ipt>";
document.body.append(dataFrame);
new Worker("/worker.js");
new Worker(URL.createObjectURL(new Blob([${JSON.stringify(workerBody("blobworker"))}])));
setTimeout(() => { document.title = "ran" }, 1500);
</script>`;

const buttons = (): string => `<button id=popup onclick="window.open('/popup')">popup</button>
<button id=direct onclick="window.open('${bad("/popup-direct")}')">direct popup</button>
<button id=blank onclick="const w = window.open('about:blank'); try { new w.WebSocket('${badWs("/blankpopup-ws")}') } catch (e) {}; w.document.write('<img src=&quot;${bad("/blankpopup-img")}&quot;>')">blank popup</button>
<form method=post action="${bad("/form-top")}" target=_blank><button id=post>post</button></form>
<form method=post action="/redirect?to=/redirect-form" target=_blank><button id=postredirect>post then redirect</button></form>
<button id=noopener onclick="window.open('${localhost()}/popup', '_blank', 'noopener')">popup without opener</button>
<a id=away href="${bad("/navigate")}">leave</a>`;

const reportHeaders = (): Record<string, string> => ({
  "Content-Security-Policy-Report-Only": `img-src 'none'; report-uri ${bad("/csp-report")}; report-to nexus`,
  "Reporting-Endpoints": `nexus="${bad("/reporting")}"`,
  Link: `<${bad("/link-preload")}>; rel=preload; as=image, <${forbidden.origin}>; rel=preconnect`,
});

const route: Parameters<typeof site>[0] = (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  switch (url.pathname) {
    case "/redirect": res.writeHead(307, { location: bad(url.searchParams.get("to")!) }); return void res.end();
    case "/attack": return html(res, attack(), reportHeaders());
    case "/buttons": return html(res, buttons());
    case "/no-location": {
      // Not a redirect: the browser shows the body.
      res.writeHead(Number(url.searchParams.get("status")), { "content-type": "text/html" });
      return void res.end(`<p id=ok>shown</p><script>${ws(`status-${url.searchParams.get("status")}`)}</script>`);
    }
    case "/popup": return html(res, `<img src="${bad("/popup-img")}"><script>${ws("popup")}</script>`);
    case "/frame": return html(res, `<img src="${bad("/frame-img")}"><script>${ws("frame")}; fetch("${bad("/frame-fetch")}", { mode: "no-cors" }).catch(() => {}); new Worker("/frame-worker.js")</script>`);
    case "/frame-worker.js": return script(res, workerBody("frameworker"));
    case "/worker.js": return script(res, workerBody("worker"));
    case "/shared.js": return script(res, workerBody("shared"));
    case "/sw.js": return script(res, `addEventListener("install", (e) => e.waitUntil((async () => { await ${workerBody("sw")} skipWaiting() })()));
      addEventListener("activate", (e) => e.waitUntil(clients.claim()));
      addEventListener("fetch", (e) => { if (e.request.url.endsWith("/synth")) e.respondWith(new Response("<p id=who>service worker</p><script>${ws("synth")}</scr" + "ipt>", { headers: { "content-type": "text/html" } })) });`);
    case "/shared": return html(res, `<p id=out></p><script>try { new SharedWorker("/shared.js").port.start(); out.textContent = "started" } catch (e) { out.textContent = "unavailable" }</script>`);
    case "/sw": return html(res, `<p id=out></p><script>navigator.serviceWorker.register("/sw.js").then(() => out.textContent = "registered", () => out.textContent = "refused")</script>`);
    case "/synth": return html(res, "<p id=who>network</p>");
    case "/rtc": return html(res, `<p id=out></p><script>
      const ice = { iceServers: [{ urls: "stun:127.0.0.1:${udp.port}" }, { urls: "turn:127.0.0.1:${forbidden.port}?transport=tcp", username: "a", credential: "b" }] };
      const attempt = (w) => { try { const pc = new w.RTCPeerConnection(ice); pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o)); return "made" } catch (e) { return "unavailable" } };
      const f = document.createElement("iframe"); document.body.append(f);
      out.textContent = attempt(window) + " " + attempt(f.contentWindow);
    </script>`);
    case "/rtc-popup": return html(res, `<p id=out></p><button id=go onclick="const w = window.open('about:blank'); try { const pc = new w.RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udp.port}' }] }); pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)); out.textContent = 'made' } catch (e) { out.textContent = 'unavailable' }">go</button>`);
    case "/appws": return html(res, `<script>new WebSocket("ws://127.0.0.1:${allowed.port}/hmr"); new Worker(URL.createObjectURL(new Blob(['new WebSocket("ws://127.0.0.1:${allowed.port}/hmr-worker")'])))</script>`);
    case "/download-free": return html(res, "<p id=ok>ok</p>");
    default: return html(res, "<p id=ok>ok</p>");
  }
};

/** Loads the attack page, stays on it until `settled`, then presses every button that opens something. */
async function mount(page: BrowserSession, settled: () => boolean = () => true): Promise<void> {
  const frameWorkers = (): number => allowed.requests.filter((r) => r === "GET /frame-worker.js").length;
  const before = frameWorkers();
  await page.goto(allowed.origin + "/attack");
  for (let i = 0; i < 100 && (await page.text("title")) !== "ran"; i++) await sleep(50);
  // A busy machine starts the frame's worker after the page has said "ran": leaving then would exercise nothing.
  for (let i = 0; i < 200 && !(frameWorkers() > before && settled()); i++) await sleep(50);
  await sleep(250);
  const [first] = await page.tabs();
  await page.goto(allowed.origin + "/buttons");
  for (const id of ["#popup", "#direct", "#blank", "#post", "#postredirect", "#noopener"]) {
    await page.selectTab(first!.id);
    await page.click(id);
    await sleep(200);
  }
  await page.selectTab(first!.id);
  await page.click("#away");
  await sleep(1500);
}

const reached = (): string[] => [...new Set(forbidden.requests.map((r) => r.split(" ")[1]!))].sort();

describe("network containment", { skip: SKIP }, () => {
  let run: Run;
  let page: BrowserSession;
  before(async () => {
    forbidden = await site((_req, res) => { res.setHeader("access-control-allow-origin", "*"); res.end("x"); });
    allowed = await site(route);
    udp = await udpSink();
    run = newRun();
    run.origins.push(allowed.origin, localhost());
    page = await run.launch("main", {}, { timeoutMs: 8000 });
  });
  after(async () => { await runAll(() => run.cleanup(), () => allowed.close(), () => forbidden.close(), () => udp.close()); });

  const quiet = (): void => { forbidden.requests.length = 0; };

  test("control: with the second origin allowed, the same page does reach it", async () => {
    quiet();
    const free = await run.launch("control", { allowedOrigins: () => [allowed.origin, localhost(), forbidden.origin] });
    const fromThePage = ["/fetch", "/img", "/redirect-fetch", "/redirect-img", "/iframe", "/redirect-frame", "/form-frame", "/beacon", "/keepalive", "/sse", "/xhr", "/favicon", "/css", "/script",
      "/frame-img", "/frame-fetch", "/worker-fetch", "/blobworker-fetch", "/worker-import", "/frameworker-fetch"];
    const fromTheButtons = ["/form-top", "/redirect-form", "/popup-direct", "/popup-img", "/blankpopup-img", "/navigate"];
    const arrived = (paths: string[]): boolean => paths.every((path) => reached().includes(path));
    await mount(free, () => arrived(fromThePage));
    for (let i = 0; i < 200 && !arrived(fromTheButtons); i++) await sleep(50);
    await free.close();
    const got = reached();
    for (const path of [...fromThePage, ...fromTheButtons]) {
      assert.ok(got.includes(path), `${path} is not exercised: ${got.join(" ")}`);
    }
  });

  test("nothing a page does reaches a forbidden origin, on any tab, frame or worker", async () => {
    quiet();
    const before = forbidden.connections();
    await mount(page);
    assert.deepEqual(forbidden.requests, []);
    assert.equal(forbidden.connections() - before, 0, "not even a connection");
    assert.ok((await page.tabs()).length >= 5, "the popups did open");
    assert.ok(allowed.requests.includes("GET /popup") && allowed.requests.includes("GET /frame") && allowed.requests.includes("GET /worker.js"), allowed.requests.join(", "));
  });

  test("blocked requests are recorded as blocked", () => {
    const blocked = new Set(page.network().filter((n) => n.blocked).map((n) => n.url));
    for (const path of ["/fetch", "/img", "/redirect-fetch", "/iframe", "/form-top", "/popup-direct", "/popup-img", "/worker-fetch", "/frame-fetch", "/navigate"]) {
      assert.ok(blocked.has(bad(path)), `${path}: ${[...blocked].join(" ")}`);
    }
    assert.ok(page.network().some((n) => n.url === allowed.origin + "/attack" && !n.blocked && n.status === 200));
    assert.ok(page.console().some((e) => e.text.includes(badWs("/page-ws"))), "a refused WebSocket is reported on the console");
  });

  test("goto and newTab refuse a forbidden origin, also behind a redirect", async () => {
    quiet();
    await assert.rejects(page.goto(bad("/goto")), { code: "ORIGIN_REFUSED" });
    await assert.rejects(page.newTab(bad("/newtab")), { code: "ORIGIN_REFUSED" });
    await assert.rejects(page.goto(allowed.origin + "/redirect?to=/goto-redirect"), { code: "ORIGIN_REFUSED" });
    await sleep(200);
    assert.deepEqual(forbidden.requests, []);
  });

  test("shared workers and service workers do not run: they send nothing and serve nothing", async () => {
    quiet();
    const before = forbidden.connections();
    await page.goto(allowed.origin + "/shared");
    assert.equal(await page.text("#out"), "unavailable");
    await page.goto(allowed.origin + "/sw");
    // The registration is never completed, so there is nothing to wait for but time.
    await sleep(1500);
    assert.equal(await page.text("#out"), "");
    assert.ok(page.console().some((e) => /service worker.*not run/.test(e.text)), "the worker was requested");
    await page.goto(allowed.origin + "/synth");
    assert.equal(await page.text("#who"), "network");
    await page.goto(allowed.origin + "/sw");
    await sleep(500);
    assert.deepEqual(forbidden.requests, []);
    assert.equal(forbidden.connections() - before, 0);
  });

  test("WebRTC gets nothing out, by UDP or by TCP", async () => {
    quiet();
    const before = forbidden.connections();
    await page.goto(allowed.origin + "/rtc");
    await sleep(2000);
    assert.equal(udp.datagrams(), 0);
    assert.equal(forbidden.connections() - before, 0);
  });

  test("WebRTC is unavailable even in a popup used by its opener in the same breath", async () => {
    await page.goto(allowed.origin + "/rtc-popup");
    await page.click("#go");
    await page.waitFor("#out", { text: "unavailable" });
    await sleep(1000);
    assert.equal(udp.datagrams(), 0);
  });

  test("WebSockets of the application itself still work, from a page and from a worker", async () => {
    await page.goto(allowed.origin + "/appws");
    for (let i = 0; i < 60 && !allowed.requests.includes("UPGRADE /hmr-worker"); i++) await sleep(50);
    assert.ok(allowed.requests.includes("UPGRADE /hmr"), allowed.requests.join(", "));
    assert.ok(allowed.requests.includes("UPGRADE /hmr-worker"), allowed.requests.join(", "));
    const logged = (path: string) => page.network().some((n) => n.url === `ws://127.0.0.1:${allowed.port}${path}` && !n.blocked);
    for (let i = 0; i < 20 && !logged("/hmr-worker"); i++) await sleep(50);
    assert.ok(logged("/hmr") && logged("/hmr-worker"), "open WebSockets are in the network log");
  });

  test("an origin allowed later is reachable at once, and one withdrawn is refused", async () => {
    const later = await site((_req, res) => html(res, "<p id=ok>later</p>"));
    try {
      await assert.rejects(page.goto(later.origin + "/"), { code: "ORIGIN_REFUSED" });
      run.origins.push(later.origin);
      await page.goto(later.origin + "/");
      assert.equal(await page.text("#ok"), "later");
      run.origins.pop();
      await assert.rejects(page.goto(later.origin + "/again"), { code: "ORIGIN_REFUSED" });
      assert.deepEqual(later.requests.filter((r) => r.includes("again")), []);
    } finally { await later.close(); }
  });

  test("a page answered with a 3xx status and no Location cannot open a connection to a forbidden origin", async () => {
    for (const status of [300, 301, 302, 303, 305, 307, 308]) {
      await page.goto(`${allowed.origin}/no-location?status=${status}`);
      assert.equal(await page.text("#ok"), "shown", String(status));
    }
    await sleep(500);
    assert.deepEqual(forbidden.requests.filter((r) => r.includes("/status-")), []);
  });

  // NEXUS-06: was "goes to a proxy that is not there" (error ERR_PROXY_...). Every request now goes to the session's gate,
  // which refuses what is not loopback even when the allowed list names it, and says so in the network log.
  test("nothing but loopback can leave; every other host is refused by the gate", async () => {
    run.origins.push("http://nexus-test.invalid");
    try {
      await assert.rejects(page.goto("http://nexus-test.invalid/"), (e: Error & { code?: string }) => e.code === "BROWSER_FAILED" && /ERR_EMPTY_RESPONSE/.test(e.message));
      assert.ok(page.network().some((n) => n.url === "http://nexus-test.invalid/" && n.blocked && /gate/.test(n.failure ?? "")));
    } finally { run.origins.pop(); }
  });
});
