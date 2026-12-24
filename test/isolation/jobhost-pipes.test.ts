// R9 (NEXUS-07), the job host's part: a program that talks over pipes on descriptors 3 and 4, as the browser NEXUS
// drives does, run inside a job with memory, processor and process caps, with NEXUS's own token. Node stands in for the
// browser: no browser is started here.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProcessSupervisor, baseEnv, type ProcessHandle, type ProcessSpec } from "../../src/execution/process.ts";
import { buildJobhost, cappedSpec, jobSpec, probeHost, readJobReport, type Caps } from "../../src/isolation/jobhost.ts";
import { tempDir } from "../../testkit/tmp.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
async function until(condition: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("the condition was not met in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const supervisor = new ProcessSupervisor({ maxPerProject: 50, maxTotal: 50 });
const work = tempDir("job-pipes-");
after(async () => { await supervisor.terminateAll(); work.cleanup(); });

let built: Promise<string> | undefined;
const helper = (): Promise<string> => (built ??= buildJobhost(supervisor, { dir: join(work.dir, "build") }).then((b) => {
  assert.ok(b.ok, b.ok ? "" : b.reason);
  return (b as { exe: string }).exe;
}));

/**
 * The child: reads commands from descriptor 3 and answers on descriptor 4, one line each, synchronously as a program
 * that uses these pipes may.
 */
const CHILD = `const fs = require("node:fs"); const cp = require("node:child_process");
const say = (text) => fs.writeSync(4, text + "\\n");
const held = []; const children = [];
let rest = "";
const buffer = Buffer.alloc(65536);
for (;;) {
  let n;
  try { n = fs.readSync(3, buffer, 0, buffer.length, null); } catch (e) { if (e.code === "EOF") break; throw e; }
  if (n === 0) break;
  rest += buffer.toString("utf8", 0, n);
  let at;
  while ((at = rest.indexOf("\\n")) >= 0) {
    const line = rest.slice(0, at); rest = rest.slice(at + 1);
    if (line.startsWith("echo ")) say(line.slice(5));
    else if (line === "who") say(JSON.stringify({ pid: process.pid, cwd: process.cwd(), env: Object.keys(process.env).sort() }));
    else if (line === "hog") { for (let i = 0; i < 128; i++) { held.push(Buffer.alloc(8 * 1024 * 1024, 1)); say("MB " + (i + 1) * 8); } }
    else if (line === "spawn") {
      let refused = 0;
      for (let i = 0; i < 6; i++) {
        try { const c = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true }); c.on("error", () => {}); if (c.pid) children.push(c.pid); else refused++; }
        catch { refused++; }
      }
      say(JSON.stringify({ refused, pids: children }));
    }
    else if (line === "quit") process.exit(0);
  }
}`;

interface Running { handle: ProcessHandle; report: string; said: () => string[]; send(line: string): void; next(count: number): Promise<string[]> }

let n = 0;
async function start(caps: Partial<Caps> = {}, change: (spec: ProcessSpec) => ProcessSpec = (s) => s): Promise<Running> {
  const dir = join(work.dir, `t${++n}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "child.cjs"), CHILD);
  const report = join(dir, "report.json");
  const inner: ProcessSpec = { executable: process.execPath, args: [join(dir, "child.cjs")], cwd: dir, env: baseEnv(dir), owner, kind: "browser", timeoutMs: null, pipes: true };
  const spec = cappedSpec(await helper(), inner, { memoryMb: 1024, cpuPercent: 100, processes: 8, ...caps }, report);
  const handle = supervisor.start(change(spec));
  let text = "";
  handle.fromChild?.on("data", (chunk) => { text += chunk.toString("utf8"); });
  const said = (): string[] => text.split("\n").slice(0, -1);
  return {
    handle, report, said,
    send: (line) => { handle.toChild!.write(`${line}\n`); },
    next: async (count) => { await until(() => said().length >= count); return said().slice(0, count); },
  };
}

test("descriptors 3 and 4 reach the program, which runs with NEXUS's own token and the environment it was given", { skip, timeout: 120_000 }, async () => {
  const child = await start();
  child.send("echo hello through the job host");
  child.send(`echo ${"x".repeat(200_000)}`);
  child.send("who");
  const [hello, long, who] = await child.next(3);
  assert.equal(hello, "hello through the job host");
  assert.equal(long!.length, 200_000);
  const seen = JSON.parse(who!) as { pid: number; cwd: string; env: string[] };
  assert.equal(seen.cwd, join(work.dir, `t${n}`), "the program starts where it was told to, not in the helper's folder");
  const given = Object.keys(baseEnv(seen.cwd)).map((k) => k.toUpperCase());
  assert.deepEqual(seen.env.filter((k) => !given.includes(k.toUpperCase())), [], "nothing is added to the environment");
  assert.equal(child.handle.workerPid(), seen.pid);
  child.send("quit");
  const result = await child.handle.done;
  assert.equal(result.outcome, "exited");
  assert.equal(result.exitCode, 0, result.stderr);
  const report = readJobReport(child.report)!;
  assert.equal(report.state, "exited");
  assert.equal(report.integrity, (await probeHost(supervisor, await helper(), owner)).integrity, "the token is inherited, not lowered");
  assert.ok(report.peakMemoryBytes > 0);
});

test("the memory cap ends a program that talks over the pipes", { skip, timeout: 120_000 }, async () => {
  const child = await start({ memoryMb: 192 });
  child.send("hog");
  const result = await child.handle.done;
  assert.notEqual(result.exitCode, 0);
  const reached = Number(child.said().at(-1)?.split(" ")[1] ?? 0);
  assert.ok(reached > 0 && reached < 192, `reached ${reached} MB`);
  assert.equal(readJobReport(child.report)?.endedBy, "memory");
});

test("the process cap holds, and stopping the program ends the whole tree", { skip, timeout: 120_000 }, async () => {
  const child = await start({ processes: 4 });
  child.send("spawn");
  const [line] = await child.next(1);
  const { refused, pids } = JSON.parse(line!) as { refused: number; pids: number[] };
  assert.ok(pids.length >= 1 && pids.length <= 3, `the program and three more at most, got ${pids.length} more`);
  assert.equal(refused, 6 - pids.length);
  assert.ok(pids.every(isAlive), "they run until the program is stopped");
  const worker = child.handle.workerPid();
  await child.handle.terminate("test over");
  await until(() => ![worker, ...pids].some(isAlive), 5000);
  assert.ok(readJobReport(child.report)?.hits.includes("processes"));
});

test("without the pipes to pass on, nothing is started", { skip, timeout: 60_000 }, async () => {
  const child = await start({}, (spec) => ({ ...spec, pipes: false }));
  const result = await child.handle.done;
  assert.equal(result.exitCode, 97, result.stderr);
  assert.match(readJobReport(child.report)?.error ?? "", /pipes to pass on/);
});

test("an agent's program is never given descriptors 3 and 4, even if NEXUS holds them", { skip, timeout: 60_000 }, async () => {
  const dir = join(work.dir, `t${++n}`);
  mkdirSync(dir);
  const script = `const fs = require("node:fs"); for (const fd of [3, 4]) { try { fs.fstatSync(fd); console.log(fd + " open"); } catch (e) { console.log(fd + " " + e.code); } }`;
  const inner: ProcessSpec = { executable: process.execPath, args: ["-e", script], cwd: dir, env: baseEnv(dir), owner, kind: "command", timeoutMs: 60_000, pipes: true };
  const spec = jobSpec(await helper(), inner, { memoryMb: 512, cpuPercent: 100, processes: 4, durationMs: 30_000, token: "restricted-low", writable: [], reportPath: join(dir, "report.json") });
  const result = await supervisor.start(spec).done;
  assert.equal(result.exitCode, 0, result.stderr);
  assert.match(result.stdout, /^3 EBADF$/m);
  assert.match(result.stdout, /^4 EBADF$/m);
});
