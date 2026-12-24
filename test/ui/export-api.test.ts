// The evidence export over a real loopback server (NEXUS-06).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { unzip } from "../export/helpers.ts";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer, type UiServer } from "../../src/ui/server.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const open: Array<{ env: DemoEnv; server: UiServer; dir: string }> = [];
after(async () => {
  for (const o of open) { await o.server.close(); o.env.close(); rmSync(o.dir, { recursive: true, force: true }); }
  await cleanupScratch();
});

async function start() {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0 });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, requireAccessKey: true });
  open.push({ env, server, dir });
  const get = (path: string, headers: Record<string, string> = { "x-nexus-ui-token": server.token }) => raw(server.port, "GET", path, { headers });
  return { env, server, get };
}

test("a project's evidence downloads as a zip, only with the key, and never contains the key", async () => {
  const s = await start();
  const r = await s.get("/api/export?project=DEMO-1&timeZone=Europe%2FParis");
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "application/zip");
  assert.match(String(r.headers["content-disposition"]), /^attachment; filename="[A-Za-z0-9._-]+\.zip"$/);
  assert.equal(r.text.slice(0, 2), "PK");
  assert.ok(!r.text.includes(s.server.token) && !r.text.includes(s.env.credential), "no key or credential inside");
  assert.equal((await s.get("/api/export?project=DEMO-1", {})).status, 403);
});

test("an unknown project, a missing project and a bad time zone are refused", async () => {
  const s = await start();
  assert.equal((await s.get("/api/export?project=NOPE")).status, 404);
  assert.equal((await s.get("/api/export")).status, 400);
  assert.equal((await s.get("/api/export?project=DEMO-1&timeZone=Nowhere%2FAtAll")).status, 400);
});

test("a package says what rights NEXUS had, holds screenshots only when asked, and comes with its manifest's digest", async () => {
  const s = await start();
  for (const [asked, included] of [["", false], ["&screenshots=include", true], ["&screenshots=yes", false]] as const) {
    const r = await s.get(`/api/export?project=DEMO-1${asked}`);
    assert.equal(r.status, 200, asked);
    const files = unzip(r.bytes);
    const model = JSON.parse(files.get("evidence.json")!.toString("utf8")) as { screenshots: { included: boolean }; host: { administratorRights: string } };
    assert.equal(model.screenshots.included, included, asked);
    assert.match(model.host.administratorRights, /^(elevated|not-elevated)$/);
    assert.equal(r.headers["x-nexus-manifest-sha256"], createHash("sha256").update(files.get("manifest.json")!).digest("hex"), asked);
  }
});
