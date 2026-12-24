// NEXUS-09 (D-3): a switch that was cut off while its files were being written is found again, the workspace is compared
// with what the switch was going to do, and a mixture of the two branches blocks the project until the owner chooses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findGit } from "../../src/execution/discovery.ts";
import { ExecutionHost } from "../../src/execution/host.ts";
import { compareWithSwitch } from "../../src/execution/switch-state.ts";
import { asideName, fileHashesAsync, planChanges, keepCopy } from "../../src/execution/workspace.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner, until } from "./helpers.ts";

async function switching() {
  const t = tempDir("switch-state-");
  const to = join(t.dir, "workspace"), from = join(t.dir, "branch");
  mkdirSync(to);
  mkdirSync(from);
  for (const [name, text] of [["a", "old a"], ["b", "old b"], ["gone", "old gone"]]) writeFileSync(join(to, name!), text!);
  for (const [name, text] of [["a", "new a"], ["b", "new b"], ["new", "new new"]]) writeFileSync(join(from, name!), text!);
  const before = await fileHashesAsync(to);
  const changes = await planChanges(before, from, to);
  const plan = { from: "main", to: "other", token: changes.token, ...changes.plan };
  return { to, from, changes, plan, cleanup: t.cleanup };
}
/** A file's text; null when it is not there, or the writer has it to itself at this moment. */
const read = (path: string): string | null => {
  try { return readFileSync(path, "utf8"); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EBUSY" || code === "EPERM") return null;
    throw e;
  }
};

test("D-3: a workspace the switch has not touched is on the branch it left, one it has finished is on the other", async () => {
  const s = await switching();
  try {
    assert.deepEqual(await compareWithSwitch(s.to, s.plan), { side: "from", differing: [], kept: [] });
    s.changes.apply();
    assert.deepEqual(await compareWithSwitch(s.to, s.plan), { side: "to", differing: [], kept: [] });
  } finally { s.cleanup(); }
});

test("D-3: a workspace holding files of both branches is mixed, and the comparison changes nothing in it", async () => {
  const s = await switching();
  try {
    writeFileSync(join(s.to, "a"), "new a");
    const found = await compareWithSwitch(s.to, s.plan);
    assert.equal(found.side, "mixed");
    assert.equal(read(join(s.to, "a")), "new a");
    assert.equal(read(join(s.to, "b")), "old b");
  } finally { s.cleanup(); }
});

test("D-3: a file somebody else changed meanwhile is named and left alone", async () => {
  const s = await switching();
  try {
    writeFileSync(join(s.to, "b"), "the owner's");
    const found = await compareWithSwitch(s.to, s.plan);
    assert.equal(found.side, "mixed");
    assert.deepEqual(found.differing, ["b"]);
    assert.equal(read(join(s.to, "b")), "the owner's");
  } finally { s.cleanup(); }
});

test("D-3: a file cut off while it was moved aside gets its name back", async () => {
  const s = await switching();
  try {
    renameSync(join(s.to, "a"), asideName(join(s.to, "a"), s.plan.token));
    assert.deepEqual(await compareWithSwitch(s.to, s.plan), { side: "from", differing: [], kept: [] });
    assert.equal(read(join(s.to, "a")), "old a");
    assert.deepEqual(readdirSync(s.to).sort(), ["a", "b", "gone"]);
  } finally { s.cleanup(); }
});

test("D-3: a copy left aside beside the written file goes when it is the old content, and stays when it is not", async () => {
  const s = await switching();
  try {
    writeFileSync(asideName(join(s.to, "a"), s.plan.token), "old a");
    writeFileSync(join(s.to, "a"), "new a");
    writeFileSync(asideName(join(s.to, "b"), s.plan.token), "written through an open file");
    writeFileSync(join(s.to, "b"), "new b");
    const found = await compareWithSwitch(s.to, s.plan);
    assert.equal(existsSync(asideName(join(s.to, "a"), s.plan.token)), false);
    assert.equal(read(asideName(join(s.to, "b"), s.plan.token)), "written through an open file");
    assert.deepEqual(found.kept, [`b.nexus-switch-${s.plan.token}`]);
    assert.equal(found.side, "mixed");
  } finally { s.cleanup(); }
});

const CRASH = join(dirname(fileURLToPath(import.meta.url)), "switch-crash-host.ts");

test("D-3: NEXUS killed while writing a switch: the project stays blocked until the owner chooses, and no file is touched", { timeout: 300_000 }, async () => {
  const git = findGit();
  assert.ok(git);
  const t = tempDir("switch-kill-");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CRASH, t.dir, git], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { out += d.toString(); });
  const exited = new Promise<void>((resolve) => { child.on("close", () => resolve()); });
  const ws = join(t.dir, "workspaces", "P1");
  try {
    await until(() => out.includes("SWITCHING"), 200_000);
    // The switch is from `other` back to `main`: killed once the first file of `main` shows.
    const main = (): boolean => { for (let i = 0; i < 2000; i += 100) if (read(join(ws, `f${i}`)) === "main\n") return true; return false; };
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 100_000;
      const watch = (): void => {
        // Thrown from here it would reach nobody, and the child would be left running.
        try {
          if (main()) { child.kill("SIGKILL"); resolve(); }
          else if (Date.now() > deadline) reject(new Error(`no file was switched: ${out}`));
          else setImmediate(watch);
        } catch (e) { reject(e as Error); }
      };
      watch();
    });
  } finally { child.kill("SIGKILL"); await exited; }

  const files = (): string[] => Array.from({ length: 2000 }, (_, i) => read(join(ws, `f${i}`)) ?? "gone");
  const left = files();
  assert.ok(left.includes("main\n") && left.includes("other\n"), "the workspace holds both branches");

  const host = new ExecutionHost({ root: t.dir, gitExecutable: git });
  try {
    host.recover();
    await assert.rejects(host.openSession(owner()), /WORKSPACE_REFUSED|holds files of both/);
    const state = await host.unfinishedSwitch("P1");
    assert.deepEqual([state?.from, state?.to], ["other", "main"]);
    await assert.rejects(host.resolveSwitch("P1", "third"), /other|main/);
    await host.resolveSwitch("P1", "other");
    assert.equal(await host.unfinishedSwitch("P1"), null);
    const session = await host.openSession(owner("P1", "implementer", "RUN-2"));
    const restored = files().filter((_, i) => left[i] !== "gone");
    assert.deepEqual(restored, left.filter((text) => text !== "gone"), "no file was rewritten");
    const status = await session.git({ op: "status" });
    assert.equal(status.outcome, "succeeded", status.stderr);
    assert.match(status.stdout, /other/);
    const commit = await session.git({ op: "commit", message: "kept by the owner's choice" });
    assert.equal(commit.outcome, "succeeded", commit.stderr);
  } finally { await host.close(); t.cleanup(); }
});

test("D-3: a file cut off after its original was stored and before the new one was written gets the original back", async () => {
  const s = await switching();
  try {
    const [rel] = s.plan.written.find(([, was]) => was !== null)!;
    keepCopy(join(s.to, rel), join(s.to, "..", ".switch-kept", s.plan.token), rel);
    assert.deepEqual(await compareWithSwitch(s.to, s.plan), { side: "from", differing: [], kept: [] });
  } finally { s.cleanup(); }
});

test("D-3: an aside file that cannot be stored stays, is listed, and the workspace counts as mixed", async () => {
  const s = await switching();
  try {
    const [rel] = s.plan.written.find(([, was]) => was !== null)!;
    copyFileSync(join(s.to, rel), asideName(join(s.to, rel), s.plan.token));
    writeFileSync(join(s.to, "..", ".switch-kept"), "retention unavailable");
    const found = await compareWithSwitch(s.to, s.plan);
    assert.deepEqual([found.side, found.kept], ["mixed", [asideName(rel, s.plan.token)]]);
  } finally { s.cleanup(); }
});
