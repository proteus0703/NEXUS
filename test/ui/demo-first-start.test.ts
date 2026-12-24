// A demonstration whose seeding was cut off starts again and is complete (review D, D-7). A start of its own is killed
// at a named point; no browser is needed, as only the plans are made.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeFolder } from "../../src/cleanup.ts";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { scratchDir } from "./harness.ts";

const CRASH_HOST = fileURLToPath(new URL("./first-start-crash-host.ts", import.meta.url));
const dirs: string[] = [];
after(() => { for (const dir of dirs) removeFolder(dir, 50, 200); });

const fresh = (): string => { const dir = scratchDir(); dirs.push(dir); return dir; };

async function killedBefore(dir: string, project: string, execution: boolean): Promise<void> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CRASH_HOST, dir, project, execution ? "execution" : ""], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let said = "";
  child.stdout.on("data", (d: Buffer) => { said += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { said += d.toString(); });
  await new Promise<void>((resolve) => { child.once("close", () => resolve()); });
  assert.doesNotMatch(said, /FINISHED|Error/, "it was killed at the named point");
}

async function started(dir: string, execution: boolean, look: (env: DemoEnv) => void): Promise<void> {
  const env = await createDemoEnv({ dir, delayMs: 0, execution });
  try { look(env); }
  finally {
    await env.closeExecution();
    env.scheduler.close();
    env.close();
  }
}

const projects = (env: DemoEnv): string[] => env.engine.registry.listProjects().map((p) => p.id).sort();
/** Each local project is there, with its plan waiting for the owner. */
function localReady(env: DemoEnv): void {
  for (const id of ["DEMO-LOCAL-1", "DEMO-LOCAL-2"]) {
    assert.equal(env.engine.approvals.openRequest(id, "A-1")?.requestedDecision, "approve_requirements", id);
    assert.ok(env.execution!.host.workspaceOf(id), `${id} has its workspace`);
  }
}

for (const point of ["DEMO-2", "DEMO-LOCAL-1", "DEMO-LOCAL-2"]) {
  test(`a first start killed before it wrote ${point}: the next one comes up with the whole demonstration`, { timeout: 180_000 }, async () => {
    const dir = fresh();
    await killedBefore(dir, point, true);
    await started(dir, true, (env) => {
      assert.deepEqual(projects(env), ["DEMO-1", "DEMO-2", "DEMO-LOCAL-1", "DEMO-LOCAL-2"]);
      localReady(env);
      assert.equal((env.db.prepare("SELECT count(*) AS n FROM assignments WHERE project_id IN ('DEMO-1', 'DEMO-2')").get() as { n: number }).n, 5, "the simulated part is complete too");
    });
    await started(dir, true, localReady); // and it is not made again
  });
}

for (const point of ["DEMO-LOCAL-1", "DEMO-LOCAL-2"]) {
  test(`local execution added later and killed before it wrote ${point}: what was there is kept`, { timeout: 180_000 }, async () => {
    const dir = fresh();
    await started(dir, false, (env) => { env.engine.registry.renameProject("DEMO-1", "Renamed by the owner"); });
    await killedBefore(dir, point, true);
    await started(dir, true, (env) => {
      assert.equal(env.engine.registry.getProject("DEMO-1")!.name, "Renamed by the owner");
      localReady(env);
    });
  });
}

test("a folder the cut-off start had only just made is taken up and given what was missing", { timeout: 180_000 }, async () => {
  const dir = fresh();
  await started(dir, false, () => {});
  mkdirSync(join(dir, "exec", "workspaces", "DEMO-LOCAL-1"), { recursive: true });
  await started(dir, true, (env) => {
    localReady(env);
    assert.ok(existsSync(join(env.execution!.host.workspaceOf("DEMO-LOCAL-1")!, "package.json")));
  });
});
