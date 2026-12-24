// NEXUS-09C.4 (owner decision O-2): the choice for a mixed workspace takes the password again, for that project and that
// branch. Looking, and the emergency halt, ask for nothing.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeRigs, operationalRig, type Rig } from "./operational-rig.ts";

afterEach(closeRigs);
const names = Array.from({ length: 400 }, (_, i) => `f${i}`);

/** A real mixture: the folder of kept copies stops being usable while a switch is part way. */
async function mixed(r: Rig, name: string): Promise<{ projectId: string; ws: string }> {
  const projectId = (await r.perform("project-create", { name, workspace: "new" })).body.result.projectId as string;
  const host = r.env.execution!.host;
  const ws = host.workspaceOf(projectId)!;
  const session = await host.openSession({ projectId, assignmentId: "A-1", runId: `RUN-${projectId}`, role: "implementer" });
  const ok = async (op: Parameters<typeof session.git>[0]): Promise<void> => { const x = await session.git(op); assert.equal(x.outcome, "succeeded", x.stderr); };
  const all = (text: string): void => { for (const n of names) writeFileSync(join(ws, n), text); };
  all("main\n");
  await ok({ op: "init" }); await ok({ op: "commit", message: "main" });
  await ok({ op: "branch-create", name: "other" }); await ok({ op: "switch", name: "other" });
  all("other\n"); await ok({ op: "commit", message: "other" });
  const keep = join(host.root, "switch-kept", projectId);
  let broke = false, over = false;
  const watch = (): void => {
    if (over || broke) return;
    if (names.some((n, i) => i % 20 === 0 && existsSync(join(ws, n)) && readFileSync(join(ws, n), "utf8") === "main\n")) {
      try { renameSync(keep, `${keep}-away`); writeFileSync(keep, "unavailable"); broke = true; } catch { /* the next turn */ }
    }
    if (!broke) setImmediate(watch);
  };
  setImmediate(watch);
  await assert.rejects(session.git({ op: "switch", name: "main" }), /could not be put back/);
  over = true;
  await session.close();
  return { projectId, ws };
}

test("a mixed workspace is resolved only with the password, for the project and branch that were confirmed", { timeout: 300_000 }, async () => {
  const r = await operationalRig({ execution: true });
  await r.signIn();
  const one = await mixed(r, "One");
  const two = await mixed(r, "Two");
  const host = r.env.execution!.host;
  const body = { projectId: one.projectId, branch: "other" };
  const files = names.map((n) => readFileSync(join(one.ws, n), "utf8"));
  const waiting = async (projectId: string): Promise<boolean> => (await host.unfinishedSwitch(projectId)) !== null;

  // Looking asks for nothing and changes nothing.
  assert.equal(((await r.get(`/api/execution?project=${one.projectId}`)).body.result as unknown as { project: { unfinishedSwitch: { to: string } } }).project.unfinishedSwitch.to, "main");

  const bare = await r.post("execution-switch-resolve", body);
  assert.deepEqual([bare.status, bare.body.error?.code, bare.body.error?.action, bare.body.error?.target], [403, "STEP_UP_REQUIRED", "workspace.resolve", one.projectId]);
  assert.equal(await waiting(one.projectId), true);

  // A confirmation is for what was shown: neither the other branch nor the other project.
  for (const elsewhere of [{ ...body, branch: "main" }, { ...body, projectId: two.projectId }]) {
    const { header } = await r.confirmed("execution-switch-resolve", body);
    assert.equal((await r.post("execution-switch-resolve", elsewhere, header)).status, 403);
  }
  assert.deepEqual([await waiting(one.projectId), await waiting(two.projectId)], [true, true]);

  const { header, summary } = await r.confirmed("execution-switch-resolve", body);
  assert.match(summary.join("\n"), /record it on the branch "other"/);
  assert.equal((await r.post("execution-switch-resolve", body, header)).status, 200);
  assert.deepEqual([await waiting(one.projectId), await waiting(two.projectId)], [false, true]);
  assert.deepEqual(names.map((n) => readFileSync(join(one.ws, n), "utf8")), files, "no file is written");
  assert.ok(r.env.engine.approvals.decisionLog(one.projectId).some((d) => d.phase === "mixed workspace resolved" && d.outcome === "accepted" && d.assurance === "authenticated"));
  // A used confirmation is not good again.
  assert.equal((await r.post("execution-switch-resolve", { ...body, projectId: two.projectId }, header)).status, 403);
  // Halting asks for nothing, also while a mixture waits.
  assert.equal((await r.post("halt", { reason: "stop" })).status, 200);
});
