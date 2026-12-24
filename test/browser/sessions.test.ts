// Sessions side by side, a browser that dies, and headed mode.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { html, newRun, site, SKIP, sleep, survivors } from "./helpers.ts";

test("two sessions at once share nothing: profile, cookies, storage, origins, logs and evidence", { skip: SKIP }, async () => {
  const page = (name: string) => site((req, res) => html(res, `<p id=seen>${req.headers.cookie ?? "none"}</p><p id=stored></p>
    <script>console.log("${name} loaded"); stored.textContent = localStorage.getItem("who") ?? "none"; localStorage.setItem("who", "${name}")</script>`,
    { "set-cookie": `who=${name}; Max-Age=600` }));
  const a = await page("a");
  const b = await page("b");
  const run = newRun();
  try {
    const [one, two] = await Promise.all([
      run.launch("one", { allowedOrigins: () => [a.origin] }),
      run.launch("two", { allowedOrigins: () => [b.origin] }),
    ]);
    assert.notEqual(run.options("one").profileDir, run.options("two").profileDir);
    await one.goto(a.origin);
    await two.goto(b.origin);
    // Cookies do not distinguish ports: a shared profile would show a's cookie to b.
    assert.equal(await two.text("#seen"), "none");
    await assert.rejects(one.goto(b.origin), { code: "ORIGIN_REFUSED" });
    await assert.rejects(two.goto(a.origin), { code: "ORIGIN_REFUSED" });
    await one.goto(a.origin);
    assert.equal(await one.text("#seen"), "who=a");
    assert.equal(await one.text("#stored"), "a");
    assert.ok(one.console().every((e) => !e.text.includes("b loaded")));
    assert.ok(two.network().every((n) => !n.url.startsWith(a.origin) || n.blocked));
    const shot = await two.screenshot("two");
    assert.ok(shot.file.startsWith("evidence/two/"));

    await one.close();
    assert.equal(existsSync(run.options("two").profileDir), true);
    await two.goto(b.origin);
    assert.equal(await two.text("#seen"), "who=b");
  } finally { await runAll(() => run.cleanup(), () => a.close(), () => b.close()); }
});

test("a browser that ends on its own is BROWSER_FAILED, also in the middle of a wait, and leaves nothing behind", { skip: SKIP }, async () => {
  const run = newRun();
  try {
    const session = await run.launch("gone");
    const waiting = assert.rejects(session.waitFor("#never", { timeoutMs: 20_000 }), { code: "BROWSER_FAILED" });
    await sleep(100);
    await run.supervisor.terminate({ runId: "gone" });
    await waiting;
    await assert.rejects(session.tabs(), { code: "BROWSER_FAILED" });
    assert.deepEqual(await survivors(basename(run.root)), []);
    await session.close();
    assert.equal(existsSync(run.options("gone").profileDir), false);
  } finally { await run.cleanup(); }
});

// Opens one visible window on about:blank, so only on request: NEXUS_HEADED=1
test("headed mode works the same and leaves nothing behind", { skip: SKIP || (process.env.NEXUS_HEADED !== "1" && "set NEXUS_HEADED=1 to open a visible window") }, async () => {
  const run = newRun();
  try {
    const session = await run.launch("headed", { headless: false });
    assert.ok(!run.specs[0]!.args.some((a) => a.startsWith("--headless")));
    assert.deepEqual((await session.tabs()).map((t) => [t.url, t.active]), [["about:blank", true]]);
    await session.setViewport(320, 480);
    const shot = await session.screenshot("headed blank");
    assert.ok(shot.bytes > 0);
    await session.close();
    assert.deepEqual(await survivors(basename(run.root)), []);
    assert.equal(existsSync(run.options("headed").profileDir), false);
  } finally { await run.cleanup(); }
});

test("a page that floods the debugging pipe ends the browser instead of filling memory", { skip: SKIP }, async () => {
  const web = await site((_req, res) => html(res, "<button id=go onclick=\"console.log('x'.repeat(70 * 1024 * 1024))\">flood</button>"));
  const run = newRun();
  try {
    run.origins.push(web.origin);
    const session = await run.launch("flood");
    await session.goto(web.origin);
    await session.click("#go").catch(() => undefined);
    await assert.rejects(session.waitFor("#never", { timeoutMs: 20_000 }), { code: "BROWSER_FAILED" });
    assert.deepEqual(await survivors(basename(run.root)), []);
    await session.close();
    assert.equal(existsSync(run.options("flood").profileDir), false);
  } finally { await runAll(() => run.cleanup(), () => web.close()); }
});
