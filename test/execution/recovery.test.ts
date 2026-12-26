// What a new host finds when an earlier one died with work unfinished.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { Ledger } from "../../src/execution/ledger.ts";
import { recoverWork } from "../../src/execution/recovery.ts";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { ProcessSupervisor, baseEnv } from "../../src/execution/process.ts";
import { isAlive, owner, setup, until } from "./helpers.ts";

const CRASH_HOST = join(dirname(fileURLToPath(import.meta.url)), "crash-host.ts");

/** Starts a host in another process, waits until it has work running, and kills it as a crash would. */
async function crashedHost() {
  const s = setup();
  await s.host.close(); // the root now belongs to the other process
  const supervisor = new ProcessSupervisor();
  const child = supervisor.start({
    executable: process.execPath, args: ["--disable-warning=ExperimentalWarning", CRASH_HOST, s.root], cwd: s.dir, env: baseEnv(s.dir),
    owner: owner("TEST"), kind: "tool", timeoutMs: 60_000,
  });
  await until(() => child.output().stdout.includes("READY "), 30_000).catch(() => assert.fail(child.output().stderr));
  const [serverPid] = JSON.parse(child.output().stdout.split("READY ")[1]!) as number[];
  return { s, serverPid: serverPid!, child, kill: async () => {
    // The host alone, at once: ending its programs first gives it time to record that they ended. They die with it.
    process.kill(child.pid, "SIGKILL");
    await child.done;
    await until(() => !isAlive(serverPid!));
  } };
}

test("work of a dead host becomes 'interrupted', its run folders go, and nothing is restarted", async () => {
  const c = await crashedHost();
  await c.kill();
  const host = c.s.open();
  assert.equal(host.records().filter((r) => r.outcome === "running").length, 3, "two sessions and a server");
  assert.ok(existsSync(join(c.s.root, "runs", "RUN-impl")));
  mkdirSync(join(c.s.root, "runs", "RUN-unknown"));
  const report = host.recover();
  assert.deepEqual(report.interrupted.map((r) => [r.kind, r.runId]).sort(), [["process", "RUN-impl"], ["session", "RUN-impl"], ["session", "RUN-review"]]);
  assert.deepEqual(report.removedRunDirs.sort(), ["RUN-impl", "RUN-review", "RUN-unknown"]);
  assert.deepEqual(report.stillAlive, []);
  assert.equal(host.records().filter((r) => r.outcome === "running").length, 0);
  assert.equal(host.records().filter((r) => r.outcome === "interrupted").length, 3);
  assert.ok(host.records({ kind: "recovery" }).length >= 2);
  assert.deepEqual(readdirSync(join(c.s.root, "runs")), []);
  assert.equal(host.activeSessions().length, 0);
  assert.equal(host.records({ kind: "process" }).length, 1, "nothing was started again");
  assert.equal(readdirSync(join(c.s.root, "hosts")).filter((f) => f.endsWith(".lock")).length, 1, "only this host's lock is left");
  assert.deepEqual(host.recover(), { interrupted: [], removedRunDirs: [], stillAlive: [] });
  const again = await host.openSession({ ...owner(), runId: "RUN-impl" });
  assert.deepEqual(again.listFiles(), ["package.json", "server.js"]);
  await c.s.cleanup();
});

test("a recorded process id that still answers is reported and left alone", async () => {
  const c = await crashedHost();
  await c.kill();
  // As if the operating system had given the id to another program: this test process.
  const db = new DatabaseSync(join(c.s.root, "execution.db"));
  db.prepare("UPDATE records SET pid = ? WHERE kind = 'process'").run(process.pid);
  db.close();
  const report = c.s.open().recover();
  assert.deepEqual(report.stillAlive.map((r) => r.pid), [process.pid]);
  assert.equal(report.stillAlive[0]!.outcome, "interrupted");
  assert.equal(isAlive(process.pid), true);
  await c.s.cleanup();
});

test("the work of a host that is still running is not touched, in this process or another", async () => {
  const c = await crashedHost();
  const other = c.s.open();
  assert.deepEqual(other.recover(), { interrupted: [], removedRunDirs: [], stillAlive: [] });
  assert.ok(existsSync(join(c.s.root, "runs", "RUN-impl")));
  assert.equal(isAlive(c.serverPid), true);
  await c.kill();
  const third = c.s.open();
  await other.openSession({ ...owner(), runId: "RUN-mine" });
  assert.equal(third.recover().interrupted.length, 3);
  assert.deepEqual(readdirSync(join(c.s.root, "runs")), ["RUN-mine"]);
  await c.s.cleanup();
});

// LQ-3: what a provider wrote as temporary files for a run that was cut off goes with that run's folder.
test("an interrupted run's temporary folder is removed with its run folder; an active run's, an unknown one and other files are not", async () => {
  const c = await crashedHost();
  const storage = join(c.s.dir, "store");
  for (const dir of ["temp/RUN-impl", "temp/RUN-unknown", "runs/RUN-impl", "cache/kept"]) {
    mkdirSync(join(storage, dir), { recursive: true });
    writeFileSync(join(storage, dir, "scratch.tmp"), "temporary");
  }
  writeFileSync(join(storage, "temp", "notes.txt"), "not a folder");
  const ledger = new Ledger(join(c.s.root, "execution.db"), "HOST-test", () => new Date());
  const recover = async () => { const found = recoverWork(c.s.root, ledger, 1000, [storage]); await found.removal; return found.report; };
  try {
    await recover();
    assert.ok(existsSync(join(storage, "temp", "RUN-impl", "scratch.tmp")), "the run is still at work");
    await c.kill();
    const report = await recover();
    assert.ok(report.removedRunDirs.includes("RUN-impl"));
    assert.equal(report.removedRunDirs.filter((name) => name === "RUN-impl").length, 2, "its run folder here and in NEXUS's own place; the temporary folder is not counted again");
    assert.deepEqual(readdirSync(join(storage, "temp")).sort(), ["RUN-unknown", "notes.txt"]);
    assert.deepEqual(readdirSync(join(storage, "runs")), []);
    assert.deepEqual(readdirSync(join(storage, "removing")), []);
    assert.ok(existsSync(join(storage, "cache", "kept", "scratch.tmp")));
  } finally { ledger.close(); await c.s.cleanup(); }
});
