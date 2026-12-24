// NEXUS itself ends in the middle of a provider run. SYNTHETIC provider and owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { answer } from "../../testkit/rig.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { nexusWorld, P } from "../../testkit/provider/world.ts";

const HOST = fileURLToPath(new URL("./crash-host.ts", import.meta.url));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("after NEXUS is killed the provider is gone, the run is marked interrupted, and only the owner resumes it", async () => {
  const t = tempDir("crash-");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", HOST, t.dir], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => { err += d; });
  try {
    const ready = await new Promise<{ pid: number; assignmentId: string; runId: string }>((resolve, reject) => {
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        out += d;
        const line = /^READY (.+)$/m.exec(out);
        if (line) resolve(JSON.parse(line[1]!) as { pid: number; assignmentId: string; runId: string });
      });
      child.once("exit", (code) => reject(new Error(`the host ended with ${code}: ${err}`)));
    });
    assert.ok(alive(ready.pid), "the provider program is running");
    const gone = new Promise((done) => child.once("exit", done));
    child.kill(); // the process this test started
    await gone;
    for (let i = 0; i < 300 && alive(ready.pid); i++) await new Promise((done) => setTimeout(done, 10));
    assert.ok(!alive(ready.pid), "the provider program did not outlive NEXUS");

    const w = await nexusWorld(t.dir);
    try {
      assert.equal(w.store.run(ready.runId)!.status, "running", "as it was left");
      assert.deepEqual(w.engine.recover().map((r) => [r.assignmentId, r.outcome]), [[ready.assignmentId, "interrupted"]]);
      assert.deepEqual(w.store.recover(), [ready.runId]);
      assert.deepEqual([w.store.run(ready.runId)!.status, w.store.run(ready.runId)!.code], ["interrupted", "INTERRUPTED"]);
      assert.deepEqual(w.store.tokenEvents(ready.runId).map((e) => e.type), ["issued", "revoked"]);
      assert.equal(w.started(), 0, "recovery starts nothing");
      assert.equal(w.engine.get(P, ready.assignmentId)!.state, "INTERRUPTED");

      answer(w.engine, P, ready.assignmentId);
      const after = await w.engine.runToWait(P, ready.assignmentId);
      assert.equal(after.state, "AWAITING_OWNER_APPROVAL", after.blockReason ?? "");
    } finally { await w.cleanup(); }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    t.cleanup();
  }
});
