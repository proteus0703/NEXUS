// Execution resource limits and isolation over a real loopback server (NEXUS-06).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer, type UiServer } from "../../src/ui/server.ts";
import { setupProvider } from "../../src/ui/setup-inputs.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const open: Array<{ env: DemoEnv; server: UiServer; dir: string }> = [];
after(async () => {
  for (const o of open) { await o.server.close(); await o.env.closeExecution(); o.env.close(); rmSync(o.dir, { recursive: true, force: true }); }
  await cleanupScratch();
});

interface Levels { set: Record<string, number>; effective: Record<string, number>; ranges: Record<string, [number, number]> }
type Json = { ok: boolean; result: Levels; error?: { code: string } };

async function start(execution: boolean) {
  const dir = scratchDir();
  const env = await createDemoEnv({ dir, delayMs: 0, execution });
  const setup = await setupProvider({ mode: "demonstration", execution: env.execution });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, setup, requireAccessKey: true });
  open.push({ env, server, dir });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const get = async (path: string) => { const r = await raw(server.port, "GET", path, { headers }); return { status: r.status, body: r.json as Json, text: r.text }; };
  const post = async (route: string, body: unknown) => { const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) }); return { status: r.status, body: r.json as Json }; };
  return { env, server, get, post };
}

test("limits are set globally and per project, the stricter value wins, and bad values are refused", async () => {
  const s = await start(true);
  assert.equal((await s.post("execution-limits", { limits: { memoryMb: 512 } })).status, 200);
  assert.equal((await s.post("execution-limits", { projectId: "DEMO-LOCAL-1", limits: { memoryMb: 256 } })).status, 200);
  assert.equal((await s.get("/api/execution-limits")).body.result.effective.memoryMb, 512);
  const project = (await s.get("/api/execution-limits?project=DEMO-LOCAL-1")).body.result;
  assert.equal(project.effective.memoryMb, 256);
  assert.deepEqual(project.set, { memoryMb: 256 });
  assert.ok(project.ranges.memoryMb);
  assert.equal((await s.post("execution-limits", { limits: { memoryMb: 1 } })).status, 400);
  assert.equal((await s.post("execution-limits", { limits: { unknown: 5 } })).status, 400);
  assert.equal((await s.post("execution-limits", { assignmentId: "A-1", limits: {} })).status, 400, "an assignment needs its project");
  assert.equal((await s.post("execution-limits", { projectId: "NOPE", limits: {} })).status, 404);
});

test("without local execution there are no execution limits to set", async () => {
  const s = await start(false);
  assert.equal((await s.post("execution-limits", { limits: { memoryMb: 512 } })).body.error!.code, "EXECUTION_DISABLED");
  assert.equal((await s.get("/api/execution-limits")).status, 404);
});

test("the setup report shows the real isolation backends and limits, and never calls live isolation ready", async () => {
  const s = await start(true);
  const report = JSON.parse((await s.get("/api/setup")).text).result as { sections: Array<{ id: string; items: Array<{ label: string; state: string; detail: string }> }> };
  const items = (id: string) => report.sections.find((x) => x.id === id)!.items;
  assert.ok(items("isolation").length > 3, "each backend is listed");
  assert.equal(items("isolation").find((i) => i.label === "Isolation for live AI agents")!.state, "unavailable");
  assert.equal(items("limits")[0]!.state, "ready");
});
