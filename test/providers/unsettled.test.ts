// NEXUS-08, the open items of the independent recheck of C-N1: what a run NEXUS did not read
// may have left is asked about until the engine has recorded the question (C-N1b), also after a read that failed without
// a restart (C-N1a), and every file the answer covers is listed (C-N1c). SYNTHETIC scripted providers; no process.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRequest, AgentResponse } from "../../src/agents.ts";
import { runAll } from "../../src/cleanup.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { providerAgent } from "../../src/runner/agent.ts";
import { memoryChanges, watchChanges, type ChangeStore } from "../../src/runner/changes.ts";
import { ProviderStore } from "../../src/runner/store.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { completed, connection, facts, scripted, started, type Step } from "./kit.ts";

interface Rig {
  root: string; host: ExecutionHost; changes: ChangeStore;
  /** The runs the engine has recorded. */
  recorded: Set<string>;
  listed: Map<string, string[]>;
  starts(): number;
  run(runId: string, steps?: Step[]): Promise<AgentResponse>;
  /** As an earlier NEXUS leaves it when it ends during a run: the baseline was taken and never settled. */
  cutOff(): Promise<void>;
}

async function rig(body: (r: Rig) => Promise<void>): Promise<void> {
  const t = tempDir("unsettled-");
  const host = new ExecutionHost({ root: join(t.dir, "exec") });
  const store = new ProviderStore(join(t.dir, "providers.db"));
  try {
    const root = host.createWorkspace("P1", { "src/a.ts": "export const a = 1;\n", "README.md": "as planned\n" });
    const changes = memoryChanges();
    const recorded = new Set<string>();
    const listed = new Map<string, string[]>();
    let script: Step[] = [];
    let starts = 0;
    const agent = providerAgent({
      agentId: "A", role: "implementer", store, host, changes, connection: () => connection(), connections: { facts: (c) => facts(c) },
      adapter: () => { starts += 1; return scripted(script); },
      recorded: (runId) => recorded.has(runId), noteUnsettled: (runId, files) => { listed.set(runId, files); },
    });
    await body({
      root, host, changes, recorded, listed, starts: () => starts,
      run: (runId, steps = [started(), completed({ done: true })]) => {
        script = steps;
        return agent.run({
          runId, sessionId: "SESS-1", projectId: "P1", assignmentId: "A-1", maxTurns: 5, role: "implementer", step: "IMPLEMENTATION",
          context: { requirements: [], workspaceRoot: root, allowedPaths: ["src/"] }, input: { workspace: { root, allowedPaths: ["src/"] } },
        } as unknown as AgentRequest);
      },
      cutOff: async () => { watchChanges(changes, "P1/A-1", await host.workspaceFiles("P1"), () => true, "a NEXUS that is gone"); },
    });
  } finally { await runAll(() => host.close(), () => store.close(), t.cleanup); }
}

test("C-N1b: a question the engine did not record is asked again, and only a recorded one settles the files", async () => {
  await rig(async (r) => {
    await r.cutOff();
    writeFileSync(join(r.root, "README.md"), "written outside the plan by the cut-off run\n");
    const first = await r.run("RUN-1"); // the engine discards this one: paused while the workspace was read
    assert.match(first.reason!, /^UNSETTLED_CHANGES: .*README\.md/);
    const again = await r.run("RUN-2");
    assert.match(again.reason!, /^UNSETTLED_CHANGES: .*README\.md/, JSON.stringify(again));
    assert.equal(r.starts(), 0, "nothing runs until the owner has been asked");
    r.recorded.add("RUN-2");
    const after = await r.run("RUN-3"); // the owner retried: the file is kept
    assert.deepEqual([after.status, after.security, after.changed], ["completed", undefined, undefined]);
  });
});

test("C-N1b: files put back before the next run are not asked about, and the old baseline still holds", async () => {
  await rig(async (r) => {
    await r.cutOff();
    writeFileSync(join(r.root, "README.md"), "written outside the plan\n");
    await r.run("RUN-1");
    writeFileSync(join(r.root, "README.md"), "as planned\n");
    assert.equal((await r.run("RUN-2")).status, "completed");
  });
});

test("C-N1a: after a read that failed without a restart, the next run asks and charges nobody", async () => {
  await rig(async (r) => {
    const read = r.host.workspaceFiles.bind(r.host);
    let reads = 0;
    r.host.workspaceFiles = async (project) => {
      if (++reads === 2) throw new Error("synthetic: the file is held by another program");
      return read(project);
    };
    const failed = await r.run("RUN-1");
    assert.equal(failed.status, "blocked");
    writeFileSync(join(r.root, "NOTES.md"), "added by the owner while the step waited for them\n");
    const next = await r.run("RUN-2");
    assert.deepEqual([next.status, next.unattempted, next.security, next.changed], ["blocked", true, undefined, undefined], JSON.stringify(next));
    assert.match(next.reason!, /^UNSETTLED_CHANGES: .*NOTES\.md/);
  });
});

test("C-N1c: every file the retry would keep is listed, also those the reason has no room for", async () => {
  await rig(async (r) => {
    await r.cutOff();
    for (let i = 0; i < 30; i++) writeFileSync(join(r.root, `build-output-file-number-${String(i).padStart(2, "0")}.log`), "noise\n");
    writeFileSync(join(r.root, "zz-loader.js"), "the file that matters\n");
    const asked = await r.run("RUN-1");
    assert.ok(!asked.reason!.includes("zz-loader.js"), "the reason is short");
    assert.match(asked.reason!, /all 31 are listed under this run in Provider runs/);
    assert.equal(r.listed.get("RUN-1")!.length, 31);
    assert.ok(r.listed.get("RUN-1")!.includes("zz-loader.js"));
  });
});
