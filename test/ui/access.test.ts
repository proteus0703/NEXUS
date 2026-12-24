// NEXUS-05: once agents can run processes on this machine, the control server must not hand its token to whoever asks.
// A process an agent starts can reach 127.0.0.1, so in access-key mode the key exists only where the owner can see it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createUiServer } from "../../src/ui/server.ts";
import { cleanupScratch, demoEnv, raw } from "./harness.ts";

after(cleanupScratch);

async function secured() {
  const env = await demoEnv();
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, requireAccessKey: true });
  return { env, server, get: (path: string, headers: Record<string, string> = {}) => raw(server.port, "GET", path, { headers }) };
}

test("the page and every static file are served without the key, and none of them contains it", async () => {
  const s = await secured();
  for (const path of ["/", "/index.html", "/app.js", "/session.js", "/style.css"]) {
    const r = await s.get(path);
    assert.equal(r.status, 200, path);
    assert.ok(!r.text.includes(s.server.token), `${path} must not contain the access key`);
  }
  assert.match((await s.get("/")).text, /<meta name="nexus-ui-token" content="">/);
  await s.server.close();
});

test("the printed address carries the key in its fragment, which a browser never sends to any server", async () => {
  const s = await secured();
  // The identity beside it is public (the page seals to it, auth/channel.ts).
  const [address, identity] = s.server.openUrl.split("&id=");
  assert.equal(address, `${s.server.url}#key=${s.server.token}`);
  assert.match(identity!, /^[A-Za-z0-9_-]{87}$/);
  await s.server.close();
});

test("reading anything from the API needs the key", async () => {
  const s = await secured();
  for (const path of ["/api/overview", "/api/preferences", "/api/config", "/api/assignment?project=DEMO-1&id=A-1"]) {
    const none = await s.get(path);
    assert.equal(none.status, 403, path);
    assert.equal((none.json as { error: { code: string } }).error.code, "ACCESS_KEY_REQUIRED");
    assert.equal((await s.get(path, { "x-nexus-ui-token": "0".repeat(64) })).status, 403, path);
    assert.equal((await s.get(path, { "x-nexus-ui-token": s.server.token })).status, 200, path);
  }
  await s.server.close();
});

test("a request that only imitates the browser's headers still cannot act", async () => {
  const s = await secured();
  const origin = `http://127.0.0.1:${s.server.port}`;
  const page = await s.get("/");
  const scraped = /name="nexus-ui-token" content="([^"]*)"/.exec(page.text)?.[1] ?? "";
  const r = await raw(s.server.port, "POST", "/api/halt", { headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin", "x-nexus-ui-token": scraped }, body: "{}" });
  assert.equal(r.status, 403);
  assert.equal(s.env.engine.isHalted(), false);
  await s.server.close();
});

test("without access-key mode the simulated demonstration behaves as before", async () => {
  const env = await demoEnv();
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler });
  assert.ok((await raw(server.port, "GET", "/")).text.includes(server.token));
  assert.equal((await raw(server.port, "GET", "/api/overview")).status, 200);
  assert.equal(server.openUrl, server.url);
  await server.close();
});
