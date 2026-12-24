// Offline: the stream parser turns raw CLI lines into typed events, or rejects them as data. SYNTHETIC lines only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStreamLine, StreamReader } from "../../src/adapters/claude-code/stream.ts";
import type { ResultEvent, StreamLimits } from "../../src/adapters/claude-code/contract.ts";
import { DEFAULT_LIMITS } from "../../src/adapters/claude-code/policy.ts";
import { CLI_SESSION } from "../../testkit/adapters/requests.ts";

const line = (o: unknown) => JSON.stringify(o);
const ok = (raw: string) => { const r = parseStreamLine(raw, DEFAULT_LIMITS); assert.ok(r.ok, raw.slice(0, 80)); return r.ok ? r.event : (undefined as never); };
const bad = (raw: string, limits: StreamLimits = DEFAULT_LIMITS) => { const r = parseStreamLine(raw, limits); assert.ok(!r.ok, raw.slice(0, 80)); return r.ok ? "" : r.code; };
const result = (over: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", session_id: CLI_SESSION, is_error: false, num_turns: 3, result: "done", stop_reason: "end_turn", total_cost_usd: 0.01, permission_denials: [], ...over });

test("an init event yields the session id and the documented optional metadata", () => {
  const e = ok(line({ type: "system", subtype: "init", session_id: CLI_SESSION, model: "synthetic-model", tools: ["Read", "Write"], claude_code_version: "9.9.9", capabilities: ["interrupt_receipt_v1"], mcp_servers: [], extra_future_field: 1 }));
  assert.ok(e.type === "system" && e.subtype === "init");
  assert.equal((e as { session_id: string }).session_id, CLI_SESSION);
  assert.deepEqual((e as { tools?: string[] }).tools, ["Read", "Write"]);
});

test("other system subtypes, user events and unknown event types are tolerated as typed 'other' events", () => {
  assert.deepEqual(ok(line({ type: "system", subtype: "api_retry", session_id: CLI_SESSION, attempt: 1 })), { type: "system", subtype: "api_retry", session_id: CLI_SESSION });
  assert.equal(ok(line({ type: "user", session_id: CLI_SESSION, message: { content: [] } })).type, "user");
  assert.deepEqual(ok(line({ type: "rate_limit_event", session_id: CLI_SESSION })), { type: "other", rawType: "rate_limit_event", session_id: CLI_SESSION });
});

test("an assistant event exposes its message id and tool names, nothing else", () => {
  const e = ok(line({ type: "assistant", session_id: CLI_SESSION, parent_tool_use_id: null, message: { id: "msg_1", content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Write", input: { file_path: "x" } }] } }));
  assert.deepEqual(e, { type: "assistant", session_id: CLI_SESSION, messageId: "msg_1", toolUses: ["Write"], parentToolUseId: null });
  assert.equal(bad(line({ type: "assistant", message: "not an object" })), "BAD_FIELD");
  assert.equal(bad(line({ type: "assistant", message: { content: "x" } })), "BAD_FIELD");
});

test("a success result keeps structured_output RAW (same value, no re-shaping)", () => {
  const so = { schema: "x", nested: { a: [1, 2] } };
  const e = ok(line(result({ structured_output: so }))) as ResultEvent;
  assert.equal(e.type, "result");
  assert.deepEqual(e.structured_output, so);
  assert.equal(e.num_turns, 3);
  assert.equal(e.permission_denials, 0);
  assert.equal(ok(line(result())).type, "result");
  assert.equal(Object.hasOwn(ok(line(result())), "structured_output"), false, "a missing structured_output stays missing");
});

test("every documented error subtype parses, with its error strings and terminal reason", () => {
  for (const subtype of ["error_max_turns", "error_during_execution", "error_max_budget_usd", "error_max_structured_output_retries"]) {
    const e = ok(line({ type: "result", subtype, session_id: CLI_SESSION, is_error: true, num_turns: 5, stop_reason: null, total_cost_usd: 0.5, permission_denials: [{}, {}], errors: ["Reached maximum number of turns"], terminal_reason: "max_turns" })) as ResultEvent;
    assert.equal(e.subtype, subtype);
    assert.deepEqual([e.is_error, e.permission_denials, e.errors, e.terminal_reason], [true, 2, ["Reached maximum number of turns"], "max_turns"]);
  }
});

test("malformed lines are rejected as data, with a code", () => {
  assert.equal(bad("not json at all"), "NOT_JSON");
  assert.equal(bad('{"type":"result",'), "NOT_JSON");
  assert.equal(bad(""), "NOT_JSON");
  for (const v of ["[]", "3", '"s"', "null", "true"]) assert.equal(bad(v), "NOT_OBJECT", v);
  assert.equal(bad(line({ subtype: "init" })), "MISSING_TYPE");
  assert.equal(bad(line({ type: 5 })), "MISSING_TYPE");
  assert.equal(bad(line({ type: "system", subtype: "init" })), "BAD_FIELD", "init without a session id");
  assert.equal(bad(line({ type: "user", session_id: 5 })), "BAD_FIELD");
});

test("a result with missing or wrong-typed core fields, or an unknown subtype, is rejected", () => {
  for (const over of [{ session_id: undefined }, { session_id: 5 }, { is_error: "no" }, { num_turns: -1 }, { num_turns: 1.5 }, { num_turns: "3" }, { result: 7 }, { errors: "x" }, { permission_denials: "x" }, { total_cost_usd: "1" }]) {
    assert.equal(bad(line(result(over))), "BAD_FIELD", JSON.stringify(over));
  }
  assert.equal(bad(line(result({ subtype: "error_brand_new" }))), "UNKNOWN_RESULT_SUBTYPE");
  assert.equal(bad(line(result({ subtype: undefined }))), "UNKNOWN_RESULT_SUBTYPE");
});

test("an over-long line is rejected before it is parsed, measured in bytes", () => {
  const limits = { ...DEFAULT_LIMITS, maxLineBytes: 100 };
  assert.equal(bad("x".repeat(101), limits), "LINE_TOO_LARGE");
  assert.equal(bad(`"${"\u00e9".repeat(60)}"`, limits), "LINE_TOO_LARGE", "multi-byte characters count as bytes");
});

test("the stream reader enforces event, total-size and structured-output limits and ignores blank lines", () => {
  const events = new StreamReader({ ...DEFAULT_LIMITS, maxEvents: 2 });
  assert.equal(events.push(""), null);
  assert.ok(events.push(line({ type: "user" }))?.ok);
  assert.ok(events.push(line({ type: "user" }))?.ok);
  const third = events.push(line({ type: "user" }));
  assert.ok(third && !third.ok && third.code === "TOO_MANY_EVENTS");

  const total = new StreamReader({ ...DEFAULT_LIMITS, maxTotalBytes: 30 });
  assert.ok(total.push(line({ type: "user" }))?.ok);
  const over = total.push(line({ type: "user", pad: "x".repeat(40) }));
  assert.ok(over && !over.ok && over.code === "STREAM_TOO_LARGE");

  const out = new StreamReader({ ...DEFAULT_LIMITS, maxOutputBytes: 50 });
  const big = out.push(line(result({ structured_output: { pad: "x".repeat(100) } })));
  assert.ok(big && !big.ok && big.code === "OUTPUT_TOO_LARGE");
  assert.ok(new StreamReader(DEFAULT_LIMITS).push(line(result({ structured_output: { a: 1 } })))?.ok);
});
