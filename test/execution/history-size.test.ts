// NEXUS-08, review D (D-4): the limit on what a run adds to the project's git history and worktrees holds when they hold
// very many files: it neither refuses a run that added nothing to speak of nor stops being looked at.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeFolder } from "../../src/cleanup.ts";
import { deepTree } from "../../testkit/deep.ts";
import { combineLimits } from "../../src/isolation/limits.ts";
import type { ExecutionSession, GitOp } from "../../src/execution/types.ts";
import { owner, setup } from "./helpers.ts";

async function ok(session: ExecutionSession, op: GitOp): Promise<void> {
  const r = await session.git(op);
  assert.equal(r.outcome, "succeeded", `${op.op}: ${r.stderr}`);
}

/** Empty files, standing for the many objects and worktree files of an old, busy project. */
function fill(folder: string, count: number): void {
  mkdirSync(folder, { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(folder, `f${i}`), "");
}

async function project() {
  const s = setup({ limits: () => combineLimits({ diskMb: 5 }) });
  s.host.createWorkspace("P1", { "a.txt": "one\n" });
  const first = await s.host.openSession(owner());
  await ok(first, { op: "init" });
  await ok(first, { op: "commit", message: "one" });
  await first.close();
  return { ...s, gitDir: join(s.root, "git", "P1.git"), worktrees: join(s.root, "worktrees", "P1") };
}

test("a history that holds more than 50,000 files is still held to the run's limit", { timeout: 600_000 }, async () => {
  const s = await project();
  fill(join(s.gitDir, "objects", "junk"), 50_100);
  const session = await s.host.openSession(owner("P1", "implementer", "RUN-2"));
  writeFileSync(join(s.root, "workspaces", "P1", "big.bin"), randomBytes(6 * 1024 * 1024));
  await ok(session, { op: "commit", message: "big" });
  session.writeFile("a.txt", "two\n");
  await assert.rejects(session.git({ op: "commit", message: "two" }), { code: "LIMIT_REACHED", message: /grown by more than 5 MB/ });
  await s.cleanup();
});

test("a history and worktrees that together hold more than 50,000 files refuse no run that added nothing", { timeout: 600_000 }, async () => {
  const s = await project();
  fill(join(s.gitDir, "objects", "junk"), 26_000);
  fill(join(s.worktrees, "junk"), 26_000);
  const session = await s.host.openSession(owner("P1", "implementer", "RUN-2"));
  session.writeFile("a.txt", "two\n");
  await ok(session, { op: "commit", message: "two" });
  await s.cleanup();
});

test("a history that cannot be counted is said to be that, and nothing is added to it", { skip: process.platform === "win32" ? false : "Windows paths", timeout: 120_000 }, async () => {
  const s = await project();
  deepTree(join(s.gitDir, "objects", "deep"), 2);
  const session = await s.host.openSession(owner("P1", "implementer", "RUN-2"));
  session.writeFile("a.txt", "two\n");
  await assert.rejects(session.git({ op: "commit", message: "two" }), { code: "LIMIT_REACHED", message: /cannot be counted/ });
  removeFolder(join(s.gitDir, "objects", "deep"));
  await s.cleanup();
});
