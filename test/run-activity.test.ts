// What is kept of the tools a provider's program used (NEXUS-L02 evidence): what was asked for and what was reported back, never file contents
// or credentials, and never a result where none was reported.
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeEvents } from "../src/adapters/claude-code/events.ts";
import { DEFAULT_LIMITS } from "../src/adapters/claude-code/policy.ts";
import { activityLog, testCounts } from "../src/providers/activity.ts";
import { placeless } from "../src/handover.ts";
import type { ProviderEvent } from "../src/providers/types.ts";
import { fitTask, MOST_TASK_CHARS } from "../src/runner/task.ts";
import { NATIVE_STREAM_LIMITS } from "../src/adapters/claude-code/policy.ts";

const SID = "00000000-0000-4000-8000-000000000000";

test("Claude Code's command, its arguments and its result are read from the program's stream", async () => {
  const lines = [
    { type: "system", subtype: "init", model: "claude-sonnet-5-5", claude_code_version: "2.1.354", apiKeySource: "none", tools: [], mcp_servers: [], plugins: [] },
    { type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "node --test test/a.test.ts" } }] } },
    { type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: true, content: [{ type: "text", text: "Exit code 1\nℹ tests 3\nℹ pass 2\nℹ fail 1\nℹ skipped 0" }] }] } },
  ].map((o) => JSON.stringify({ session_id: SID, ...o }));
  const seen: ProviderEvent[] = [];
  for await (const e of claudeEvents((async function* () { yield* lines; })(), { sessionId: SID, limits: DEFAULT_LIMITS, noKeyMeans: "subscription" })) seen.push(e);
  const log = activityLog();
  for (const e of seen) {
    if (e.type === "foreign-tool") log.use(e.callId, e.name, e.input);
    if (e.type === "tool-result") log.result(e);
  }
  assert.deepEqual(log.calls(), [{ n: 1, tool: "Bash", command: "node --test test/a.test.ts", result: "error", exit: 1, tests: { tests: 3, pass: 2, fail: 1, skipped: 0 }, output: "Exit code 1\nℹ tests 3\nℹ pass 2\nℹ fail 1\nℹ skipped 0" }]);
});

test("a result nobody reported is not made up, file contents are not kept, and credentials are blanked", () => {
  const log = activityLog();
  log.use("a", "Bash", { command: `curl -H 'Authorization: ${"Bear" + "er"} ${"sk-" + "ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"}' x` });
  log.use("b", "Write", { file_path: "C:\\p\\src\\a.js", content: "const secret = 'the body of a file';" });
  log.use("c", "Read", { file_path: "src/a.js" });
  log.result({ callId: "c", ok: true, text: "the whole file, which is not kept" });
  const [command, write, read] = log.calls();
  assert.doesNotMatch(command!.command!, /sk-ant-api03/);
  assert.equal(command!.result, "not reported");
  assert.equal(command!.exit, undefined);
  assert.deepEqual([write!.path, JSON.stringify(write).includes("body of a file")], ["C:\\p\\src\\a.js", false]);
  assert.deepEqual([read!.result, read!.output], ["ok", undefined]);
});

test("test counts are taken only from a summary the output really holds", () => {
  assert.deepEqual(testCounts("# tests 4\n# pass 4\n# fail 0\n"), { tests: 4, pass: 4, fail: 0 });
  assert.deepEqual(testCounts("Tests:       1 failed, 1 skipped, 5 passed, 7 total"), { tests: 7, pass: 5, fail: 1, skipped: 1 });
  assert.equal(testCounts("all the tests passed, honestly"), undefined);
});

test("every call is kept, whole, however many there are and however long what was said", () => {
  const log = activityLog();
  for (let i = 0; i < 1500; i++) { log.use(`r${i}`, "Grep", { pattern: "x" }); log.result({ callId: `r${i}`, ok: true }); }
  const command = `echo ${"a ".repeat(2000)}`;
  log.use("t", "Bash", { command });
  log.result({ callId: "t", ok: true, text: "line\n".repeat(2000) });
  const calls = log.calls();
  assert.equal(calls.length, 1501);
  assert.equal(calls.at(-1)!.command, command);
  assert.equal(calls.at(-1)!.output, "line\n".repeat(2000));
});

test("a task too long for one request has its longest recorded outputs shortened, saying so, and nothing else touched", () => {
  const output = (c: string) => `start-${c.repeat(5000)}-end`;
  const task = JSON.stringify({ instructions: "i".repeat(3000), requirements: [{ text: "r".repeat(3000) }], evidence: { runs: [{ output: output("a") }, { output: output("b") }, { output: "short" }] }, input: { record: { note: output("c") } } });
  const fitted = fitTask(task, 14_000);
  assert.ok(fitted.length <= 14_000, String(fitted.length));
  const doc = JSON.parse(fitted) as { instructions: string; requirements: Array<{ text: string }>; evidence: { runs: Array<{ output: string }> } };
  assert.equal(doc.instructions.length, 3000);
  assert.equal(doc.requirements[0]!.text.length, 3000);
  assert.equal(doc.evidence.runs[2]!.output, "short");
  assert.match(doc.evidence.runs[0]!.output, /^start-a+[^]*characters are left out here[^]*a+-end$/);
  assert.equal(fitTask(task, task.length), task);
  assert.ok(MOST_TASK_CHARS < NATIVE_STREAM_LIMITS.maxPromptChars);
});

test("everything handed on for assessment loses the places on this computer, however deep it lies", () => {
  const scrubbed = placeless({ a: ["C:\\work\\project\\src\\a.js", { b: "cat /home/someone/x and var/jobhost/y" }], n: 3, c: null }, ["C:\\work\\project"]);
  assert.deepEqual(scrubbed, { a: [".\\src\\a.js", { b: "cat <path outside the project> and var/jobhost/y" }], n: 3, c: null });
});
