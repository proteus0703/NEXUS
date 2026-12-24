// Part of demo/local-execution.ts: a NEXUS process that is killed in the middle of a run, to show recovery. It starts an
// implementation run, waits until the run has a browser open, says which processes are running, and then stops
// responding (it freezes itself) until the demonstration kills it.
import { writeSync } from "node:fs";
import { openCrashWorld, CRASH_PROJECT } from "./interrupt-world.ts";

const [dir = ""] = process.argv.slice(2);
const w = openCrashWorld(dir);
const root = w.service.createDemoWorkspace(CRASH_PROJECT);
const assignment = w.prepare(root);
w.engine.start(CRASH_PROJECT, assignment);
await w.engine.runToWait(CRASH_PROJECT, assignment);
w.approve(assignment);
const running = w.engine.step(CRASH_PROJECT, assignment);
for (let i = 0; i < 1500; i++) {
  const list = w.service.supervisor.list();
  if (list.some((p) => p.kind === "browser")) {
    writeSync(1, `READY ${JSON.stringify(list.map((p) => ({ kind: p.kind, pid: p.pid })))}\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); // frozen with everything still running
    process.exit(3); // only reached if nobody killed it
  }
  await new Promise((r) => setTimeout(r, 10));
}
await running;
writeSync(1, "NO-BROWSER\n");
process.exit(2);
