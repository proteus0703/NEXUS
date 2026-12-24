// What an agent can do with a page: navigate, real input, evidence, tabs and logs. Against a real loopback site.
import { runAll } from "../../src/cleanup.ts";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { BrowserSession } from "../../src/execution/types.ts";
import { html, newRun, site, SKIP, sleep, type Run, type Site } from "./helpers.ts";

const HOME = `<title>Home</title>
<h1 id=title>Hello</h1>
<form id=form><input id=name value="old value"><textarea id=note></textarea><input id=pw type=password><div id=rich contenteditable>before</div><button id=go>Go</button></form>
<p id=result></p><p id=events></p><p id=keys></p><p id=trusted></p>
<a id=next href="/next">next</a> <a id=popup href="/next" target=_blank>popup</a> <a id=dl href="/download">download</a>
<button id=hidden style="display:none">hidden</button>
<div style="position:relative;width:100px;height:30px"><button id=covered>covered</button><div style="position:absolute;inset:0"></div></div>
<div style="height:3000px"></div><button id=far onclick="result.textContent='far clicked'">far</button>
<script>
const events = [];
const field = document.getElementById("name");
for (const type of ["keydown","input","keyup","change"]) field.addEventListener(type, (e) => { events.push(type); document.getElementById("events").textContent = events.join(",") });
go.addEventListener("click", (e) => { trusted.textContent = String(e.isTrusted) });
form.addEventListener("submit", (e) => { e.preventDefault(); result.textContent = "submitted " + field.value });
addEventListener("keydown", (e) => { keys.textContent = e.key });
</script>`;

const route: Parameters<typeof site>[0] = (req, res) => {
  const url = req.url ?? "/";
  if (url === "/") return html(res, HOME);
  if (url === "/next") return html(res, "<title>Next</title><p id=page>next page</p>");
  if (url === "/redirect") { res.writeHead(302, { location: "/next" }); return void res.end(); }
  if (url === "/slow") return;
  if (url === "/bounce") return html(res, "<script>location.replace('/next')</script><p>bouncing</p>");
  if (url === "/with-huge") return html(res, "<p id=out></p><script src=/huge.js onload=\"out.textContent='ran'\" onerror=\"out.textContent='withheld'\"></script>");
  if (url === "/huge.js") { const body = Buffer.alloc(33 * 1024 * 1024, " "); res.writeHead(200, { "content-type": "text/javascript" }); res.write(body); return void res.end(); }
  if (url === "/zipped") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" }); return void res.end(gzipSync("<!doctype html><meta charset=utf-8><p id=z>zipp\u00e9d \u2713</p>")); }
  if (url === "/later") return html(res, "<p id=box></p><script>setTimeout(()=>{box.innerHTML='<b id=late>ready now</b>'},300)</script>");
  if (url === "/wide") return html(res, "<meta name=viewport content='width=device-width'><p id=w></p><style>#w::after{content:'wide'} @media (max-width:400px){#w::after{content:'narrow'}}</style><script>const s=()=>w.textContent=innerWidth+'x'+innerHeight;s();addEventListener('resize',s)</script>");
  if (url === "/noisy") return html(res, "<p id=done></p><script>console.log('plain',42,{a:1});console.warn('careful');console.error('bad');setTimeout(()=>{throw new Error('boom')});new Worker(URL.createObjectURL(new Blob(['console.log(\\'from a worker\\')'])));fetch('/missing').then(()=>done.textContent='ok')</script>");
  if (url === "/dialogs") return html(res, "<p id=out></p><button id=b onclick=\"alert('hi'); out.textContent = String(confirm('sure?')) + ' ' + String(prompt('name?'))\">ask</button>");
  if (url === "/permissions") return html(res, "<p id=out></p><script>(async()=>{const s=[];for(const n of ['geolocation','notifications','camera','microphone'])s.push((await navigator.permissions.query({name:n})).state);s.push(await Notification.requestPermission());navigator.geolocation.getCurrentPosition(()=>out.textContent=s.join()+' position',(e)=>out.textContent=s.join()+' error'+e.code)})()</script>");
  if (url === "/file") return html(res, "<input type=file id=f><p id=out>waiting</p>");
  if (url === "/download") { res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=nexus-download-probe.bin" }); return void res.end("payload"); }
  if (url === "/big") return html(res, "<p id=n></p><script>for(let i=0;i<6000;i++)console.log('line '+i+' '+'x'.repeat(10000));n.textContent='logged'</script>");
  res.writeHead(404);
  res.end("no");
};

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    try { return statSync(path).isDirectory() ? filesUnder(path) : [path]; } catch { return []; }
  });
}

describe("browser interaction", { skip: SKIP }, () => {
  let run: Run;
  let web: Site;
  let page: BrowserSession;
  before(async () => {
    web = await site(route);
    run = newRun();
    run.origins.push(web.origin);
    page = await run.launch("main", {}, { timeoutMs: 4000 });
  });
  after(async () => { await runAll(() => run.cleanup(), () => web.close()); });

  test("goto loads the page; text() reads textContent or null", async () => {
    await page.goto(web.origin + "/");
    assert.equal(await page.text("#title"), "Hello");
    assert.equal(await page.text("#nothing"), null);
    await page.goto(web.origin + "/redirect");
    assert.equal(await page.text("#page"), "next page");
    await assert.rejects(page.text("]["), { code: "BROWSER_FAILED" });
  });

  test("goto follows a page that sends the browser on while it is still loading, and moves within a page", async () => {
    await page.goto(web.origin + "/bounce");
    await page.waitFor("#page");
    await page.goto(web.origin + "/next#section");
    await page.goto(web.origin + "/next#other");
    assert.equal(await page.text("#page"), "next page");
  });

  test("a response too large to be given the content policy is withheld, and the session carries on", async () => {
    await page.goto(web.origin + "/with-huge");
    await page.waitFor("#out", { text: "withheld" });
    assert.match(page.network().find((n) => n.url.endsWith("/huge.js"))!.failure!, /too large/);
    await page.goto(web.origin + "/next");
    assert.equal(await page.text("#page"), "next page");
  });

  test("a compressed page arrives intact", async () => {
    await page.goto(web.origin + "/zipped");
    assert.equal(await page.text("#z"), "zipp\u00e9d \u2713");
  });

  test("goto refuses anything that is not an allowed http origin", async () => {
    for (const url of ["http://127.0.0.1:1/", "http://nexus-test.invalid/", "file:///C:/Windows/win.ini", "data:text/html,x", "chrome://version", "javascript:1", "not a url", web.origin.replace("127.0.0.1", "localhost")]) {
      await assert.rejects(page.goto(url), { code: "ORIGIN_REFUSED" }, url);
    }
  });

  test("a page that never answers is BROWSER_FAILED after the time limit", async () => {
    await assert.rejects(page.goto(web.origin + "/slow"), { code: "BROWSER_FAILED" });
    await page.goto(web.origin + "/next");
    assert.equal(await page.text("#page"), "next page");
  });

  test("click and type arrive as real input events; type replaces the value", async () => {
    await page.goto(web.origin + "/");
    await page.type("#name", "Ada Lovelace");
    assert.match((await page.text("#events"))!, /keydown,input,keyup/);
    await page.click("#go");
    assert.equal(await page.text("#trusted"), "true");
    assert.equal(await page.text("#result"), "submitted Ada Lovelace");
    await page.type("#note", "two\nlines");
    await page.type("#pw", "s3cret");
    await page.type("#rich", "after");
    assert.equal(await page.text("#rich"), "after");
    await page.type("#name", "");
    await page.click("#go");
    assert.equal(await page.text("#result"), "submitted ");
    await page.click("#far");
    assert.equal(await page.text("#result"), "far clicked");
  });

  test("click and type fail on what a person could not use", async () => {
    await page.goto(web.origin + "/");
    for (const selector of ["#nothing", "#hidden", "#covered"]) await assert.rejects(page.click(selector), { code: "BROWSER_FAILED" }, selector);
    for (const selector of ["#nothing", "#title"]) await assert.rejects(page.type(selector, "x"), { code: "BROWSER_FAILED" }, selector);
  });

  test("press sends Enter, Tab and Escape to the focused element", async () => {
    await page.goto(web.origin + "/");
    await page.type("#name", "by enter");
    await page.press("Enter");
    assert.equal(await page.text("#result"), "submitted by enter");
    assert.match((await page.text("#events"))!, /change/);
    for (const key of ["Escape", "Tab"] as const) {
      await page.press(key);
      assert.equal(await page.text("#keys"), key);
    }
  });

  test("a click that navigates, then waitFor", async () => {
    await page.goto(web.origin + "/");
    await page.click("#next");
    await page.waitFor("#page", { text: "next page" });
    await page.goto(web.origin + "/later");
    await page.waitFor("#late", { text: "ready" });
    await assert.rejects(page.waitFor("#never", { timeoutMs: 200 }), { code: "BROWSER_FAILED" });
    await assert.rejects(page.waitFor("#late", { text: "absent", timeoutMs: 200 }), { code: "BROWSER_FAILED" });
  });

  test("the viewport goes down to 320 px and media queries follow", async () => {
    await page.goto(web.origin + "/wide");
    await page.setViewport(320, 568);
    await page.waitFor("#w", { text: "320x568" });
    await page.goto(web.origin + "/wide");
    assert.equal(await page.text("#w"), "320x568");
    for (const [w, h] of [[319, 500], [320.5, 500], [500, 0], [100000, 500]]) {
      await assert.rejects(page.setViewport(w!, h!), { code: "BROWSER_FAILED" }, `${w}x${h}`);
    }
    const extra = await page.newTab(web.origin + "/wide");
    assert.equal(await page.text("#w"), "320x568", "a new tab gets the viewport too");
    await page.closeTab(extra);
    await page.setViewport(1280, 800);
    await page.waitFor("#w", { text: "1280x800" });
  });

  test("screenshot writes PNG evidence with its hash, at the viewport size", async () => {
    await page.goto(web.origin + "/");
    await page.setViewport(320, 500);
    const item = await page.screenshot("Home page / narrow");
    await page.setViewport(1280, 800);
    assert.equal(item.kind, "screenshot");
    assert.equal(item.label, "Home page / narrow");
    assert.match(item.file, /^evidence\/main\/[a-z0-9-]+\.png$/);
    const bytes = readFileSync(join(run.root, item.file));
    assert.equal(bytes.subarray(1, 4).toString(), "PNG");
    assert.equal(bytes.readUInt32BE(16), 320);
    assert.equal(bytes.readUInt32BE(20), 500);
    assert.equal(item.bytes, bytes.length);
    assert.equal(item.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.ok(!Number.isNaN(Date.parse(item.createdAt)));
    assert.notEqual((await page.screenshot("Home page / narrow")).file, item.file);
  });

  test("tabs can be opened, selected, listed and closed, including a tab the page opens", async () => {
    await page.goto(web.origin + "/");
    const [first] = await page.tabs();
    const second = await page.newTab(web.origin + "/next");
    assert.equal(await page.text("#page"), "next page");
    let tabs = await page.tabs();
    assert.deepEqual(tabs.map((t) => [t.id, t.title, t.active]), [[first!.id, "Home", false], [second, "Next", true]]);
    await page.selectTab(first!.id);
    assert.equal(await page.text("#title"), "Hello");
    await page.click("#popup");
    for (let i = 0; i < 40 && (await page.tabs()).length < 3; i++) await sleep(50);
    tabs = await page.tabs();
    assert.equal(tabs.length, 3);
    const opened = tabs[2]!;
    assert.equal(tabs.find((t) => t.active)!.id, first!.id);
    await page.click("#go");
    assert.equal(await page.text("#trusted"), "true");
    await page.selectTab(opened.id);
    await page.waitFor("#page");
    await page.closeTab(opened.id);
    await page.closeTab(second);
    assert.deepEqual((await page.tabs()).map((t) => t.id), [first!.id]);
    await assert.rejects(page.closeTab(first!.id), { code: "BROWSER_FAILED" });
    await assert.rejects(page.selectTab("nope"), { code: "BROWSER_FAILED" });
    await assert.rejects(page.newTab("http://127.0.0.1:1/"), { code: "ORIGIN_REFUSED" });
    assert.equal((await page.tabs()).length, 1);
  });

  test("console messages, page errors and the network are logged and saved as evidence", async () => {
    await page.goto(web.origin + "/noisy");
    await page.waitFor("#done", { text: "ok" });
    await sleep(300);
    const said = page.console();
    assert.ok(said.some((e) => e.level === "log" && e.text.startsWith("plain 42")), JSON.stringify(said));
    assert.ok(said.some((e) => e.level === "warning" && e.text === "careful"));
    assert.ok(said.some((e) => e.level === "error" && e.text === "bad"));
    assert.ok(said.some((e) => e.level === "error" && /boom/.test(e.text)));
    assert.equal(said.filter((e) => e.text.startsWith("from a worker")).length, 1, "a worker's message is recorded once");
    const missing = page.network().find((n) => n.url === web.origin + "/missing")!;
    assert.deepEqual([missing.method, missing.status, missing.blocked], ["GET", 404, false]);
    const items = await page.saveLogs("noisy");
    assert.deepEqual(items.map((i) => i.kind), ["console", "network"]);
    for (const item of items) {
      const bytes = readFileSync(join(run.root, item.file));
      assert.equal(item.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.ok(Array.isArray(JSON.parse(bytes.toString("utf8"))));
    }
  });

  test("dialogs are dismissed and the page carries on", async () => {
    await page.goto(web.origin + "/dialogs");
    await page.click("#b");
    await page.waitFor("#out", { text: "false null" });
    assert.ok(page.console().some((e) => e.level === "warning" && /dialog dismissed.*sure\?/.test(e.text)));
  });

  test("permission requests are denied", async () => {
    await page.goto(web.origin + "/permissions");
    await page.waitFor("#out", { text: "error" });
    assert.equal(await page.text("#out"), "denied,denied,denied,denied,denied error1");
  });

  test("no file chooser opens", async () => {
    await page.goto(web.origin + "/file");
    await page.click("#f");
    assert.equal(await page.text("#out"), "waiting");
    assert.ok(page.console().some((e) => /file chooser/.test(e.text)));
  });

  test("downloads are denied: nothing is written", async () => {
    await page.goto(web.origin + "/");
    await page.click("#dl");
    for (let i = 0; i < 40 && !page.console().some((e) => /download denied/.test(e.text)); i++) await sleep(50);
    assert.ok(page.console().some((e) => /download denied/.test(e.text)), JSON.stringify(page.console().slice(-5)));
    await sleep(300);
    assert.deepEqual(filesUnder(run.root).filter((f) => f.includes("nexus-download-probe")), []);
    assert.equal(await page.text("#title"), "Hello");
  });

  test("the logs held in memory are bounded", async () => {
    await page.goto(web.origin + "/big");
    await page.waitFor("#n", { text: "logged", timeoutMs: 30_000 });
    const said = page.console();
    assert.ok(said.length <= 1000, String(said.length));
    assert.ok(said.every((e) => e.text.length <= 2100));
    assert.ok(said.some((e) => e.text.startsWith("line 5999 ")), "the newest entries are the ones kept");
  });

  test("after close() the logs can still be saved and the profile is gone", async () => {
    await page.close();
    assert.ok(page.console().length > 0);
    assert.equal((await page.saveLogs("after")).length, 2);
    assert.equal(existsSync(run.options("main").profileDir), false);
    await assert.rejects(page.goto(web.origin + "/"), { code: "BROWSER_FAILED" });
  });
});
