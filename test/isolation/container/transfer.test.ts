// Controlled file transfer: what is copied into a container, the collector that runs inside it, and how NEXUS takes back
// only what it has checked. Everything a container hands back is treated as hostile.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProcessSupervisor, baseEnv } from "../../../src/execution/process.ts";
import { ENTRY_SCRIPT } from "../../../src/isolation/container/guest.ts";
import { readSingleFile } from "../../../src/isolation/container/tar.ts";
import { applyBundle, parseBundle, stageInputs, type Bundle } from "../../../src/isolation/container/transfer.ts";
import { tempDir } from "../../../testkit/tmp.ts";
import { makeTar } from "./make-tar.ts";

const t = tempDir("ctr-transfer-");
const supervisor = new ProcessSupervisor();
after(async () => { await supervisor.terminateAll(); t.cleanup(); });
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };
const BOUNDS = { files: 50, inputBytes: 1024 * 1024, outputBytes: 64 * 1024 };
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

let count = 0;
function folder(files: Record<string, string> = {}): string {
  const root = join(t.dir, `f${++count}`);
  mkdirSync(root, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}
const bundleText = (files: Array<[string, string]>, removed: string[] = [], extra: Record<string, unknown> = {}): Buffer =>
  Buffer.from(JSON.stringify({ version: 1, files: files.map(([path, text]) => ({ path, data: Buffer.from(text).toString("base64") })), removed, skipped: [], ...extra }));

test("what goes in is a copy of the folder, with the hashes of what was sent and the two programs NEXUS adds", async () => {
  const source = folder({ "a.js": "one", "lib/b.js": "two" });
  const staged = await stageInputs(source, folder(), BOUNDS);
  assert.equal(readFileSync(join(staged.folder, "work", "lib", "b.js"), "utf8"), "two");
  assert.deepEqual([...staged.sent], [["a.js", sha256("one")], ["lib/b.js", sha256("two")]]);
  assert.deepEqual(JSON.parse(readFileSync(join(staged.folder, "nexus", "manifest.json"), "utf8")), { maxFiles: 50, maxBytes: 65536, files: Object.fromEntries(staged.sent) });
  assert.equal(readFileSync(join(staged.folder, "nexus", "entry.sh"), "utf8"), ENTRY_SCRIPT);
  assert.doesNotMatch(ENTRY_SCRIPT, /\r/, "a shell reads a carriage return as part of the line");
  assert.ok(existsSync(join(staged.folder, "nexus", "collect.mjs")));
});

test("a folder with a link, too many files or too much in it is not copied at all", async () => {
  const outside = folder({ "secret.txt": "host" });
  const linked = folder({ "a.js": "one" });
  symlinkSync(outside, join(linked, "out"), "junction");
  await assert.rejects(() => stageInputs(linked, folder(), BOUNDS), { code: "WORKSPACE_REFUSED", message: /link/ });
  await assert.rejects(() => stageInputs(folder({ a: "1", b: "2", c: "3" }), folder(), { ...BOUNDS, files: 2 }), { code: "WORKSPACE_REFUSED" });
  await assert.rejects(() => stageInputs(folder({ a: "x".repeat(100) }), folder(), { ...BOUNDS, inputBytes: 50 }), { code: "WORKSPACE_REFUSED" });
});

test("only one ordinary file of the expected name is read out of a tar stream", () => {
  const data = Buffer.from("content");
  assert.deepEqual(readSingleFile(makeTar([{ name: "bundle.json", data }]), "bundle.json", 1024), data);
  assert.deepEqual(readSingleFile(makeTar([{ name: "PaxHeaders/bundle.json", data: Buffer.from("20 mtime=1700000000\n"), type: "x" }, { name: "bundle.json", data }]), "bundle.json", 1024), data);
  for (const [tar, why] of [
    [makeTar([{ name: "bundle.json", type: "2" }]), "a link"],
    [makeTar([{ name: "bundle.json", type: "5" }]), "a folder"],
    [makeTar([{ name: "other.json", data }]), "another name"],
    [makeTar([{ name: "../bundle.json", data }]), "a path"],
    [makeTar([{ name: "bundle.json", data }, { name: "bundle.json", data }]), "two files"],
    [makeTar([{ name: "x", data: Buffer.from("24 path=../../evil.json\n"), type: "x" }, { name: "bundle.json", data }]), "a name put in place of the header's"],
    [makeTar([{ name: "bundle.json", data: Buffer.alloc(2048) }]), "too much"],
    [makeTar([{ name: "bundle.json", data }]).subarray(0, 515), "cut off"],
    [makeTar([]), "nothing"],
    [Buffer.from("not a tar stream".repeat(100)), "no header"],
  ] as const) assert.throws(() => readSingleFile(tar, "bundle.json", 1024), { code: "PATH_REFUSED" }, why);
});

test("a bundle that names anything outside the folder, or that Windows would read as something else, is refused whole", () => {
  assert.deepEqual(parseBundle(bundleText([["lib/a.js", "x"]], ["old.js"]), BOUNDS), { files: [{ path: "lib/a.js", data: Buffer.from("x") }], removed: ["old.js"], skipped: [] });
  for (const name of ["../up.js", "a/../../up.js", "/etc/passwd", "C:/Windows/x", "C:x", "\\\\server\\share\\x", "a.js:stream", "CON", "nul.txt", "trail.", "trail ", ".git/config", "a/.GIT/x", "PROGRA~1", "a//b", ""]) {
    assert.throws(() => parseBundle(bundleText([["ok.js", "x"], [name, "x"]]), BOUNDS), { code: "PATH_REFUSED" }, JSON.stringify(name));
    assert.throws(() => parseBundle(bundleText([], [name]), BOUNDS), { code: "PATH_REFUSED" }, `removed ${JSON.stringify(name)}`);
  }
  for (const [data, why] of [
    [Buffer.from("not json"), "not JSON"],
    [Buffer.from("[]"), "not an object"],
    [bundleText([["a.js", "x"]], [], { version: 2 }), "another version"],
    [Buffer.from(JSON.stringify({ version: 1, files: [{ path: "a", data: "not base64!" }], removed: [] })), "not base64"],
    [Buffer.from(JSON.stringify({ version: 1, files: "none", removed: [] })), "not a list"],
    [bundleText([], [], { problem: "more than the limit" }), "the collector gave up"],
  ] as const) assert.throws(() => parseBundle(data, BOUNDS), { code: /PATH_REFUSED|LIMIT_REACHED/ as unknown as string }, why);
  assert.throws(() => parseBundle(bundleText([["a", "1"], ["b", "2"], ["c", "3"]]), { ...BOUNDS, files: 2 }), { code: "LIMIT_REACHED" });
  assert.throws(() => parseBundle(bundleText([["a", "x".repeat(40)], ["b", "x".repeat(40)]]), { ...BOUNDS, outputBytes: 60 }), { code: "LIMIT_REACHED" });
});

const LIMITS = { maxFiles: 100, maxBytes: 1024 * 1024, maxDepth: 32 };
const bundle = (files: Record<string, string>, removed: string[] = []): Bundle =>
  ({ files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text) })), removed, skipped: [] });

test("new and changed files are written and removed ones removed; files NEXUS did not send are left alone", async () => {
  const target = folder({ "a.js": "one", "gone.js": "two", "kept.js": "three", "old/x.js": "x" });
  const staged = await stageInputs(target, folder(), BOUNDS);
  writeFileSync(join(target, "since.txt"), "made on the host meanwhile");
  const done = await applyBundle(staged, bundle({ "a.js": "changed", "new/deep.js": "made", old: "a file where a folder was" }, ["gone.js", "old/x.js", "since.txt"]), target, folder(), LIMITS);
  assert.deepEqual(done, { written: ["a.js", "new/deep.js", "old"], removed: ["gone.js", "old/x.js"] });
  assert.equal(readFileSync(join(target, "a.js"), "utf8"), "changed");
  assert.equal(readFileSync(join(target, "new", "deep.js"), "utf8"), "made");
  assert.equal(readFileSync(join(target, "old"), "utf8"), "a file where a folder was");
  assert.equal(readFileSync(join(target, "kept.js"), "utf8"), "three");
  assert.equal(readFileSync(join(target, "since.txt"), "utf8"), "made on the host meanwhile", "only what was sent can be removed");
  assert.equal(existsSync(join(target, "gone.js")), false);
});

test("nothing at all is applied when the folder changed meanwhile, holds a link, or two names would be one", async () => {
  const changed = folder({ "a.js": "one", "b.js": "two" });
  const first = await stageInputs(changed, folder(), BOUNDS);
  writeFileSync(join(changed, "b.js"), "edited on the host");
  await assert.rejects(() => applyBundle(first, bundle({ "a.js": "new", "b.js": "new" }), changed, folder(), LIMITS), { code: "WORKSPACE_REFUSED", message: /b\.js/ });
  assert.equal(readFileSync(join(changed, "a.js"), "utf8"), "one");

  const linked = folder({ "a.js": "one" });
  const second = await stageInputs(linked, folder(), BOUNDS);
  const outside = folder({ "victim.txt": "safe" });
  symlinkSync(outside, join(linked, "lib"), "junction");
  await assert.rejects(() => applyBundle(second, bundle({ "lib/victim.txt": "overwritten", "a.js": "new" }), linked, folder(), LIMITS), { code: "WORKSPACE_REFUSED" });
  assert.equal(readFileSync(join(outside, "victim.txt"), "utf8"), "safe");
  assert.equal(readFileSync(join(linked, "a.js"), "utf8"), "one");

  const cased = folder({ "src/a.js": "one" });
  const third = await stageInputs(cased, folder(), BOUNDS);
  for (const files of [{ "src/A.js": "other" }, { "Src/b.js": "other" }, { "n.js": "1", "N.js": "2" }] as Array<Record<string, string>>) {
    await assert.rejects(() => applyBundle(third, bundle(files), cased, folder(), LIMITS), { code: "PATH_REFUSED" }, JSON.stringify(files));
  }
  assert.equal(readFileSync(join(cased, "src", "a.js"), "utf8"), "one");
});

/** A container's two folders as the collector sees them. */
function inside(sent: Record<string, string>, now: Record<string, string>, limits = { maxFiles: 50, maxBytes: 65536 }): { job: string; tmp: string } {
  const root = folder();
  const job = join(root, "job");
  const tmp = join(root, "tmp");
  mkdirSync(join(job, "nexus"), { recursive: true });
  mkdirSync(join(tmp, "work"), { recursive: true });
  mkdirSync(join(tmp, "out"), { recursive: true });
  writeFileSync(join(job, "nexus", "manifest.json"), JSON.stringify({ ...limits, files: Object.fromEntries(Object.entries(sent).map(([k, v]) => [k, sha256(v)])) }));
  for (const [name, content] of Object.entries(now)) {
    mkdirSync(dirname(join(tmp, "work", name)), { recursive: true });
    writeFileSync(join(tmp, "work", name), content);
  }
  return { job, tmp };
}
const COLLECT = join(import.meta.dirname, "..", "..", "..", "src", "isolation", "container", "guest", "collect.mjs");
async function collect({ job, tmp }: { job: string; tmp: string }): Promise<Buffer> {
  const r = await supervisor.start({
    executable: process.execPath, args: [COLLECT], cwd: tmp, env: { ...baseEnv(tmp), NEXUS_JOB: job, NEXUS_TMP: tmp }, owner, kind: "tool", timeoutMs: 30_000,
  }).done;
  assert.equal(r.exitCode, 0, r.stderr);
  return readFileSync(join(tmp, "out", "bundle.json"));
}

test("the collector reports what changed, in an ASCII file NEXUS can check", async () => {
  const at = inside({ "a.js": "one", "b.js": "two", "gone.js": "x" }, { "a.js": "one", "b.js": "changed", "sub/néw.txt": "made" });
  symlinkSync(at.job, join(at.tmp, "work", "link"), "junction");
  const data = await collect(at);
  assert.ok(data.every((byte) => byte < 128), "ASCII only: it travels through a text stream");
  const found = parseBundle(data, BOUNDS);
  assert.deepEqual(found.files.map((f) => [f.path, f.data.toString()]).sort(), [["b.js", "changed"], ["sub/néw.txt", "made"]]);
  assert.deepEqual(found.removed, ["gone.js"]);
  assert.deepEqual(found.skipped, ["link"]);
});

test("the collector takes nothing back when what changed is more than the limit", async () => {
  const data = await collect(inside({}, { "big.bin": "x".repeat(200) }, { maxFiles: 50, maxBytes: 100 }));
  assert.throws(() => parseBundle(data, BOUNDS), { code: "LIMIT_REACHED", message: /limit/ });
  assert.ok(data.length < 500);
});

const GIT_BIN = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "usr", "bin");
const shell = process.platform === "win32" ? join(GIT_BIN, "sh.exe") : "/bin/sh";
const skipShell = existsSync(shell) ? false : "no POSIX shell on this computer";

test("the script a container runs works on a copy, keeps the program's exit code and then collects", { skip: skipShell }, async () => {
  const at = inside({ "run.cjs": "placeholder" }, {});
  const source = `require("node:fs").writeFileSync("made.txt", process.argv[2]); console.log("ran in " + require("node:path").basename(process.cwd())); process.exitCode = 7;`;
  mkdirSync(join(at.job, "work"), { recursive: true });
  writeFileSync(join(at.job, "work", "run.cjs"), source);
  writeFileSync(join(at.job, "nexus", "manifest.json"), JSON.stringify({ maxFiles: 50, maxBytes: 65536, files: { "run.cjs": sha256(source) } }));
  writeFileSync(join(at.job, "nexus", "entry.sh"), ENTRY_SCRIPT);
  writeFileSync(join(at.job, "nexus", "collect.mjs"), readFileSync(COLLECT));
  rmSync(join(at.tmp, "work"), { recursive: true });
  const posix = (path: string): string => path.replaceAll("\\", "/");
  const env = { ...baseEnv(at.tmp), PATH: [process.platform === "win32" ? GIT_BIN : "/usr/bin:/bin", dirname(process.execPath)].join(process.platform === "win32" ? ";" : ":"), NEXUS_JOB: posix(at.job), NEXUS_TMP: posix(at.tmp), NEXUS_BACKSTOP_S: "30" };
  const r = await supervisor.start({ executable: shell, args: [posix(join(at.job, "nexus", "entry.sh")), "run.cjs", "an argument with spaces; $(not run)"], cwd: at.tmp, env, owner, kind: "tool", timeoutMs: 60_000 }).done;
  assert.equal(r.exitCode, 7, r.stderr);
  assert.equal(r.stdout.trim(), "ran in work");
  const found = parseBundle(readFileSync(join(at.tmp, "out", "bundle.json")), BOUNDS);
  assert.deepEqual(found.files.map((f) => [f.path, f.data.toString()]), [["made.txt", "an argument with spaces; $(not run)"]]);
  assert.equal(readFileSync(join(at.job, "work", "run.cjs"), "utf8"), source);
});
