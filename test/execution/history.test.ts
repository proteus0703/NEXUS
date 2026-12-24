// NEXUS-08 (R4): what git keeps lies outside the folders a program's disk limit counts, and a run that commits, rewrites
// and commits again adds to it without its folders growing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { combineLimits } from "../../src/isolation/limits.ts";
import type { ExecutionSession, GitOp } from "../../src/execution/types.ts";
import { owner, setup } from "./helpers.ts";

async function ok(session: ExecutionSession, op: GitOp): Promise<void> {
  const r = await session.git(op);
  assert.equal(r.outcome, "succeeded", `${op.op}: ${r.stderr}`);
}
/** About 1.5 MB that git cannot make much smaller. */
const noise = (): string => randomBytes(1_200_000).toString("base64");
const full = { code: "LIMIT_REACHED", message: /history and worktrees have grown by more than 1 MB/ };

test("what a run adds to git's history and worktrees is held to the disk limit", { timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 1 }) });
  s.host.createWorkspace("P1", { "package.json": `{"type":"module"}` });
  const session = await s.host.openSession(owner());
  await ok(session, { op: "init" });
  session.writeFile("big.txt", noise());
  await ok(session, { op: "commit", message: "one" }); // nothing was added before it: this one may go past
  session.writeFile("big.txt", noise());
  await assert.rejects(session.git({ op: "commit", message: "two" }), full);
  await assert.rejects(session.git({ op: "worktree-add", name: "extra", branch: "main" }), full);
  await ok(session, { op: "status" }); // reading adds nothing
  // Each run has its own allowance: across runs the history is not bounded.
  const next = await s.host.openSession(owner("P1", "implementer", "RUN-next"));
  await ok(next, { op: "commit", message: "two, by the next run" });
  await s.cleanup();
});
