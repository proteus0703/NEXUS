// R17 (NEXUS-07): labelling a writable folder must not fail because a program of the run is busy in it, or because a path
// in it is longer than 260 characters. The refusals that protect what lies outside stay (test/isolation/jobhost.test.ts).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProcessSupervisor, baseEnv, type ProcessSpec } from "../../src/execution/process.ts";
import { HELPER_SOURCE, buildJobhost, jobSpec, readJobReport, removeLabels, type JobSettings } from "../../src/isolation/jobhost.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { owner as runOf, setup } from "../execution/helpers.ts";

const skip = process.platform === "win32" ? false : "Windows only";
const owner = { projectId: "P1", assignmentId: "A-1", runId: "R1", role: "implementer" as const };

const supervisor = new ProcessSupervisor({ maxPerProject: 50, maxTotal: 50 });
const work = tempDir("job-labels-");
after(async () => { await supervisor.terminateAll(); work.cleanup(); });

let built: Promise<string> | undefined;
const helper = (): Promise<string> => (built ??= buildJobhost(supervisor, { dir: join(work.dir, "build") }).then((b) => {
  assert.ok(b.ok, b.ok ? "" : b.reason);
  return (b as { exe: string }).exe;
}));

let n = 0;
function folders() {
  const dir = join(work.dir, `t${++n}`);
  const inside = join(dir, "inside"), outside = join(dir, "outside");
  for (const d of [dir, inside, outside]) mkdirSync(d);
  return { dir, inside, outside, report: join(dir, "report.json") };
}

async function confined(f: ReturnType<typeof folders>, args: string[], exe?: string) {
  const inner: ProcessSpec = { executable: process.execPath, args, cwd: f.inside, env: baseEnv(f.inside), owner, kind: "command", timeoutMs: 60_000 };
  const settings: JobSettings = { memoryMb: 512, cpuPercent: 100, processes: 16, durationMs: 60_000, token: "restricted-low", writable: [f.inside], reportPath: f.report };
  const result = await supervisor.start(jobSpec(exe ?? await helper(), inner, settings)).done;
  return { result, report: readJobReport(f.report) };
}

/** Three levels of 90 characters: the file at the bottom has a path well past 260. */
const DEEP = ["a".repeat(90), "b".repeat(90), "c".repeat(90)];

test("a writable folder holding paths longer than 260 characters can be opened to the program and closed again", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  const deep = join(f.inside, ...DEEP);
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "old.txt"), "old");
  assert.ok(join(deep, "old.txt").length > 260);
  writeFileSync(join(f.inside, "p.cjs"), `const fs = require("node:fs"); fs.writeFileSync(process.argv[2], "new"); console.log("written");`);
  const { result, report } = await confined(f, [join(f.inside, "p.cjs"), join(deep, "old.txt")]);
  assert.equal(result.exitCode, 0, `${report?.error ?? ""} ${result.stderr}`);
  assert.equal(readFileSync(join(deep, "old.txt"), "utf8"), "new");
  // And the labels come off again: the same file is closed to a program that is not given the folder.
  await removeLabels(supervisor, await helper(), [f.inside], owner);
  const g = folders();
  writeFileSync(join(g.inside, "p.cjs"), `try { require("node:fs").writeFileSync(process.argv[2], "x"); console.log("written"); } catch (e) { console.log(e.code); }`);
  const after_ = await confined(g, [join(g.inside, "p.cjs"), join(deep, "old.txt")]);
  assert.match(after_.result.stdout, /^E(PERM|ACCES)/);
});

/** Makes and removes files and folders for as long as it lives: what a program of the run may be doing while another starts. */
const CHURN = `const fs = require("node:fs"); const path = require("node:path"); const top = process.argv[1];
console.log("churning");
for (let round = 0; ; round++) {
  const dir = path.join(top, "churn" + (round % 3));
  fs.mkdirSync(path.join(dir, "deeper"), { recursive: true });
  for (let i = 0; i < 60; i++) { fs.writeFileSync(path.join(dir, "f" + i), "x"); fs.writeFileSync(path.join(dir, "deeper", "g" + i), "x"); }
  fs.rmSync(dir, { recursive: true, force: true });
}`;

test("a program starts even while another is making and removing files in the writable folder", { skip, timeout: 180_000 }, async () => {
  const f = folders();
  for (let i = 0; i < 400; i++) writeFileSync(join(f.inside, `keep${i}.txt`), "k");
  writeFileSync(join(f.inside, "p.cjs"), "");
  const churn = supervisor.start({ executable: process.execPath, args: ["-e", CHURN, f.inside], cwd: f.dir, env: baseEnv(f.dir), owner: { ...owner, runId: "CHURN" }, kind: "tool", timeoutMs: 150_000 });
  await new Promise<void>((done) => churn.onOutput((out) => { if (out.includes("churning")) done(); }));
  const failures: string[] = [];
  try {
    for (let i = 0; i < 25; i++) {
      const { result, report } = await confined(f, [join(f.inside, "p.cjs")]);
      if (result.exitCode !== 0) failures.push(report?.error ?? result.stderr.slice(0, 300));
    }
    assert.equal(churn.output().stderr, "");
  } finally { await churn.terminate("test over"); }
  assert.deepEqual(failures, []);
});

test("a junction met while the folder is being churned is still refused", { skip, timeout: 60_000 }, async () => {
  const f = folders();
  writeFileSync(join(f.outside, "original.txt"), "ORIGINAL");
  mkdirSync(join(f.inside, ...DEEP), { recursive: true });
  symlinkSync(f.outside, join(f.inside, ...DEEP, "j"), "junction");
  writeFileSync(join(f.inside, "p.cjs"), "require('node:fs').writeFileSync('ran.txt', 'ran')");
  const { result, report } = await confined(f, [join(f.inside, "p.cjs")]);
  assert.equal(result.exitCode, 97, result.stderr);
  assert.match(report?.error ?? "", /label: .* is a link/);
  assert.equal(existsSync(join(f.inside, "ran.txt")), false);
});

// Asking for the final path of an open file can fail while folders around it are being removed; the churn test meets that
// only by chance. Copies of the helper stage it: the system's answer is replaced by "no such file".
const CALL = "uint n = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);";
const fails = (when: string): Array<[string, string]> => [
  ["static string FinalPath(", "static int Forced;\n  static string FinalPath("],
  [CALL, `${CALL}\n    if (${when}) { GetFileAttributesW("nexus-no-such-file"); n = 0; }`],
];
const NAMED_VANISH = 'path.ToString().EndsWith("vanish-me.txt")';

async function staged(name: string, changes: Array<[string, string]>) {
  let text = readFileSync(HELPER_SOURCE, "utf8");
  for (const [from, to] of changes) {
    assert.equal(text.split(from).length, 2, `the helper's source holds ${JSON.stringify(from)} once`);
    text = text.replace(from, to);
  }
  const source = join(work.dir, `${name}.cs`);
  writeFileSync(source, text);
  const altered = await buildJobhost(supervisor, { dir: join(work.dir, name), source });
  assert.ok(altered.ok, altered.ok ? "" : altered.reason);
  const f = folders();
  writeFileSync(join(f.inside, "vanish-me.txt"), "x");
  writeFileSync(join(f.inside, "p.cjs"), "");
  return { f, ...(await confined(f, [join(f.inside, "p.cjs")], (altered as { exe: string }).exe)) };
}

test("a name the system cannot give for a moment is asked for again", { skip, timeout: 120_000 }, async () => {
  const { result, report } = await staged("name-once", fails(`${NAMED_VANISH} && Forced++ == 0`));
  assert.equal(result.exitCode, 0, `${report?.error ?? ""} ${result.stderr}`);
});

test("what was removed while it was open needs no name, and does not stop the program", { skip, timeout: 120_000 }, async () => {
  const anchor = "var final = FinalPath(handle";
  const { f, result, report } = await staged("name-removed", [
    [anchor, `if (path.EndsWith("vanish-me.txt")) System.IO.File.Delete(path);\n        ${anchor}`],
    ...fails("Removed(handle)"),
  ]);
  assert.equal(existsSync(join(f.inside, "vanish-me.txt")), false, "the copy did remove it");
  assert.equal(result.exitCode, 0, `${report?.error ?? ""} ${result.stderr}`);
});

test("a file that is still there and cannot be named is refused, as before", { skip, timeout: 120_000 }, async () => {
  const { result, report } = await staged("name-never", fails(NAMED_VANISH));
  assert.equal(result.exitCode, 97, result.stderr);
  assert.match(report?.error ?? "", /label: final path of .*vanish-me\.txt \(Windows error 2/);
});

// A-F3 (NEXUS-07 review): a second name inside the folder must not leave a file open to confined programs. Taking a label
// off only takes access away, so it is done whatever the number of names, and the second names are said.

/** Which of `files` a confined program that was not given their folder can write. */
async function writable(files: string[]): Promise<string[]> {
  const g = folders();
  writeFileSync(join(g.inside, "p.cjs"), `const fs = require("node:fs");
    console.log(JSON.stringify(process.argv.slice(2).filter((file) => { try { fs.appendFileSync(file, "x"); return true; } catch { return false; } })));`);
  const { result, report } = await confined(g, [join(g.inside, "p.cjs"), ...files]);
  assert.equal(result.exitCode, 0, `${report?.error ?? ""} ${result.stderr}`);
  return JSON.parse(result.stdout) as string[];
}

test("labels come off files with a second name too, and those names are said", { skip, timeout: 120_000 }, async () => {
  const f = folders();
  mkdirSync(join(f.inside, "src"));
  for (const file of ["kept.txt", join("src", "code.js"), "plain.txt"]) writeFileSync(join(f.inside, file), "x");
  writeFileSync(join(f.outside, "shared.txt"), "x");
  writeFileSync(join(f.inside, "p.cjs"), `const fs = require("node:fs"); fs.linkSync("kept.txt", "again.txt"); fs.linkSync("src/code.js", "code2.js");`);
  const { result } = await confined(f, [join(f.inside, "p.cjs")]);
  assert.equal(result.exitCode, 0, result.stderr);
  linkSync(join(f.outside, "shared.txt"), join(f.inside, "borrowed.txt")); // one whose other name is outside the folder
  const said = await removeLabels(supervisor, await helper(), [f.inside], owner);
  const files = ["kept.txt", "again.txt", join("src", "code.js"), "code2.js", "plain.txt", "borrowed.txt"].map((file) => join(f.inside, file));
  assert.deepEqual(await writable([...files, join(f.outside, "shared.txt")]), []);
  assert.equal(said?.count, 5);
  assert.deepEqual([...said.names].sort(), ["again.txt", "borrowed.txt", "code2.js", "kept.txt", "src/code.js"]);
  // Nothing to say of a folder without them.
  const plain = folders();
  assert.equal(await removeLabels(supervisor, await helper(), [plain.inside], owner), null);
});

test("a run that made a second name leaves nothing writable to confined programs, and the record says so", { skip, timeout: 120_000 }, async () => {
  const s = setup();
  const ws = s.host.createWorkspace("P1", { "kept.txt": "x", "link.cjs": `require("node:fs").linkSync("kept.txt", "again.txt");` });
  const session = await s.host.openSession(runOf());
  assert.equal((await session.run({ tool: "node-script", script: "link.cjs" })).outcome, "succeeded");
  await session.close();
  assert.deepEqual(await writable([join(ws, "kept.txt"), join(ws, "again.txt"), join(ws, "link.cjs")]), []);
  const said = s.host.records({ kind: "cleanup" }).filter((r) => /more than one name/.test(r.summary));
  assert.equal(said.length, 1);
  assert.match(said[0]!.summary, /again\.txt/);
  assert.equal(said[0]!.runId, runOf().runId);
  await s.cleanup();
});
