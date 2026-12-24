// NEXUS's own provider stream: one JSON object per line, strict. SYNTHETIC lines only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ndjsonEvents, parseEvent } from "../../src/providers/ndjson.ts";
import type { ProviderEvent } from "../../src/providers/types.ts";

const events: ProviderEvent[] = [
  { type: "started", model: "m-1", runtime: "1.0", billing: "local", tools: ["read_file"], foreign: [] },
  { type: "tool-use", callId: "c-1", tool: "read_file", input: { path: "a" } },
  { type: "foreign-tool", name: "Shell" },
  { type: "model", model: "m-1" },
  { type: "billing", billing: "subscription" },
  { type: "usage", inputTokens: 1, outputTokens: 2, costUsdEstimate: null },
  { type: "completed", output: { a: [1] }, turns: 3 },
  { type: "failed", blocked: true, reason: "usage limit" },
];

test("every kind of event is read as written", () => {
  for (const event of events) assert.deepEqual(parseEvent(JSON.stringify(event)), event, event.type);
});

test("anything else is a broken stream", () => {
  const bad = [
    "not json", "[]", "null", `"started"`, "{}", `{"type":"surprise"}`,
    // The stream may not claim to be NEXUS's own verdict on a broken line.
    `{"type":"invalid","reason":"x"}`,
    `{"type":"model"}`, `{"type":"model","model":7}`, `{"type":"model","model":"m","approved":true}`,
    `{"type":"billing","billing":"free"}`,
    `{"type":"started","model":"m","runtime":"1","billing":"local","tools":"read_file","foreign":[]}`,
    `{"type":"started","model":"m","runtime":"1","billing":"local","tools":[1],"foreign":[]}`,
    `{"type":"tool-use","callId":"c","tool":"read_file"}`,
    `{"type":"completed","output":1,"turns":-1}`, `{"type":"completed","output":1,"turns":1.5}`, `{"type":"completed","turns":1}`,
    `{"type":"failed","blocked":"yes","reason":"r"}`,
    `{"type":"usage","inputTokens":"1","outputTokens":1,"costUsdEstimate":null}`,
    `{"type":"model","model":"m","__proto__":{"a":1}}`,
  ];
  for (const line of bad) assert.equal(parseEvent(line).type, "invalid", line);
});

const read = async (lines: string[], maxLineChars?: number): Promise<ProviderEvent[]> => {
  const out: ProviderEvent[] = [];
  async function* source(): AsyncGenerator<string> { yield* lines; }
  for await (const e of ndjsonEvents(source(), maxLineChars === undefined ? {} : { maxLineChars })) out.push(e);
  return out;
};

test("blank lines are skipped, and nothing is read past the first broken line", async () => {
  const lines = ["", JSON.stringify(events[3]), "   ", "nonsense", JSON.stringify(events[3])];
  assert.deepEqual((await read(lines)).map((e) => e.type), ["model", "invalid"]);
});

test("a line is bounded", async () => {
  const long = JSON.stringify({ type: "model", model: "m".repeat(200) });
  assert.deepEqual((await read([long], 100)).map((e) => e.type), ["invalid"]);
  assert.deepEqual((await read([long], 1_000)).map((e) => e.type), ["model"]);
});

test("a value nested deeper than anything NEXUS reads is a broken stream", () => {
  const output = (depth: number) => `{"type":"completed","turns":1,"output":${"[".repeat(depth)}${"]".repeat(depth)}}`;
  assert.equal(parseEvent(output(60)).type, "completed");
  assert.equal(parseEvent(output(200_000)).type, "invalid");
  assert.equal(parseEvent(`{"type":"tool-use","callId":"c","tool":"t","input":${'{"a":'.repeat(100)}1${"}".repeat(100)}}`).type, "invalid");
});
