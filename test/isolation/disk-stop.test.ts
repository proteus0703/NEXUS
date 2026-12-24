// NEXUS-08 (D5, R4): the job host looks at how much the job has written every few milliseconds and stops the program
// without waiting for NEXUS's next look at the folders. This is detection after the fact, not a disk quota: Windows gives a
// job none, and every figure here allows for what is written before the stop.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ProcessSupervisor, baseEnv, type ProcessSpec } from "../../src/execution/process.ts";
import { buildJobhost, jobSpec, readJobReport, type JobSettings } from "../../src/isolation/jobhost.ts";
import { combineLimits } from "../../src/isolation/limits.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner, setup } from "../execution/helpers.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const MB = 1024 * 1024;

const supervisor = new ProcessSupervisor();
const work = tempDir("disk-stop-");
after(async () => { await supervisor.terminateAll(); work.cleanup(); });

// Every writer here is capped by its own argument: nothing can fill the disk, whatever the limit under test does.
const PRELUDE = `const fs = require("node:fs"); const chunk = Buffer.alloc(1 << 20, 1);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);`;
/** Grows one file, up to argv[1] MB, at most about 400 MB a second. */
const GROW = `${PRELUDE} const fd = fs.openSync("big", "w"); const t = performance.now();
for (let i = 0; i < Number(process.argv[1]); i++) { fs.writeSync(fd, chunk); while (performance.now() - t < i * 2.5) pause(1); }
console.log("wrote all of it");`;
/** Writes the same 4 MB file argv[1] times over. */
const REWRITE = `${PRELUDE} const four = Buffer.alloc(4 << 20, 1);
for (let i = 0; i < Number(process.argv[1]); i++) { fs.writeFileSync("same", four); pause(2); }
console.log("wrote all of it");`;
/** As GROW, into a file that has no name any more: no walk of the folder finds it. */
const UNNAMED = GROW.replace(`const t = performance.now();`, `fs.unlinkSync("big"); const t = performance.now();`);

let runs = 0;
async function confined(script: string, mb: number, disk: JobSettings["disk"]) {
  const built = await buildJobhost(supervisor, { dir: join(work.dir, "helper") });
  assert.ok(built.ok);
  const dir = join(work.dir, `run-${++runs}`);
  const inside = join(dir, "inside");
  mkdirSync(inside, { recursive: true });
  const report = join(dir, "report.json");
  const inner: ProcessSpec = { executable: process.execPath, args: ["-e", script, String(mb)], cwd: inside, env: baseEnv(inside), owner: owner(), kind: "command", timeoutMs: 60_000 };
  const settings: JobSettings = { memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 60_000, token: "restricted-low", writable: [inside], reportPath: report, disk };
  const result = await supervisor.start(jobSpec(built.exe, inner, settings)).done;
  const big = join(inside, "big");
  return { result, report: readJobReport(report)!, bytes: existsSync(big) ? statSync(big).size : 0, inside };
}

test("a program that grows its folder past the ceiling is stopped by the job host", { skip, timeout: 120_000 }, async () => {
  const run = await confined(GROW, 512, { holds: 0, ceiling: 32 * MB, writes: 1024 * MB });
  assert.equal(run.report.endedBy, "disk", run.result.stderr);
  assert.equal(run.report.diskStop, "growth");
  assert.doesNotMatch(run.result.stdout, /wrote all of it/);
  assert.ok(run.bytes >= 32 * MB, "it was not stopped before the ceiling");
  assert.ok(run.bytes < 128 * MB, `it was stopped soon after the ceiling, at ${Math.round(run.bytes / MB)} MB`);
});

test("what the folders held already counts towards the ceiling", { skip, timeout: 120_000 }, async () => {
  const run = await confined(GROW, 512, { holds: 30 * MB, ceiling: 32 * MB, writes: 1024 * MB });
  // The folder here is empty, whatever was said of it: what is measured decides, not the bytes written.
  assert.equal(run.report.diskStop, "growth");
  assert.ok(run.bytes > 31 * MB && run.bytes < 128 * MB, `${Math.round(run.bytes / MB)} MB`);
});

test("writing much without growing is not stopped", { skip, timeout: 120_000 }, async () => {
  const run = await confined(REWRITE, 64, { holds: 0, ceiling: 16 * MB, writes: 1024 * MB });
  assert.equal(run.result.exitCode, 0, run.result.stderr);
  assert.equal(run.report.endedBy, null);
  assert.match(run.result.stdout, /wrote all of it/);
});

test("data in a file that was removed while open is held to the ceiling on what is written in all", { skip, timeout: 120_000 }, async () => {
  const run = await confined(UNNAMED, 512, { holds: 0, ceiling: 32 * MB, writes: 96 * MB });
  assert.equal(run.report.endedBy, "disk", run.result.stderr);
  assert.equal(run.report.diskStop, "volume");
  assert.doesNotMatch(run.result.stdout, /wrote all of it/);
});

test("through the product, the run is stopped close to its limit and its record says by what, and that it is no quota", { skip, timeout: 120_000 }, async () => {
  const s = setup({ limits: () => combineLimits({ diskMb: 32 }) });
  s.host.createWorkspace("P1", { "fill.cjs": GROW.replace("process.argv[1]", "process.argv[2]"), "idle.cjs": "" });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "fill.cjs", args: ["512"] });
  const usage = s.host.records({ kind: "process" }).at(-1)!.usage!;
  assert.equal(result.outcome, "failed");
  assert.equal(usage.endedBy, "disk");
  assert.deepEqual(usage.diskControl, { hardQuota: false, watch: "write-counter and samples", stoppedBy: "write-counter" });
  assert.ok(usage.diskMb! > 32 && usage.diskMb! < 160, `${usage.diskMb} MB`);
  await s.cleanup();
});
