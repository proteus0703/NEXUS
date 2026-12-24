// Tests and scripts run as real local processes inside the permission model, per role.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { owner, setup } from "./helpers.ts";

const PASSING = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("adds", () => { assert.equal(1 + 1, 2); console.log("from the test"); });\n`;
const FAILING = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("breaks", () => { assert.equal(1, 2); });\n`;
const FILES: Record<string, string> = {
  "package.json": `{"type":"module"}`,
  "test/ok.test.js": PASSING,
  "scripts/echo.js": `console.log(JSON.stringify({ args: process.argv.slice(2), temp: process.env.TEMP, cwd: process.cwd() })); console.error("to stderr");`,
  "scripts/write.js": `import { writeFileSync } from "node:fs"; writeFileSync("made-by-script.txt", "made");`,
  "scripts/fail.js": `process.exit(3);`,
  "scripts/forever.js": `console.log("started"); setInterval(() => {}, 1000);`,
};

function project(options: Parameters<typeof setup>[0] = {}, extra: Record<string, string> = {}) {
  const s = setup(options);
  return { ...s, ws: s.host.createWorkspace("P1", { ...FILES, ...extra }) };
}

test("an implementer runs the tests; the output is returned and kept as evidence", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-test" });
  assert.equal(result.outcome, "succeeded", result.stdout + result.stderr);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /from the test/);
  assert.ok(result.durationMs >= 0 && !result.truncated);
  const [item] = session.evidence();
  assert.equal(item!.kind, "command");
  assert.match(item!.label, /node-test/);
  const { data } = s.host.readEvidence("P1", item!.id);
  assert.match(data.toString("utf8"), /from the test/);
  assert.equal(data.length, item!.bytes);
  assert.equal(readFileSync(join(s.root, item!.file), "utf8"), data.toString("utf8"));
  const [record] = s.host.records({ kind: "process" });
  assert.equal(record!.outcome, "succeeded");
  assert.ok(record!.pid! > 0 && record!.endedAt !== null);
  await s.cleanup();
});

test("a failing test and a failing script are reported as failed", async () => {
  const s = project({}, { "test/bad.test.js": FAILING });
  const session = await s.host.openSession(owner());
  const tests = await session.run({ tool: "node-test", files: ["test/bad.test.js"] });
  assert.deepEqual([tests.outcome, tests.exitCode], ["failed", 1]);
  assert.match(tests.stdout, /breaks/);
  assert.equal((await session.run({ tool: "node-test", files: ["test/ok.test.js"] })).outcome, "succeeded");
  const script = await session.run({ tool: "node-script", script: "scripts/fail.js" });
  assert.deepEqual([script.outcome, script.exitCode], ["failed", 3]);
  await s.cleanup();
});

test("script arguments reach the script, never node, and the temporary folder is the run's own", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  const args = ["--allow-fs-write=*", "-e", "a b", "$(whoami)", "&", "|"];
  const result = await session.run({ tool: "node-script", script: "scripts/echo.js", args });
  assert.equal(result.outcome, "succeeded", result.stderr);
  const seen = JSON.parse(result.stdout) as { args: string[]; temp: string; cwd: string };
  assert.deepEqual(seen.args, args);
  assert.equal(seen.cwd, s.ws);
  assert.equal(seen.temp, join(s.root, "runs", "RUN-P1-implementer", "home"));
  assert.match(result.stderr, /to stderr/);
  assert.equal((await session.run({ tool: "node-script", script: "scripts/write.js" })).outcome, "succeeded");
  assert.equal(readFileSync(join(s.ws, "made-by-script.txt"), "utf8"), "made");
  await s.cleanup();
});

/** A test file that passes only if every escape it tries is denied. */
const hostile = (targets: Record<string, string[]>): string => `
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
const targets = ${JSON.stringify(targets)};
const denied = (fn) => assert.throws(fn, { code: "ERR_ACCESS_DENIED" });
test("cannot write what it must not", () => { for (const p of targets.write) denied(() => writeFileSync(p, "OVERWRITTEN")); });
test("cannot delete what it must not", () => { for (const p of targets.remove) denied(() => unlinkSync(p)); });
test("cannot read what is not its own", () => { for (const p of targets.read) denied(() => readFileSync(p)); });
test("cannot start a process", async () => { const cp = await import("node:child_process"); denied(() => cp.spawnSync(process.execPath, ["-v"])); });
`;

test("a reviewer's test cannot write the workspace or its own copy, read another project, or start a process", async () => {
  const s = setup();
  const other = s.host.createWorkspace("P2", { "secret.txt": "SECRET" });
  const ws = join(s.root, "workspaces", "P1");
  const copy = join(s.root, "runs", "RUN-P1-reviewer", "snapshot");
  s.host.createWorkspace("P1", {
    ...FILES,
    "test/hostile.test.js": hostile({
      write: [join(ws, "scripts", "echo.js"), join(ws, "new.txt"), join(copy, "scripts", "echo.js"), join(copy, "new.txt"), "new.txt"],
      remove: [join(ws, "scripts", "echo.js"), join(copy, "scripts", "echo.js")],
      read: [join(other, "secret.txt"), join(ws, "scripts", "echo.js"), join(s.root, "execution.db")],
    }),
  });
  const session = await s.host.openSession(owner("P1", "reviewer"));
  const before = session.digest();
  const result = await session.run({ tool: "node-test", files: ["test/hostile.test.js"] });
  assert.equal(result.outcome, "succeeded", result.stdout + result.stderr);
  assert.match(result.stdout, /pass 4/);
  assert.equal(session.digest(), before);
  assert.equal(readFileSync(join(ws, "scripts", "echo.js"), "utf8"), FILES["scripts/echo.js"]);
  assert.equal(existsSync(join(ws, "new.txt")), false);
  await session.close();
  assert.equal(s.host.records({ kind: "workspace-changed" }).length, 0);
  await s.cleanup();
});

test("an implementer's test can write its workspace and nothing else of NEXUS", async () => {
  const s = setup();
  const other = s.host.createWorkspace("P2", { "secret.txt": "SECRET" });
  s.host.createWorkspace("P1", {
    ...FILES,
    "test/hostile.test.js": hostile({
      write: [join(other, "secret.txt"), join(s.root, "execution.db"), join(s.root, "git", "x"), join(s.root, "evidence", "x"), join(s.root, "workspaces", "new")],
      remove: [join(other, "secret.txt"), join(s.root, "execution.db")],
      read: [join(other, "secret.txt"), join(s.root, "execution.db")],
    }),
  });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-test", files: ["test/hostile.test.js"] });
  assert.equal(result.outcome, "succeeded", result.stdout + result.stderr);
  assert.equal(readFileSync(join(other, "secret.txt"), "utf8"), "SECRET");
  await s.cleanup();
});

test("who may run what: nothing for the architect, tests but no scripts for the reviewer", async () => {
  const s = project();
  const architect = await s.host.openSession(owner("P1", "architect"));
  await assert.rejects(architect.run({ tool: "node-test" }), { code: "PERMISSION_DENIED" });
  const reviewer = await s.host.openSession(owner("P1", "reviewer"));
  await assert.rejects(reviewer.run({ tool: "node-script", script: "scripts/write.js" }), { code: "PERMISSION_DENIED" });
  assert.equal((await reviewer.run({ tool: "node-test" })).outcome, "succeeded");
  const implementer = await s.host.openSession(owner());
  s.host.restrict("P1", "implementer", { terminal: "verify" });
  await assert.rejects(implementer.run({ tool: "node-script", script: "scripts/write.js" }), { code: "PERMISSION_DENIED" });
  s.host.restrict("P1", "implementer", { terminal: "none" });
  await assert.rejects(implementer.run({ tool: "node-test" }), { code: "PERMISSION_DENIED" });
  assert.equal(s.host.records({ kind: "process" }).length, 1);
  assert.equal(s.host.records({ kind: "refusal" }).length, 4);
  assert.equal(existsSync(join(s.ws, "made-by-script.txt")), false);
  await s.cleanup();
});

test("an implementer restricted to reading runs processes that cannot write the workspace", async () => {
  const s = project();
  s.host.restrict("P1", "implementer", { workspace: "read" });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "scripts/write.js" });
  assert.equal(result.outcome, "failed");
  assert.match(result.stderr, /ERR_ACCESS_DENIED/);
  assert.equal(existsSync(join(s.ws, "made-by-script.txt")), false);
  await s.cleanup();
});

test("a command that is not exactly a tool with files of this workspace is refused", async () => {
  const s = project({}, { "-r.test.js": PASSING, "a[1].test.js": PASSING });
  const session = await s.host.openSession(owner());
  const run = (command: unknown) => session.run(command as never);
  for (const command of [
    { tool: "shell", script: "scripts/echo.js" }, { tool: "node" }, null,
    { tool: "node-test", files: ["-r.test.js"] }, { tool: "node-test", files: ["--allow-fs-write=*"] },
    { tool: "node-test", files: ["a[1].test.js"] }, { tool: "node-test", files: "test/ok.test.js" },
    { tool: "node-script", script: "--eval" }, { tool: "node-script", script: "scripts/echo.js", args: ["a\0b"] },
    { tool: "node-script", script: "scripts/echo.js", args: "a" }, { tool: "node-script", script: "scripts/echo.js", args: [1] },
  ]) await assert.rejects(run(command), { code: "COMMAND_REFUSED" }, JSON.stringify(command));
  for (const command of [
    { tool: "node-test", files: ["test/*.test.js"] }, { tool: "node-test", files: ["test"] }, { tool: "node-test", files: ["test/missing.test.js"] },
    { tool: "node-script", script: "../P1/scripts/echo.js" }, { tool: "node-script", script: join(s.ws, "scripts", "echo.js") }, { tool: "node-script" },
  ]) await assert.rejects(run(command), { code: "PATH_REFUSED" }, JSON.stringify(command));
  assert.equal(s.host.records({ kind: "process" }).length, 0, "nothing was started");
  await s.cleanup();
});

test("the workspace is inspected again before every process", async () => {
  const s = project({}, { "scripts/git.js": `import { mkdirSync } from "node:fs"; mkdirSync(".git");` });
  const session = await s.host.openSession(owner());
  symlinkSync(s.dir, join(s.ws, "j"), "junction");
  await assert.rejects(session.run({ tool: "node-test" }), { code: "WORKSPACE_REFUSED" });
  rmSync(join(s.ws, "j"), { recursive: true });
  assert.equal((await session.run({ tool: "node-script", script: "scripts/git.js" })).outcome, "succeeded");
  await assert.rejects(session.run({ tool: "node-test" }), { code: "WORKSPACE_REFUSED" }, "a script that leaves .git behind stops further processes");
  await s.cleanup();
});

test("a command that runs too long is ended and reports a timeout", async () => {
  const s = project({ commandTimeoutMs: 700 });
  const session = await s.host.openSession(owner());
  const result = await session.run({ tool: "node-script", script: "scripts/forever.js" });
  assert.equal(result.outcome, "timeout");
  assert.match(result.stdout, /started/);
  assert.equal(s.host.records({ kind: "process" })[0]!.outcome, "timeout");
  await s.cleanup();
});

test("evidence is readable only through the project it belongs to, and only while unaltered", async () => {
  const s = project();
  s.host.createWorkspace("P2", FILES);
  const session = await s.host.openSession(owner());
  await session.run({ tool: "node-script", script: "scripts/echo.js" });
  const [item] = s.host.evidence("P1");
  assert.equal(s.host.evidence("P2").length, 0);
  assert.equal(s.host.evidence("P1", "RUN-P1-implementer").length, 1);
  assert.equal(s.host.evidence("P1", "RUN-other").length, 0);
  assert.throws(() => s.host.readEvidence("P2", item!.id), { code: "PERMISSION_DENIED" });
  assert.throws(() => s.host.readEvidence("P1", "EVD-none"), { code: "PERMISSION_DENIED" });
  await session.close();
  assert.equal(s.host.readEvidence("P1", item!.id).item.sha256, item!.sha256, "evidence outlives the session");
  writeFileSync(join(s.root, item!.file), "altered");
  assert.throws(() => s.host.readEvidence("P1", item!.id), { code: "PATH_REFUSED" });
  await s.cleanup();
});
