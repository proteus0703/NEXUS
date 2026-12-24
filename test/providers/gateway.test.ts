// Every provider tool request goes to NEXUS: permission checked by the execution session, recorded, and refused when unsure.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callKey, ToolGateway, toolsFor } from "../../src/providers/gateway.ts";
import { TOOL_NAMES } from "../../src/providers/types.ts";
import type { ExecutionSession } from "../../src/execution/types.ts";
import { sink, workspace } from "./kit.ts";

const gate = async (role: "implementer" | "reviewer" | "architect", opts: { allow?: readonly string[]; failOn?: Parameters<typeof sink>[0]; maxCalls?: number } = {}) => {
  const w = await workspace(role);
  const s = sink(opts.failOn);
  const violations: string[] = [];
  const g = new ToolGateway({
    runId: "RUN-1", session: w.session, allow: (opts.allow ?? TOOL_NAMES) as never, record: s.record, onViolation: (v) => violations.push(v.code),
    ...(opts.maxCalls === undefined ? {} : { maxCalls: opts.maxCalls }),
  });
  return { ...w, ...s, g, violations };
};

test("what a role is offered follows its permissions", () => {
  assert.deepEqual(toolsFor({ workspace: "none", terminal: "none", browser: false }), []);
  assert.deepEqual(toolsFor({ workspace: "read", terminal: "none", browser: false }), ["list_files", "read_file"]);
  assert.deepEqual(toolsFor({ workspace: "read", terminal: "verify", browser: true }), ["list_files", "read_file", "run_tests", "git_status", "git_diff", "git_log"]);
  assert.deepEqual(toolsFor({ workspace: "write", terminal: "develop", browser: true }), [...TOOL_NAMES]);
});

test("a permitted request is performed by the session and recorded before and after", async () => {
  const t = await gate("implementer");
  try {
    const read = await t.g.call("read_file", { path: "src/a.ts" });
    assert.deepEqual(read, { ok: true, content: "export const a = 1;\n" });
    assert.equal((await t.g.call("write_file", { path: "src/b.ts", content: "export const b = 2;\n" })).ok, true);
    assert.equal(t.session.readFile("src/b.ts"), "export const b = 2;\n");
    assert.deepEqual(t.records.map((r) => [r.seq, r.tool, r.outcome]), [[1, "read_file", "requested"], [1, "read_file", "done"], [2, "write_file", "requested"], [2, "write_file", "done"]]);
    assert.equal(t.records[2]!.subject, "src/b.ts");
    assert.match(t.records[2]!.inputSha256, /^sha256:[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(t.records).includes("export const"), "records hold no file content");
    assert.equal(t.g.violation, null);
  } finally { await t.cleanup(); }
});

test("a tool outside the allow-list is refused, recorded and reported as a violation", async () => {
  const t = await gate("implementer", { allow: ["read_file"] });
  try {
    for (const tool of ["write_file", "Bash", "mcp__nexus__read_file", "__proto__", "constructor"]) {
      const r = await t.g.call(tool, { path: "src/a.ts", content: "x" });
      assert.equal(r.ok, false, tool);
    }
    assert.equal(t.session.readFile("src/a.ts"), "export const a = 1;\n");
    assert.equal(t.g.violation?.code, "TOOL_NOT_ALLOWED");
    assert.deepEqual(t.violations, ["TOOL_NOT_ALLOWED"], "reported once");
    assert.ok(t.records.every((r) => r.outcome === "refused" && r.code === "TOOL_NOT_ALLOWED"));
  } finally { await t.cleanup(); }
});

test("a reviewer cannot write even when the connection allows the tool", async () => {
  const t = await gate("reviewer");
  try {
    assert.ok(!t.g.definitions().some((d) => d.name === "write_file" || d.name === "run_script" || d.name === "git_commit"));
    assert.equal((await t.g.call("write_file", { path: "src/a.ts", content: "hacked" })).ok, false);
    assert.equal(t.session.readFile("src/a.ts"), "export const a = 1;\n");
    assert.equal(t.g.violation?.code, "TOOL_NOT_ALLOWED");
  } finally { await t.cleanup(); }
});

test("a write or delete outside the approved plan's paths is refused, recorded, not performed, and not fatal", async () => {
  const w = await workspace("implementer");
  const s = sink();
  try {
    const g = new ToolGateway({ runId: "RUN-1", session: w.session, allow: TOOL_NAMES, record: s.record, approved: (path: string) => path.startsWith("src/") });
    assert.equal((await g.call("write_file", { path: "src/new.ts", content: "x" })).ok, true);
    for (const [tool, input] of [["write_file", { path: "README.md", content: "y" }], ["delete_file", { path: "package.json" }]] as const) {
      const r = await g.call(tool, input);
      assert.equal(r.ok, false, tool);
      assert.match(r.content, /^OUTSIDE_PLAN:/, tool);
    }
    assert.equal((await g.call("read_file", { path: "src/a.ts" })).ok, true, "reading is not changing");
    assert.match((await g.call("write_file", { path: "../x.txt", content: "y" })).content, /^PATH_REFUSED:/, "a path that is no path stays the session's to refuse");
    assert.deepEqual(w.session.listFiles(), ["src/a.ts", "src/new.ts"]);
    assert.deepEqual(g.outsidePlan, ["README.md", "package.json"]);
    assert.equal(g.violation, null);
    assert.deepEqual(s.records.filter((r) => r.code === "OUTSIDE_PLAN").map((r) => [r.tool, r.subject, r.outcome]), [["write_file", "README.md", "refused"], ["delete_file", "package.json", "refused"]]);
  } finally { await w.cleanup(); }
});

test("a path outside the workspace is refused by the session, recorded, and is not fatal", async () => {
  const t = await gate("implementer");
  try {
    for (const path of ["../outside.txt", "C:/Windows/win.ini", "/etc/passwd"]) {
      const r = await t.g.call("read_file", { path });
      assert.equal(r.ok, false, path);
      assert.match(r.content, /PATH_REFUSED/, path);
    }
    assert.equal(t.g.violation, null);
    assert.ok(t.records.some((r) => r.outcome === "refused" && r.code === "PATH_REFUSED"));
  } finally { await t.cleanup(); }
});

test("program output and errors sent back to the provider carry no host path or token; file content is left as it is", async () => {
  const t = await gate("implementer");
  try {
    const token = `ghp_${"a1B2c3D4".repeat(5)}`; // synthetic, in the shape of a token
    const script = `console.log(process.cwd()); console.log("${token}");\n`;
    await t.g.call("write_file", { path: "show.js", content: script });
    const out = await t.g.call("run_script", { script: "show.js" });
    assert.match(out.content, /outcome: succeeded/);
    assert.ok(!out.content.toLowerCase().includes(t.session.root.toLowerCase()), out.content);
    assert.ok(!out.content.includes(token), out.content);
    assert.equal((await t.g.call("read_file", { path: "show.js" })).content, script, "rewriting a redacted file would damage it");
  } finally { await t.cleanup(); }
});

test("malformed input is refused without reaching the session", async () => {
  const t = await gate("implementer");
  try {
    for (const input of [null, "src/a.ts", [], {}, { path: 1 }, { path: "src/a.ts", extra: true }]) {
      const r = await t.g.call("read_file", input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.match(r.content, /BAD_INPUT/);
    }
    assert.equal((await t.g.call("write_file", { path: "src/a.ts" })).ok, false);
  } finally { await t.cleanup(); }
});

test("when a request cannot be recorded it is not performed", async () => {
  const t = await gate("implementer", { failOn: (r) => r.tool === "write_file" });
  try {
    assert.equal((await t.g.call("write_file", { path: "src/b.ts", content: "x" })).ok, false);
    assert.ok(!t.session.listFiles().includes("src/b.ts"));
    assert.equal(t.g.violation?.code, "RECORDING_FAILED");
    assert.equal((await t.g.call("read_file", { path: "src/a.ts" })).ok, false, "nothing further is served");
  } finally { await t.cleanup(); }
});

test("after close nothing is performed, and the number of calls is bounded", async () => {
  const t = await gate("implementer", { maxCalls: 2 });
  try {
    await t.g.call("list_files", {});
    await t.g.call("list_files", {});
    assert.equal((await t.g.call("list_files", {})).ok, false);
    assert.equal(t.g.violation?.code, "CALL_LIMIT");
    t.g.close();
    assert.equal((await t.g.call("write_file", { path: "src/b.ts", content: "x" })).ok, false);
    assert.ok(!t.session.listFiles().includes("src/b.ts"));
  } finally { await t.cleanup(); }
});

test("concurrent requests are served one at a time, in order", async () => {
  const t = await gate("implementer");
  try {
    const [first, second] = await Promise.all([t.g.call("write_file", { path: "src/c.ts", content: "1" }), t.g.call("read_file", { path: "src/c.ts" })]);
    assert.equal(first.ok, true);
    assert.equal(second.content, "1");
  } finally { await t.cleanup(); }
});

test("a token put into a path or a tool name is not copied into the record", async () => {
  const t = await gate("implementer");
  const key = `sk-ant-${"a".repeat(24)}`;
  try {
    await t.g.call("read_file", { path: `token=abcdefgh12345678/${key}` });
    await t.g.call(`Bearer ${"b".repeat(20)}`, {});
    assert.ok(t.records.length >= 2);
    assert.doesNotMatch(JSON.stringify(t.records), /sk-ant-|abcdefgh12345678|bbbbbbbbbbbbbbbbbbbb/);
    assert.match(t.records[0]!.subject, /\[REDACTED\]/);
  } finally { await t.cleanup(); }
});

test("an over-long name or path from the provider is cut before it is cleaned", async () => {
  const t = await gate("implementer");
  try {
    const unit = "eyJaaaaaa.aaaaaa.aaaaaa.";
    const long = unit.repeat(Math.floor((2 << 20) / unit.length));
    const started = performance.now();
    const read = await t.g.call("read_file", { path: long });
    const asked = await t.g.call(long, {});
    assert.ok(performance.now() - started < 4_000, `${Math.round(performance.now() - started)} ms`);
    assert.match(read.content, /^PATH_REFUSED:/);
    assert.match(asked.content, /^TOOL_NOT_ALLOWED:/);
    assert.deepEqual(t.records.filter((r) => r.outcome === "refused").map((r) => [r.tool, r.subject]), [["read_file", "[TOO LONG]"], ["[TOO LONG]", ""]]);
    assert.ok(t.g.violation!.message.length < 200, "the reason for stopping does not carry the name either");
  } finally { await t.cleanup(); }
});

test("what is kept of a request is its name and a fingerprint, not what it carried", async () => {
  const t = await gate("implementer");
  try {
    const content = "x".repeat(1 << 20);
    await t.g.call("write_file", { path: "src/big.ts", content });
    await t.g.call("write_file", { path: "src/big.ts", content: "", extra: content }); // refused, and held no longer
    await t.g.call(content, {});
    assert.equal(t.g.calls.length, 3);
    assert.ok(t.g.calls.every((key) => key.length < 300), String(Math.max(...t.g.calls.map((key) => key.length))));
    assert.equal(callKey("read_file", { path: "a", more: 1 }), callKey("read_file", { more: 1, path: "a" }));
    assert.notEqual(callKey("read_file", { path: "a" }), callKey("read_file", { path: "b" }));
  } finally { await t.cleanup(); }
});

// NEXUS-08: a halt closes the gateway at once. What the provider had already asked for, and was still waiting its turn
// behind a long request, is not performed; what of it the run may never do is held against it all the same.
test("a forbidden request still waiting when the run is closed is recorded and reported, not merely answered closed", async () => {
  for (const [name, args, code] of [
    ["a tool this run does not offer", ["delete_file", { path: "src/a.ts" }], "TOOL_NOT_ALLOWED"],
    ["a write outside the plan", ["write_file", { path: "secrets/x", content: "y" }], "OUTSIDE_PLAN"],
    ["a permitted request", ["write_file", { path: "src/b.ts", content: "y" }], null],
  ] as const) {
    let release: (v: unknown) => void = () => {};
    const session = {
      root: "C:/synthetic", permissions: { workspace: "write", terminal: "verify", browser: false },
      run: () => new Promise((resolve) => { release = resolve; }),
      writeFile: () => { throw new Error("must not be written"); }, deleteFile: () => { throw new Error("must not be deleted"); },
    } as unknown as ExecutionSession;
    const s = sink();
    const violations: string[] = [];
    const g = new ToolGateway({ runId: "RUN-1", session, allow: ["run_tests", "write_file"], record: s.record, onViolation: (v) => violations.push(v.code), approved: (path) => path.startsWith("src/") });
    const long = g.call("run_tests", {});
    const queued = g.call(args[0], args[1]);
    await new Promise((done) => setImmediate(done));
    g.close();
    // Known as soon as the run is closed: the run's report is made without waiting for the long request.
    assert.deepEqual(violations, code === "TOOL_NOT_ALLOWED" ? [code] : [], name);
    assert.deepEqual(g.outsidePlan, code === "OUTSIDE_PLAN" ? ["secrets/x"] : [], name);
    release({ outcome: "cancelled", exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: 1 });
    await long;
    const reply = await queued;
    assert.equal(reply.ok, false, name);
    assert.ok(reply.content.startsWith(`${code ?? "CLOSED"}:`), `${name}: ${reply.content}`);
    assert.deepEqual(s.records.filter((r) => r.tool === args[0] && r.outcome === "refused").map((r) => r.code), [code ?? "CLOSED"], `${name}: recorded once`);
  }
});

test("sealing writes nothing; what waited is judged once, also if it is served first, and the judging lets other work run", async () => {
  let release: (v: unknown) => void = () => {};
  const session = {
    root: "C:/synthetic", permissions: { workspace: "write", terminal: "verify", browser: false },
    run: () => new Promise((resolve) => { release = resolve; }),
    writeFile: () => { throw new Error("must not be written"); },
  } as unknown as ExecutionSession;
  const s = sink();
  const g = new ToolGateway({ runId: "RUN-1", session, allow: ["run_tests", "write_file"], record: s.record });
  const long = g.call("run_tests", {});
  const queued = Array.from({ length: 50 }, () => g.call("delete_file", { path: "src/a.ts" }));
  const permitted = g.call("write_file", { path: "src/b.ts", content: "y" });
  await new Promise((done) => setImmediate(done));
  const before = s.records.length;
  g.seal();
  assert.equal(s.records.length, before, "sealing writes nothing");
  let others = 0;
  const judging = g.judge();
  setImmediate(() => { others = s.records.filter((r) => r.code === "TOOL_NOT_ALLOWED").length; });
  await judging;
  assert.ok(others > 0 && others < 50, `other work ran while ${others} of 50 were judged`);
  release({ outcome: "cancelled", exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: 1 });
  await long;
  assert.ok((await permitted).content.startsWith("CLOSED:"));
  for (const reply of queued) assert.ok((await reply).content.startsWith("TOOL_NOT_ALLOWED:"));
  assert.equal(s.records.filter((r) => r.tool === "delete_file").length, 50, "each recorded once");

  // Served before it was judged: held against the run all the same.
  const violations: string[] = [];
  const h = new ToolGateway({ runId: "RUN-2", session, allow: ["run_tests"], record: sink().record, onViolation: (v) => violations.push(v.code) });
  const first = h.call("run_tests", {});
  const second = h.call("delete_file", { path: "src/a.ts" });
  await new Promise((done) => setImmediate(done));
  h.seal();
  release({ outcome: "cancelled", exitCode: null, stdout: "", stderr: "", truncated: false, durationMs: 1 });
  await first;
  assert.ok((await second).content.startsWith("TOOL_NOT_ALLOWED:"));
  assert.deepEqual(violations, ["TOOL_NOT_ALLOWED"]);
});
