/**
 * NEXUS's own provider stream: one JSON object per line. The synthetic provider writes it, and an adapter for a vendor
 * would translate into it. Strict: an unknown kind, an unknown or missing field or a wrong type is a broken stream, and
 * nothing is read after it. What the values mean for the run is decided in supervise.ts.
 */
import { BILLING_SOURCES, type ProviderEvent } from "./types.ts";

const MAX_LINE_CHARS = 1024 * 1024;
/** Deeper than any document NEXUS reads, and far less than what writing one out again can take. */
const MAX_DEPTH = 64;

type Check = (v: unknown) => boolean;
const text: Check = (v) => typeof v === "string";
const texts: Check = (v) => Array.isArray(v) && v.every(text);
const flag: Check = (v) => typeof v === "boolean";
const number: Check = (v) => typeof v === "number";
const whole: Check = (v) => Number.isInteger(v) && (v as number) >= 0;
const billing: Check = (v) => (BILLING_SOURCES as readonly unknown[]).includes(v);
const anything: Check = () => true;

const SHAPES: Record<Exclude<ProviderEvent["type"], "invalid">, Record<string, Check>> = {
  started: { model: text, runtime: text, billing, tools: texts, foreign: texts },
  "tool-use": { callId: text, tool: text, input: anything },
  "foreign-tool": { name: text },
  "tool-result": { callId: text, ok: flag },
  context: { kind: (v) => v === "hook" || v === "subagent" || v === "background-task" },
  model: { model: text },
  billing: { billing },
  usage: { inputTokens: number, outputTokens: number, costUsdEstimate: (v) => v === null || number(v) },
  completed: { output: anything, turns: whole },
  failed: { blocked: flag, reason: text },
};

/** Looked through with a list and not by recursion: the depth is the provider's to choose. */
function tooDeep(value: unknown): boolean {
  const pending: Array<[unknown, number]> = [[value, 0]];
  while (pending.length > 0) {
    const [at, depth] = pending.pop()!;
    if (typeof at !== "object" || at === null) continue;
    if (depth >= MAX_DEPTH) return true;
    for (const child of Object.values(at)) pending.push([child, depth + 1]);
  }
  return false;
}

export function parseEvent(line: string): ProviderEvent {
  const invalid = (reason: string): ProviderEvent => ({ type: "invalid", reason });
  let value: unknown;
  try { value = JSON.parse(line); } catch { return invalid("a stream line is not JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid("a stream line is not an object");
  const event = value as Record<string, unknown>;
  const kind = event.type;
  if (typeof kind !== "string" || !Object.hasOwn(SHAPES, kind)) return invalid("an event of an unknown kind");
  const shape = SHAPES[kind as keyof typeof SHAPES];
  // Only a failure may say which limit ended the run, and how far it had got; both may be absent.
  const extra = kind === "failed" ? Object.entries({ limit: (v: unknown) => v === "turns" || v === "budget" || v === "usage", turns: whole }).filter(([key]) => Object.hasOwn(event, key)) : [];
  if (extra.some(([key, check]) => !check(event[key]))) return invalid("a failed event does not have its fields");
  const expected = Object.keys(shape);
  const complete = expected.every((key) => Object.hasOwn(event, key) && shape[key]!(event[key]));
  if (!complete || Object.keys(event).length !== expected.length + extra.length + 1) return invalid(`a ${kind} event does not have its fields`);
  if (tooDeep(event)) return invalid(`a ${kind} event is nested too deeply`);
  return event as ProviderEvent;
}

export async function* ndjsonEvents(lines: AsyncIterable<string>, limits: { maxLineChars?: number } = {}): AsyncGenerator<ProviderEvent> {
  for await (const line of lines) {
    if (line.length > (limits.maxLineChars ?? MAX_LINE_CHARS)) { yield { type: "invalid", reason: "a stream line is too long" }; return; }
    if (line.trim() === "") continue;
    const event = parseEvent(line);
    yield event;
    if (event.type === "invalid") return;
  }
}
