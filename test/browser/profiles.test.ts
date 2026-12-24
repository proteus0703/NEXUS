// Every project, and every reviewer session, has a browser profile of its own. All browsers here load the SAME origin,
// where a shared profile would show one's storage to another; the sessions and their profile folders are the real ones of
// the execution host.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createChromeLauncher } from "../../src/browser/chrome.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import type { BrowserSession, Role } from "../../src/execution/types.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { html, site, SKIP } from "./helpers.ts";

const PAGE = `<p id=out></p><button id=write>write</button><script>
const open = () => new Promise((r) => { const q = indexedDB.open("who", 1); q.onupgradeneeded = () => q.result.createObjectStore("s"); q.onsuccess = () => r(q.result); });
const done = (q) => new Promise((r) => { q.onsuccess = () => r(q.result); });
async function read() {
  const db = await open();
  const stored = await done(db.transaction("s").objectStore("s").get("who"));
  const cached = await (await caches.open("who")).match("/who");
  out.textContent = JSON.stringify({ local: localStorage.getItem("who"), cookie: document.cookie, indexed: stored ?? null, cached: cached ? await cached.text() : null });
}
write.onclick = async () => {
  const who = new URLSearchParams(location.search).get("who");
  localStorage.setItem("who", who);
  document.cookie = "who=" + who + "; Max-Age=600; path=/";
  const db = await open();
  await done(db.transaction("s", "readwrite").objectStore("s").put(who, "who"));
  await (await caches.open("who")).put("/who", new Response(who));
  await read();
};
read();
</script>`;

const NOTHING = { local: null, cookie: "", indexed: null, cached: null };
const all = (who: string) => ({ local: who, cookie: `who=${who}`, indexed: who, cached: who });

async function stored(browser: BrowserSession): Promise<unknown> {
  await browser.waitFor("#out", { text: "local" });
  return JSON.parse((await browser.text("#out"))!);
}

test("what one project or one reviewer session stores is invisible to every other", { skip: SKIP, timeout: 90_000 }, async () => {
  const web = await site((_req, res) => html(res, PAGE));
  const t = tempDir("br-iso-");
  const supervisor = new ProcessSupervisor();
  const launch = createChromeLauncher({ supervisor });
  const profiles: string[] = [];
  const host = new ExecutionHost({
    root: t.dir, supervisor,
    launchBrowser: (opts) => { profiles.push(opts.profileDir); return launch({ ...opts, allowedOrigins: () => [web.origin], confirmOrigin: async () => true }); },
  });
  try {
    host.createWorkspace("p1", { "a.txt": "a" });
    host.createWorkspace("p2", { "a.txt": "a" });
    const open = async (projectId: string, runId: string, role: Role, who: string): Promise<BrowserSession> => {
      const session = await host.openSession({ projectId, assignmentId: "a1", runId, role });
      const browser = await session.openBrowser();
      await browser.goto(`${web.origin}/?who=${who}`);
      return browser;
    };
    const first = await open("p1", "impl-1", "implementer", "implementer-p1");
    // The page writes what it found above the button, which moves it: wait for that before clicking, or the click misses.
    assert.deepEqual(await stored(first), NOTHING, "a new profile holds nothing");
    await first.click("#write");
    await first.waitFor("#out", { text: "implementer-p1" });
    await first.goto(web.origin);
    assert.deepEqual(await stored(first), all("implementer-p1"), "the writer itself does see it");

    for (const [projectId, runId, role] of [["p2", "impl-2", "implementer"], ["p1", "review-1", "reviewer"], ["p1", "review-2", "reviewer"]] as const) {
      const other = await open(projectId, runId, role, runId);
      assert.deepEqual(await stored(other), NOTHING, runId);
      await other.click("#write");
      await other.waitFor("#out", { text: runId });
    }
    await first.goto(web.origin);
    assert.deepEqual(await stored(first), all("implementer-p1"), "and nobody else's writing reached it");
    assert.equal(new Set(profiles).size, 4, profiles.join("\n"));
  } finally { await runAll(() => host.close(), () => supervisor.terminateAll("test clean-up"), () => t.cleanup(), () => web.close()); }
});
