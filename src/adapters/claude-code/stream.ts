/**
 * Strict, defensive parser for the CLI's `--output-format stream-json` lines (one JSON object per line).
 * Documented basis: https://code.claude.com/docs/en/headless and /agent-sdk/agent-loop (message types: system/init,
 * assistant, user, result; further observability events exist and are tolerated as "other").
 *
 * Rules:
 *  - a line that is not JSON, not an object, has no string `type`, or is too large is REJECTED as data (never thrown);
 *  - extra fields on an event are tolerated (the docs list many optional fields and add more over time);
 *  - the fields NEXUS relies on (session id, result subtype, is_error, num_turns) are validated strictly;
 *  - `structured_output` is kept RAW and unmodified.
 * The transcript files the CLI writes to disk are an internal format and are never parsed by NEXUS.
 */
import type { InitEvent, ParseResult, ResultEvent, ResultSubtype, StreamEvent, StreamLimits } from "./contract.ts";

const SUBTYPES: readonly string[] = ["success", "error_max_turns", "error_during_execution", "error_max_budget_usd", "error_max_structured_output_retries"];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const reject = (code: Extract<ParseResult, { ok: false }>["code"], message: string): ParseResult => ({ ok: false, code, message });

export function parseStreamLine(raw: string, limits: StreamLimits): ParseResult {
  if (Buffer.byteLength(raw, "utf8") > limits.maxLineBytes) return reject("LINE_TOO_LARGE", `a stream line exceeds ${limits.maxLineBytes} bytes`);
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return reject("NOT_JSON", "a stream line is not valid JSON"); }
  if (!isRecord(value)) return reject("NOT_OBJECT", "a stream line is not a JSON object");
  const type = value.type;
  if (typeof type !== "string" || type === "") return reject("MISSING_TYPE", "a stream line has no string `type`");

  const sid = value.session_id;
  if (sid !== undefined && typeof sid !== "string") return reject("BAD_FIELD", "session_id must be a string");
  const withSession = <T extends object>(e: T): T & { session_id?: string } => (typeof sid === "string" ? { ...e, session_id: sid } : e);

  switch (type) {
    case "system": return parseSystem(value, withSession);
    case "assistant": return parseAssistant(value, withSession);
    case "user": return { ok: true, event: withSession({ type: "user" as const }) };
    case "result": return parseResult(value);
    default: return { ok: true, event: withSession({ type: "other" as const, rawType: type }) };
  }
}

type WithSession = <T extends object>(e: T) => T & { session_id?: string };

function parseSystem(v: Record<string, unknown>, withSession: WithSession): ParseResult {
  if (typeof v.subtype !== "string" || v.subtype === "") return reject("BAD_FIELD", "a system event needs a string subtype");
  if (v.subtype !== "init") return { ok: true, event: withSession({ type: "system" as const, subtype: v.subtype }) };
  if (typeof v.session_id !== "string" || v.session_id === "") return reject("BAD_FIELD", "the init event must carry a session_id");
  const e: InitEvent = { type: "system", subtype: "init", session_id: v.session_id };
  if (typeof v.model === "string") e.model = v.model;
  if (typeof v.claude_code_version === "string") e.claude_code_version = v.claude_code_version;
  for (const key of ["tools", "capabilities"] as const) {
    const list = v[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) return reject("BAD_FIELD", `${key} must be an array of strings`);
    e[key] = list as string[];
  }
  if (v.mcp_servers !== undefined) {
    const s = v.mcp_servers;
    if (!Array.isArray(s) || !s.every((x) => isRecord(x) && typeof x.name === "string" && typeof x.status === "string")) return reject("BAD_FIELD", "mcp_servers must be an array of {name,status}");
    e.mcp_servers = s.map((x) => ({ name: String((x as Record<string, unknown>).name), status: String((x as Record<string, unknown>).status) }));
  }
  for (const key of ["plugins", "plugin_errors", "mcp_server_errors"] as const) {
    const list = v[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return reject("BAD_FIELD", `${key} must be an array`);
    e[key] = list;
  }
  return { ok: true, event: e };
}

function parseAssistant(v: Record<string, unknown>, withSession: WithSession): ParseResult {
  const toolUses: string[] = [];
  let messageId: string | undefined;
  if (v.message !== undefined) {
    if (!isRecord(v.message)) return reject("BAD_FIELD", "assistant.message must be an object");
    if (typeof v.message.id === "string") messageId = v.message.id;
    const content = v.message.content;
    if (content !== undefined) {
      if (!Array.isArray(content)) return reject("BAD_FIELD", "assistant.message.content must be an array");
      for (const block of content) if (isRecord(block) && block.type === "tool_use" && typeof block.name === "string") toolUses.push(block.name);
    }
  }
  const parent = v.parent_tool_use_id;
  if (parent !== undefined && parent !== null && typeof parent !== "string") return reject("BAD_FIELD", "parent_tool_use_id must be a string or null");
  const base = { type: "assistant" as const, ...(messageId !== undefined ? { messageId } : {}), toolUses, parentToolUseId: parent ?? null };
  return { ok: true, event: withSession(base) };
}

function parseResult(v: Record<string, unknown>): ParseResult {
  if (typeof v.subtype !== "string" || !SUBTYPES.includes(v.subtype)) return reject("UNKNOWN_RESULT_SUBTYPE", "the result subtype is missing or not one of the documented subtypes");
  if (typeof v.session_id !== "string" || v.session_id === "") return reject("BAD_FIELD", "the result must carry a session_id");
  if (typeof v.is_error !== "boolean") return reject("BAD_FIELD", "result.is_error must be a boolean");
  if (typeof v.num_turns !== "number" || !Number.isInteger(v.num_turns) || v.num_turns < 0) return reject("BAD_FIELD", "result.num_turns must be an integer >= 0");
  if (v.result !== undefined && typeof v.result !== "string") return reject("BAD_FIELD", "result.result must be a string");
  if (v.errors !== undefined && (!Array.isArray(v.errors) || !v.errors.every((x) => typeof x === "string"))) return reject("BAD_FIELD", "result.errors must be an array of strings");
  if (v.permission_denials !== undefined && !Array.isArray(v.permission_denials)) return reject("BAD_FIELD", "result.permission_denials must be an array");
  if (v.total_cost_usd !== undefined && (typeof v.total_cost_usd !== "number" || !Number.isFinite(v.total_cost_usd))) return reject("BAD_FIELD", "result.total_cost_usd must be a finite number");
  if (v.stop_reason !== undefined && v.stop_reason !== null && typeof v.stop_reason !== "string") return reject("BAD_FIELD", "result.stop_reason must be a string or null");
  if (v.terminal_reason !== undefined && typeof v.terminal_reason !== "string") return reject("BAD_FIELD", "result.terminal_reason must be a string");
  const e: ResultEvent = {
    type: "result", subtype: v.subtype as ResultSubtype, session_id: v.session_id, is_error: v.is_error, num_turns: v.num_turns,
    stop_reason: typeof v.stop_reason === "string" ? v.stop_reason : null,
    permission_denials: Array.isArray(v.permission_denials) ? v.permission_denials.length : 0,
    errors: (v.errors as string[] | undefined) ?? [],
  };
  const denied = (Array.isArray(v.permission_denials) ? v.permission_denials as unknown[] : []).flatMap((x) => {
    const d = x as { tool_name?: unknown; tool_input?: unknown } | null;
    return typeof d?.tool_name === "string" && typeof d.tool_input === "object" && d.tool_input !== null ? [{ tool: d.tool_name.slice(0, 80), input: d.tool_input as Record<string, unknown> }] : [];
  });
  if (denied.length > 0) e.denied = denied.slice(0, 20);
  if (typeof v.result === "string") e.result = v.result;
  if (typeof v.terminal_reason === "string") e.terminal_reason = v.terminal_reason;
  if (typeof v.total_cost_usd === "number") e.total_cost_usd = v.total_cost_usd;
  if (Object.hasOwn(v, "structured_output") && v.structured_output !== undefined) e.structured_output = v.structured_output;
  return { ok: true, event: e };
}

/** Applies the per-stream limits (event count, total bytes, structured-output size) on top of the per-line parser. */
export class StreamReader {
  #limits: StreamLimits;
  #events = 0;
  #bytes = 0;
  constructor(limits: StreamLimits) { this.#limits = limits; }

  /** Returns null for a blank line (ignored), otherwise the parse result. */
  push(raw: string): ParseResult | null {
    if (raw.trim() === "") return null;
    this.#events += 1;
    if (this.#limits.maxEvents !== undefined && this.#events > this.#limits.maxEvents) return reject("TOO_MANY_EVENTS", `more than ${this.#limits.maxEvents} stream events`);
    this.#bytes += Buffer.byteLength(raw, "utf8") + 1;
    if (this.#limits.maxTotalBytes !== undefined && this.#bytes > this.#limits.maxTotalBytes) return reject("STREAM_TOO_LARGE", `the stream exceeds ${this.#limits.maxTotalBytes} bytes`);
    const parsed = parseStreamLine(raw, this.#limits);
    if (parsed.ok && parsed.event.type === "result" && parsed.event.structured_output !== undefined) {
      const size = Buffer.byteLength(JSON.stringify(parsed.event.structured_output) ?? "", "utf8");
      if (size > this.#limits.maxOutputBytes) return reject("OUTPUT_TOO_LARGE", `structured output exceeds ${this.#limits.maxOutputBytes} bytes`);
    }
    return parsed;
  }
}
