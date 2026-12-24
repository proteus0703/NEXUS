// A workspace folder is claimed in the execution record before the project is written to the engine's. Nothing may leave
// a claim for a project that is not there, which nobody could ever give back (review D, D-6).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { basename, join } from "node:path";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { removeFolder } from "../../src/cleanup.ts";
import { UiActions } from "../../src/ui/actions.ts";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { scratchDir } from "./harness.ts";

const opened: DemoEnv[] = [];
const folders: string[] = [];
async function shut(env: DemoEnv): Promise<void> {
  opened.splice(opened.indexOf(env), 1);
  await env.closeExecution();
  env.scheduler.close();
  env.close();
}
after(async () => {
  for (const env of [...opened]) await shut(env);
  for (const dir of folders) removeFolder(dir, 50, 200);
});

async function demo(dir?: string): Promise<{ env: DemoEnv; dir: string; act: UiActions["handle"] }> {
  if (dir === undefined) folders.push((dir = scratchDir()));
  const env = await createDemoEnv({ dir, execution: true, delayMs: 0 });
  opened.push(env);
  const actions = new UiActions(env.engine, env.db, env.credential, env.scheduler, env.execution);
  return { env, dir, act: actions.handle.bind(actions) };
}
const selectable = (env: DemoEnv): string[] => env.execution!.host.selectableFolders().map((path) => basename(path));
const names = (env: DemoEnv): string[] => env.engine.registry.listProjects().map((p) => p.name);

test("a refused project creation leaves no claim on the chosen folder", { timeout: 120_000 }, async () => {
  const { env, act } = await demo();
  // DEMO-LOCAL-1 has a plan waiting, which stays bound to its folder when the project gives the folder up.
  await act("execution-workspace", { projectId: "DEMO-LOCAL-1", action: "remove" });
  assert.ok(selectable(env).includes("DEMO-LOCAL-1"));
  await assert.rejects(act("project-create", { name: "B", workspace: "folder:DEMO-LOCAL-1" }), { code: "WORKSPACE_OVERLAP" });
  assert.ok(!names(env).includes("B"));
  assert.ok(selectable(env).includes("DEMO-LOCAL-1"), "no project that does not exist holds the folder");
  assert.deepEqual(await act("execution-workspace", { projectId: "DEMO-LOCAL-1", action: "use", folder: "DEMO-LOCAL-1" }), { workspace: env.execution!.host.workspaceOf("DEMO-LOCAL-1") });
});

test("a project that has not begun gives its folder up for good: another can take it", { timeout: 120_000 }, async () => {
  const { env, act } = await demo();
  const a = (await act("project-create", { name: "A", workspace: "new" }) as { projectId: string }).projectId;
  await act("execution-workspace", { projectId: a, action: "remove" });
  assert.doesNotMatch(env.engine.registry.requireProject(a).workspaceRoot, /workspaces/, "the record no longer names the folder");
  const b = (await act("project-create", { name: "B", workspace: `folder:${a}` }) as { projectId: string }).projectId;
  assert.equal(env.execution!.host.workspaceOf(b), env.engine.registry.requireProject(b).workspaceRoot);
});

test("a claim for a project the record does not have is released at the next start", { timeout: 120_000 }, async () => {
  const first = await demo();
  // As a kill between the two writes leaves it.
  first.env.execution!.host.createWorkspace("P-never-written", { "kept.txt": "x" });
  await shut(first.env);
  const { env } = await demo(first.dir);
  assert.equal(env.execution!.host.workspaceOf("P-never-written"), null);
  assert.ok(selectable(env).includes("P-never-written"), "the folder and what is in it are kept, and can be chosen");
  assert.ok(env.execution!.host.workspaceOf("DEMO-LOCAL-1"), "a claim of a project that exists stays");
});

test("an operational start releases such a claim too", { timeout: 120_000 }, async () => {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-claims-"));
  folders.push(dir);
  const auth = openOwnerAuth({ dir, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 } });
  try {
    const first = createOperationalEnv({ dir, auth, delayMs: 0, execution: true });
    first.execution!.host.createWorkspace("P-never-written");
    opened.push(first);
    await shut(first);
    const next = createOperationalEnv({ dir, auth, delayMs: 0, execution: true });
    opened.push(next);
    assert.equal(next.execution!.host.workspaceOf("P-never-written"), null);
    await shut(next);
  } finally { auth.close(); }
});
