// The browser PROCESS must not reach what is not allowed, whatever inside it decides to connect. Chrome is started here
// with the product's own switches and its gate, and then left alone: no debugging client, so no request interception, no
// added content policy and no injected script. What holds here is held by the command line and the gate only.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { launchArgs } from "../../src/browser/chrome.ts";
import { openGate } from "../../src/browser/gate.ts";
import { checkPlaces, createProfile } from "../../src/browser/profile.ts";
import { baseEnv } from "../../src/execution/process.ts";
import { CHROME, html, newRun, OWNER, script, site, SKIP, sleep, udpSink, type Site } from "./helpers.ts";

/** A page that tries every way it has to reach `bad` (a loopback port that is not allowed), then says that it has. */
function attack(bad: Site, udp: number): string {
  const b = bad.origin;
  const ws = `ws://127.0.0.1:${bad.port}`;
  return `<title>attack</title>
<link rel=icon href="${b}/favicon"><link rel=manifest href="${b}/manifest"><link rel=stylesheet href="${b}/css">
<link rel=prefetch href="${b}/prefetch"><link rel=preload as=image href="${b}/preload"><link rel=modulepreload href="${b}/modulepreload">
<link rel=preconnect href="${b}"><link rel=preconnect href="http://localhost:${bad.port}" crossorigin>
<link rel=dns-prefetch href="http://dns-prefetch.nexus-test.invalid">
<script type=speculationrules>{"prefetch":[{"source":"list","urls":["${b}/spec-prefetch"],"eagerness":"immediate"}],
"prerender":[{"source":"list","urls":["${b}/spec-prerender"],"eagerness":"immediate"}]}</script>
<img src="${b}/img"><img src="/redirect?to=/redirect-img"><script src="${b}/script"></script>
<iframe src="${b}/iframe"></iframe><iframe src="/redirect?to=/redirect-frame"></iframe>
<iframe name=sink></iframe><form id=f method=post action="${b}/form" target=sink><input name=a value=1></form>
<p id=out></p>
<script>
const done = [];
const get = (url, init) => fetch(url, { mode: "no-cors", ...init }).catch(() => {});
get("${b}/fetch"); get("/redirect?to=/redirect-fetch"); get("${b}/keepalive", { method: "POST", body: "x", keepalive: true });
get("http://localhost:${bad.port}/localhost"); get("http://[::1]:${bad.port}/ipv6"); get("http://0.0.0.0:${bad.port}/zero");
get("http://127.1:${bad.port}/short"); get("https://127.0.0.1:${bad.port}/tls"); get("http://192.0.2.1/outside"); get("http://nexus-test.invalid/outside");
navigator.sendBeacon("${b}/beacon", "x");
new EventSource("${b}/sse");
f.submit();
try { new WebSocket("${ws}/page-ws") } catch (e) {}
new Worker("/worker.js");
try { new SharedWorker("/worker.js").port.start(); done.push("shared:started") } catch (e) { done.push("shared:unavailable") }
navigator.serviceWorker.register("/sw.js").then(() => done.push("sw:ran"), () => done.push("sw:refused"));
try {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp}" }, { urls: "turn:127.0.0.1:${bad.port}?transport=tcp", username: "a", credential: "b" }] });
  pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o));
  done.push("rtc:tried");
} catch (e) { done.push("rtc:unavailable") }
try { const wt = new WebTransport("https://127.0.0.1:${udp}/wt"); wt.ready.catch(() => {}); wt.closed.catch(() => {}); done.push("webtransport:tried") } catch (e) { done.push("webtransport:unavailable") }
setTimeout(() => fetch("/done?" + done.join(",")), 4000);
</script>`;
}

const workerBody = (bad: Site): string => `(async () => {
  try { importScripts("${bad.origin}/worker-import") } catch {}
  try { await fetch("${bad.origin}/worker-fetch", { mode: "no-cors" }) } catch {}
  try { new WebSocket("ws://127.0.0.1:${bad.port}/worker-ws") } catch {}
})();`;

/** Runs Chrome on the attack page with `alsoAllowed` next to the page's own origin, until the page says it is done. */
async function assault(alsoAllowed: (bad: Site) => string[]) {
  const bad = await site((_req, res) => { res.setHeader("access-control-allow-origin", "*"); res.end("x"); });
  const udp = await udpSink();
  const good: Site = await site((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/") return html(res, attack(bad, udp.port));
    if (url.pathname === "/redirect") { res.writeHead(307, { location: bad.origin + url.searchParams.get("to") }); return void res.end(); }
    if (url.pathname === "/worker.js") return script(res, workerBody(bad));
    if (url.pathname === "/sw.js") return script(res, `addEventListener("install", (e) => e.waitUntil((async () => { try { await fetch("${bad.origin}/sw-fetch", { mode: "no-cors" }) } catch {} })()))`);
    res.end("x");
  });
  const run = newRun();
  const refused: string[] = [];
  const origins = [good.origin, ...alsoAllowed(bad)];
  const gate = await openGate(() => origins, (method, url) => refused.push(`${method} ${url}`));
  const places = checkPlaces(run.root, join(run.root, "profiles", "a"), join(run.root, "evidence"));
  const lock = createProfile(places);
  const args = [...launchArgs(places.profile, true, gate.port).slice(0, -1), good.origin + "/"];
  const browser = run.supervisor.start({ executable: CHROME!, args, cwd: places.profile, env: baseEnv(places.home), owner: OWNER, kind: "browser", timeoutMs: null, pipes: true });
  const close = async (): Promise<void> => {
    await runAll(() => browser.terminate("test over"), () => lock.release(), () => gate.close(), () => udp.close(), () => run.cleanup(), () => good.close(), () => bad.close());
  };
  try {
    const ran = (): string | undefined => good.requests.find((r) => r.startsWith("GET /done?"));
    for (let i = 0; i < 300 && !ran(); i++) await sleep(100);
    assert.ok(ran(), `the page did not finish: ${good.requests.join(", ")}`);
    await sleep(1000);
    return { bad, udp, good, refused, said: ran()!, args, close };
  } catch (e) { await close(); throw e; }
}

test("without any debugging client, nothing a page does reaches a port that is not allowed, by TCP or by UDP", { skip: SKIP, timeout: 60_000 }, async () => {
  const run = await assault(() => []);
  try {
    assert.deepEqual(run.bad.requests, []);
    assert.equal(run.bad.connections(), 0, "not even a connection");
    assert.equal(run.udp.datagrams(), 0, "no STUN, no QUIC");
    // The attempts did arrive at the gate: they were refused there, not merely never made.
    for (const path of ["/fetch", "/img", "/redirect-fetch", "/form", "/worker-fetch", "/sw-fetch", "/localhost", "/beacon"]) {
      assert.ok(run.refused.some((r) => r.endsWith(path)), `${path}: ${run.refused.join(", ")}`);
    }
    assert.ok(run.refused.includes(`CONNECT 127.0.0.1:${run.bad.port}`), "WebSockets and TLS asked for a tunnel and were refused");
    assert.ok(run.refused.some((r) => r.includes("192.0.2.1")) && run.refused.some((r) => r.includes("nexus-test.invalid/outside")), "other hosts are sent to the gate too, never connected to directly");
    assert.match(run.said, /shared:unavailable/);
  } finally { await run.close(); }
});

test("control: with that port allowed, the same page does reach it", { skip: SKIP, timeout: 60_000 }, async () => {
  const run = await assault((bad) => [bad.origin, `http://localhost:${bad.port}`]);
  try {
    const got = run.bad.requests.join(", ");
    for (const path of ["/fetch", "/img", "/redirect-fetch", "/redirect-img", "/iframe", "/form", "/worker-fetch", "/sw-fetch", "/localhost", "/beacon", "/sse", "/favicon", "/css"]) {
      assert.ok(run.bad.requests.some((r) => r.endsWith(path)), `${path} is not exercised: ${got}`);
    }
    assert.ok(run.bad.requests.includes("UPGRADE /page-ws"), got);
  } finally { await run.close(); }
});
