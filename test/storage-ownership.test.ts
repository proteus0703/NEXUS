// ST-1: a folder is NEXUS's only where NEXUS made it and recorded that it did. A name proves nothing. SYNTHETIC: no provider is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { ExecutionService } from "../src/execution/service.ts";
import { tempDir } from "../testkit/tmp.ts";
import { cleanupScratch, scratchDir } from "./ui/harness.ts";

const dirs: string[] = [];
after(async () => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); await cleanupScratch(); });

const put = (root: string, path: string, text = path): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
const OWNERS = [".nexus/settings.json", ".nexus/runs/keep.txt", ".nexus/runs/mine/data.txt"];
const intact = (root: string, when: string): void => {
  for (const path of OWNERS) assert.equal(readFileSync(join(root, path), "utf8"), path, `${path} ${when}`);
  assert.deepEqual(readdirSync(join(root, ".nexus")).sort(), ["runs", "settings.json"], `nothing added to the owner's .nexus ${when}`);
  assert.deepEqual(readdirSync(join(root, ".nexus", "runs")).sort(), ["keep.txt", "mine"], `nothing added to or taken from it ${when}`);
};

test("an owner's own .nexus folder stays theirs through a run, a restart, review, delivery and purge", async () => {
  const t = tempDir("own-nexus-");
  const home = scratchDir();
  dirs.push(home);
  const root = join(home, "app");
  put(root, "src/a.js");
  for (const path of OWNERS) put(root, path);
  const db = openDb(join(t.dir, "nexus.db"));
  let execution = new ExecutionService({ db, root: join(t.dir, "exec") });
  try {
    await execution.useSelectedFolder("P1", root);
    execution.reserveDelivery("P1", "App");
    const review = async (run: string) => {
      const session = await execution.host.openSession({ projectId: "P1", assignmentId: "A-1", runId: run, role: "reviewer" });
      for (const path of OWNERS) assert.equal(readFileSync(join(session.root, path), "utf8"), path, `the Reviewer's copy holds ${path}`);
      return session;
    };
    await (await review("RUN-1")).close();
    intact(root, "after a run");
    assert.deepEqual([...(await execution.host.workspaceFiles("P1")).keys()].sort(), [...OWNERS, "src/a.js"].sort(), "they are part of the work");

    // A run cut off by NEXUS ending, then start-up recovery.
    const cut = await review("RUN-2");
    const copy = cut.root;
    await execution.close();
    execution = new ExecutionService({ db, root: join(t.dir, "exec") });
    execution.host.recover();
    intact(root, "after a restart");
    assert.equal(existsSync(copy), false, "NEXUS's own leftover is gone");

    const delivered = await execution.deliver("P1", "App", { assignmentId: "A-1", candidateId: "c1", unchanged: () => true });
    assert.equal(delivered!.state, "complete", delivered!.problem);
    for (const path of OWNERS) assert.equal(readFileSync(join(root, "App_Complete", path), "utf8"), path, `delivered ${path}`);
    const plan = await execution.purgePlan("P1");
    assert.ok(plan.length > 0 && plan.every((f) => !f.path.startsWith(".nexus/")), JSON.stringify(plan));
    await execution.purge("P1");
    intact(root, "after purge");
  } finally { await execution.close(); db.close(); t.cleanup(); }
});
