/**
 * The few Model Context Protocol messages NEXUS answers, in both generations of the protocol: 2026-07-28, where every
 * request stands alone, and 2025-03-26 to 2025-11-25, which begin with a handshake. Pure: no transport and no authority of
 * its own. Every tool request goes to the ToolPort it is given, which is where NEXUS decides.
 *
 * Read from modelcontextprotocol.io (basic, basic/transports/streamable-http, basic/versioning, server/discover,
 * server/tools, server/utilities/caching and the 2025-11-25 lifecycle) on 2026-12-19. No vendor's client has been run
 * against it.
 */
import type { ToolPort } from "../providers/types.ts";

export const MODERN = "2026-07-28";
export const LEGACY: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26"];

const SERVER = { name: "nexus", version: "1" };
const META = "io.modelcontextprotocol/";

export interface McpReply { status: number; body?: Record<string, unknown> }
export type McpHeaders = Record<string, string | string[] | undefined>;
type Id = string | number | null;
type Params = Record<string, unknown>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const header = (h: McpHeaders, name: string): string | undefined => (typeof h[name] === "string" ? h[name] : undefined);
export const refusal = (status: number, id: Id, code: number, message: string, data?: unknown): McpReply =>
  ({ status, body: { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } } });
const answer = (id: Id, result: Record<string, unknown>): McpReply => ({ status: 200, body: { jsonrpc: "2.0", id, result } });

/** A header value of the current revision may be Base64 between these marks. */
function decoded(value: string | undefined): string | undefined {
  const wrapped = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value ?? "");
  return wrapped ? Buffer.from(wrapped[1]!, "base64").toString("utf8") : value;
}

async function callTool(params: Params, tools: ToolPort): Promise<Record<string, unknown> | null> {
  const { name } = params;
  const input = params.arguments ?? {};
  if (typeof name !== "string" || !isRecord(input)) return null;
  // An unknown name goes to NEXUS too: a request for a tool the run does not have is recorded, and ends the run.
  let reply;
  try { reply = await tools.call(name, input); }
  catch { reply = { ok: false, content: "TOOL_FAILED: the tool could not be carried out" }; }
  return { content: [{ type: "text", text: reply.content }], isError: !reply.ok };
}

export async function answerMcp(message: unknown, headers: McpHeaders, tools: ToolPort): Promise<McpReply> {
  if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return refusal(400, null, -32600, "one JSON-RPC 2.0 message is expected");
  if (!Object.hasOwn(message, "id")) return { status: 202 };
  const { id, method } = message;
  if (typeof id !== "string" && !Number.isInteger(id)) return refusal(400, null, -32600, "the id must be a string or an integer");
  const params = message.params ?? {};
  if (!isRecord(params)) return refusal(400, id as Id, -32602, "params must be an object");
  const meta = isRecord(params._meta) ? params._meta : {};
  const declared = meta[`${META}protocolVersion`];
  return declared === undefined ? legacy(id as Id, method, params, headers, tools) : modern(id as Id, method, params, headers, tools, declared, meta);
}

async function modern(id: Id, method: string, params: Params, headers: McpHeaders, tools: ToolPort, declared: unknown, meta: Params): Promise<McpReply> {
  if (declared !== MODERN) return refusal(400, id, -32022, "unsupported protocol version", { supported: [MODERN], requested: declared });
  if (header(headers, "mcp-protocol-version") !== MODERN || header(headers, "mcp-method") !== method
    || (method === "tools/call" && decoded(header(headers, "mcp-name")) !== params.name)) return refusal(400, id, -32020, "header mismatch");
  if (!isRecord(meta[`${META}clientCapabilities`])) return refusal(400, id, -32602, "clientCapabilities is required");
  const result = (body: Record<string, unknown>): McpReply => answer(id, { resultType: "complete", ...body, _meta: { [`${META}serverInfo`]: SERVER } });
  // What a run may do is its own: nothing here is for anyone else to keep.
  const uncached = { ttlMs: 0, cacheScope: "private" };
  switch (method) {
    case "server/discover": return result({ supportedVersions: [MODERN], capabilities: { tools: {} }, ...uncached });
    case "tools/list": return result({ tools: tools.definitions(), ...uncached });
    case "tools/call": {
      const done = await callTool(params, tools);
      return done ? result(done) : refusal(400, id, -32602, "a tool name and an object of arguments are required");
    }
    default: return refusal(404, id, -32601, "method not found");
  }
}

async function legacy(id: Id, method: string, params: Params, headers: McpHeaders, tools: ToolPort): Promise<McpReply> {
  const version = header(headers, "mcp-protocol-version");
  if (version !== undefined && !LEGACY.includes(version)) return refusal(400, id, -32600, "unsupported protocol version header");
  switch (method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const agreed = typeof asked === "string" && LEGACY.includes(asked) ? asked : LEGACY[0]!;
      return answer(id, { protocolVersion: agreed, capabilities: { tools: {} }, serverInfo: SERVER });
    }
    case "ping": return answer(id, {});
    case "tools/list": return answer(id, { tools: tools.definitions() });
    case "tools/call": {
      const done = await callTool(params, tools);
      return done ? answer(id, done) : refusal(200, id, -32602, "a tool name and an object of arguments are required");
    }
    default: return refusal(200, id, -32601, "method not found");
  }
}
