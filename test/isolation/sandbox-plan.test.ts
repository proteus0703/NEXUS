// The sandbox identity model (NEXUS-07): a new identity for every program, no capability, and grants from a short list of
// what one run may have. Everything else, above all NEXUS's own folders and other runs', is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { SANDBOX_CAPABILITIES, SANDBOX_NAME, conflicting, planSandbox, sandboxName } from "../../src/isolation/sandbox-plan.ts";

const root = join(process.cwd(), "var", "plan-test");
const dirs = (run: string) => {
  const runDir = join(root, "runs", run);
  return { runDir, home: join(runDir, "home"), snapshot: join(runDir, "snapshot"), runtime: join(runDir, "runtime"), report: join(runDir, "control", "EXR-1.json") };
};
const workspace = join(root, "workspaces", "P1");
const owner = (role: "implementer" | "reviewer" | "architect", run = "R1", project = "P1") => ({ projectId: project, assignmentId: "A-1", runId: run, role });

function implementer(run = "R1", ws = workspace, write = true) {
  const d = dirs(run);
  return { owner: owner("implementer", run), cwd: ws, folders: { read: [ws, d.home], write: write ? [d.home, ws] : [d.home] }, reportPath: d.report };
}
function reviewer(run = "R2") {
  const d = dirs(run);
  return { owner: owner("reviewer", run), cwd: d.snapshot, folders: { read: [d.snapshot, d.home], write: [d.home] }, reportPath: d.report };
}
const grantsOf = (plan: ReturnType<typeof planSandbox>) => plan.grants.map((g) => [g.path, g.access]);

test("every identity is new: one name per program, of NEXUS's own form, with no capability", () => {
  const names = new Set(Array.from({ length: 200 }, () => sandboxName("0a1b2c3d", "implementer")));
  assert.equal(names.size, 200);
  for (const name of names) {
    assert.match(name, SANDBOX_NAME);
    assert.ok(name.length <= 64, "Windows allows 64 characters");
    assert.ok(name.startsWith("NEXUS.0a1b2c3d.i."), name);
  }
  assert.match(sandboxName("0a1b2c3d", "reviewer"), /^NEXUS\.0a1b2c3d\.v\./);
  assert.throws(() => sandboxName("not hex!", "implementer"), { code: "ISOLATION_UNAVAILABLE" });
  assert.deepEqual(SANDBOX_CAPABILITIES, []);
});

test("an implementer is granted its workspace and its temporary folder; a reviewer only reads its snapshot", () => {
  const d1 = dirs("R1"), d2 = dirs("R2");
  const i = planSandbox(implementer(), sandboxName("0a1b2c3d", "implementer"));
  assert.deepEqual(grantsOf(i), [[workspace, "write"], [d1.home, "write"], [d1.runtime, "read"]]);
  assert.deepEqual(i.capabilities, []);
  assert.deepEqual(grantsOf(planSandbox(implementer("R1", workspace, false), "n")), [[workspace, "read"], [d1.home, "write"], [d1.runtime, "read"]]);
  const v = planSandbox(reviewer(), sandboxName("0a1b2c3d", "reviewer"));
  assert.deepEqual(grantsOf(v), [[d2.snapshot, "read"], [d2.home, "write"], [d2.runtime, "read"]]);
  assert.equal(conflicting(i.grants, v.grants), false, "a review and an implementation share no folder");
});

test("nothing else is ever granted", () => {
  const d = dirs("R1");
  const other = dirs("R9");
  const extras: Array<[string, string]> = [
    ["the execution root", root], ["the runs folder", join(root, "runs")], ["its own run folder", d.runDir],
    ["its reports", join(d.runDir, "control")], ["git's home", join(d.runDir, "git-home")], ["git's work tree", join(d.runDir, "git-tree")],
    ["its browser's profile", join(d.runDir, "browser-1")], ["the evidence", join(root, "evidence", "P1", "R1")],
    ["git data", join(root, "git")], ["worktrees", join(root, "worktrees", "P1")], ["host locks", join(root, "hosts")],
    ["all workspaces", join(root, "workspaces")], ["another project's workspace", join(root, "workspaces", "P2")],
    ["another run's temporary folder", other.home], ["another run's snapshot", other.snapshot],
    ["NEXUS's operational data", join(process.cwd(), "var", "operational")], ["the credential store's folder", join(process.cwd(), "var", "native")],
    ["the job host's folder", join(process.cwd(), "var", "jobhost")], ["the sandbox records", join(process.cwd(), "var", "sandbox")],
    ["a path that climbs out", join(d.home, "..", "..", "R9", "home")],
  ];
  for (const [what, path] of extras) {
    for (const folders of [{ read: [workspace, d.home, path], write: [d.home] }, { read: [workspace, d.home], write: [d.home, path] }]) {
      assert.throws(() => planSandbox({ owner: owner("implementer"), cwd: workspace, folders, reportPath: d.report }, "n"), { code: "ISOLATION_UNAVAILABLE" }, what);
    }
  }
  const r = dirs("R2");
  assert.throws(() => planSandbox({ ...reviewer(), folders: { read: [r.snapshot, r.home], write: [r.home, r.snapshot] } }, "n"), { code: "ISOLATION_UNAVAILABLE" }, "a reviewer's snapshot is never writable");
  assert.throws(() => planSandbox({ ...reviewer(), folders: { read: [r.snapshot, r.home, workspace], write: [r.home] } }, "n"), { code: "ISOLATION_UNAVAILABLE" }, "a reviewer never sees the workspace itself");
  assert.throws(() => planSandbox({ owner: owner("architect"), cwd: workspace, folders: { read: [workspace], write: [] }, reportPath: d.report }, "n"), { code: "ISOLATION_UNAVAILABLE" });
});

test("a workload that is not laid out like a run of NEXUS is refused", () => {
  const d = dirs("R1");
  for (const reportPath of [join(root, "report.json"), join(d.runDir, "report.json"), join(dirs("R2").runDir, "control", "x.json")]) {
    assert.throws(() => planSandbox({ ...implementer(), reportPath }, "n"), { code: "ISOLATION_UNAVAILABLE" }, reportPath);
  }
  assert.throws(() => planSandbox({ ...implementer(), cwd: d.home }, "n"), { code: "ISOLATION_UNAVAILABLE" });
});

test("two programs conflict when one may write what the other can touch", () => {
  const w = (path: string) => [{ path, access: "write" as const }];
  const r = (path: string) => [{ path, access: "read" as const }];
  assert.equal(conflicting(w(workspace), w(workspace)), true);
  assert.equal(conflicting(w(workspace), r(join(workspace, "src"))), true);
  assert.equal(conflicting(r(root), w(workspace)), true);
  assert.equal(conflicting(r(workspace), r(workspace)), false);
  assert.equal(conflicting(w(workspace), w(join(root, "workspaces", "P10"))), false);
});
