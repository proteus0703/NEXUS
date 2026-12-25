/**
 * Claude Code in the mediated shape (NEXUS-06): every built-in tool removed, NEXUS's tools offered by one loopback MCP
 * server, and its stream-json output turned into provider-independent events. Pure: nothing is started or contacted.
 *
 * Documented basis (accessed 2026-12-19): code.claude.com/docs/en/cli-reference, /headless, /mcp, /agent-sdk/typescript and
 * /agent-sdk/structured-outputs. None of it has been exercised against a live run.
 *
 * The provider adapter at the end (NEXUS-08) has the transport "live", so NEXUS refuses every run of it before it is
 * called (providers/supervise.ts, runner/agent.ts, runner/connections.ts). It cannot start anything by itself: the
 * launcher and the tool server are given to it, and nothing in NEXUS gives it either.
 */
import { randomUUID } from "node:crypto";
import { TOOL_NAMES, type BillingSource, type ProviderAdapter, type ProviderEvent, type ProviderRequest, type ToolName, type ToolPort } from "../../providers/types.ts";
import type { ProcessExit, StreamLimits } from "./contract.ts";
import { MANDATORY_ENV_SCRUB } from "./policy.ts";
import { StreamReader } from "./stream.ts";

const SERVER = "nexus";
const PREFIX = `mcp__${SERVER}__`;
const TOKEN_VARIABLE = "NEXUS_TOOL_TOKEN";
/** Claude Code's own bookkeeping: StructuredOutput carries the answer; EndConversation cannot be removed beside other tools. */
const INERT: readonly string[] = ["StructuredOutput", "EndConversation"];
const API_KEY_SOURCES: readonly unknown[] = ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const name = (v: unknown): string => (isRecord(v) && typeof v.name === "string" ? v.name : typeof v === "string" ? v : "unnamed");

export interface ClaudeStreamOptions {
  /** The session id NEXUS assigned; every line must carry it. */
  sessionId: string;
  limits: StreamLimits;
  /**
   * What `apiKeySource: "none"` means. The CLI reports it for a claude.ai login, a bearer token and a cloud provider alike,
   * so it is a subscription only if the runner removed the other two and the owner confirmed the login.
   */
  noKeyMeans?: "subscription" | "unknown";
}

export async function* claudeEvents(lines: AsyncIterable<string>, o: ClaudeStreamOptions): AsyncGenerator<ProviderEvent> {
  const reader = new StreamReader(o.limits);
  const invalid = (reason: string): ProviderEvent => ({ type: "invalid", reason });
  let initialised = false;
  for await (const raw of lines) {
    const parsed = reader.push(raw);
    if (parsed === null) continue;
    if (!parsed.ok) { yield invalid(parsed.message); return; }
    const event = parsed.event;
    if (event.session_id !== undefined && event.session_id !== o.sessionId) { yield invalid("the stream's session id is not the id NEXUS assigned"); return; }
    const value = JSON.parse(raw) as Record<string, unknown>; // the parser above has accepted it as an object

    if (event.type === "system" && event.subtype === "init") {
      if (initialised) { yield invalid("a second init event"); return; }
      initialised = true;
      const tools: string[] = [];
      const foreign: string[] = [];
      const context: string[] = [];
      for (const t of list(value.tools)) {
        const tool = String(t);
        if (tool.startsWith(PREFIX)) tools.push(tool.slice(PREFIX.length));
        else if (!INERT.includes(tool)) foreign.push(tool);
      }
      for (const server of list(value.mcp_servers)) {
        if (name(server) !== SERVER) context.push(`mcp-server:${name(server)}`);
        else if ((server as Record<string, unknown>).status !== "connected") { yield invalid("the NEXUS tool server did not connect"); return; }
      }
      for (const plugin of list(value.plugins)) context.push(`plugin:${name(plugin)}`);
      const billing: BillingSource = API_KEY_SOURCES.includes(value.apiKeySource) ? "api-key"
        : value.apiKeySource === "none" ? (o.noKeyMeans ?? "unknown") : "unknown";
      const said = (v: unknown): string => (typeof v === "string" ? v : "");
      yield { type: "started", model: said(value.model), runtime: said(value.claude_code_version), billing, tools, foreign, context, ...(typeof value.permissionMode === "string" ? { permissionMode: value.permissionMode } : value.permissionMode === undefined ? {} : { permissionMode: "unknown" }) };
    } else if (event.type === "system") {
      if (event.subtype.startsWith("hook_")) yield { type: "context", kind: "hook" };
      else if (event.subtype === "task_started" && value.ambient !== true) yield { type: "context", kind: "background-task" };
    } else if (event.type === "assistant") {
      const message = isRecord(value.message) ? value.message : {};
      if (event.parentToolUseId !== null) {
        // A subagent's message: reported as such, and every tool use in it is reported by name like any other, so the supervisor can judge it.
        // NEXUS only reads what the program reports; it cannot prevent what the program has already done.
        yield { type: "context", kind: "subagent" };
        for (const block of list(message.content)) {
          if (!isRecord(block) || typeof block.type !== "string" || !block.type.endsWith("tool_use")) continue;
          const tool = typeof block.name === "string" && block.name !== "" ? block.name : "unnamed-tool";
          if (block.type === "tool_use" && INERT.includes(tool)) continue;
          yield { type: "foreign-tool", name: tool };
        }
        continue;
      }
      if (typeof message.model === "string" && message.model !== "<synthetic>") yield { type: "model", model: message.model };
      for (const block of list(message.content)) {
        if (!isRecord(block) || typeof block.type !== "string" || !block.type.endsWith("tool_use")) continue;
        const tool = typeof block.name === "string" ? block.name : "";
        if (block.type === "tool_use" && INERT.includes(tool)) continue;
        if (tool === "" || typeof block.id !== "string") { yield invalid("a tool use without a name or an id"); return; }
        if (block.type === "tool_use" && tool.startsWith(PREFIX)) yield { type: "tool-use", callId: block.id, tool: tool.slice(PREFIX.length), input: block.input ?? {} };
        else yield { type: "foreign-tool", name: tool };
      }
    } else if (event.type === "result") {
      if (!initialised) { yield invalid("a result arrived before the init event"); return; }
      // The program's own figures; the cost is its client-side estimate. Cached input counts as input, and how much of it was cached is kept beside it.
      if (isRecord(value.usage)) {
        const used = value.usage;
        const n = (v: unknown): number => (typeof v === "number" ? v : 0);
        yield {
          type: "usage", inputTokens: n(used.input_tokens) + n(used.cache_creation_input_tokens) + n(used.cache_read_input_tokens),
          outputTokens: n(used.output_tokens), costUsdEstimate: typeof value.total_cost_usd === "number" ? value.total_cost_usd : null,
          ...(typeof used.cache_read_input_tokens === "number" ? { cachedInputTokens: used.cache_read_input_tokens } : {}),
        };
      }
      if (event.subtype === "success" && !event.is_error) yield { type: "completed", output: event.structured_output ?? event.result, turns: event.num_turns, ...(event.denied ? { denied: event.denied } : {}) };
      else {
        const blocked = event.terminal_reason === "blocking_limit" || event.subtype === "error_max_structured_output_retries";
        yield { type: "failed", blocked, reason: `${event.subtype}: ${(event.errors[0] ?? event.result ?? "no detail").slice(0, 200)}` };
      }
    } else if (event.type === "other" && event.rawType === "rate_limit_event") {
      const info = isRecord(value.rate_limit_info) ? value.rate_limit_info : {};
      // `isUsingOverage` is not in the documented type; if it is ever sent, it means paid usage is being spent.
      if (info.isUsingOverage === true) yield { type: "billing", billing: "usage-credits" };
      if (info.status === "rejected") yield { type: "failed", blocked: true, reason: "the usage limit has been reached" };
    } else if (event.type === "other" && event.rawType === "control_request") {
      yield invalid("the program asked its host for a decision, which this launch turns off");
      return;
    }
  }
}

const EFFORT = ["low", "medium", "high", "xhigh", "max"] as const;
const MODEL_ID = /^claude-[a-z]+-\d+(-\d+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface MediatedLaunchInput {
  sessionId: string;
  /** A full model id: an alias would move to another model without a new approval. */
  model: string;
  effort: (typeof EFFORT)[number];
  tools: ToolName[];
  /** The NEXUS tool server: plain HTTP on 127.0.0.1. */
  serverUrl: string;
  maxTurns: number;
  maxBudgetUsd: number;
}

export function mediatedLaunch(i: MediatedLaunchInput): { args: string[]; setEnv: Record<string, string>; tokenVariable: string } {
  const refuse = (why: string): never => { throw new TypeError(`launch refused: ${why}`); };
  if (!UUID.test(i.sessionId)) refuse("the session id must be a UUID");
  if (!MODEL_ID.test(i.model)) refuse("the model must be a full model id");
  if (!EFFORT.includes(i.effort)) refuse("unknown effort level");
  if (i.tools.some((t) => !TOOL_NAMES.includes(t))) refuse("a tool that is not a NEXUS tool");
  if (!Number.isInteger(i.maxTurns) || i.maxTurns < 1 || i.maxTurns > 30) refuse("maxTurns must be 1 to 30");
  if (!(i.maxBudgetUsd > 0 && i.maxBudgetUsd <= 5)) refuse("maxBudgetUsd must be above 0 and at most 5");
  const url = URL.parse(i.serverUrl);
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username !== "" || url.password !== "") refuse("the tool server must be on 127.0.0.1");

  const server = { type: "http", url: i.serverUrl, headers: { Authorization: `Bearer \${${TOKEN_VARIABLE}}` }, alwaysLoad: true };
  const tools = i.tools.length === 0 ? []
    : ["--mcp-config", JSON.stringify({ mcpServers: { [SERVER]: server } }), "--allowedTools", i.tools.map((t) => PREFIX + t).join(",")];
  return {
    args: [
      "-p", "--output-format", "stream-json", "--verbose", "--session-id", i.sessionId, "--no-session-persistence",
      "--model", i.model, "--effort", i.effort,
      "--tools", "", "--strict-mcp-config", ...tools,
      "--permission-mode", "dontAsk", "--permission-prompts", "none", "--restricted", "--disable-slash-commands",
      "--settings", JSON.stringify({ disableAllHooks: true }),
      "--max-turns", String(i.maxTurns), "--max-budget-usd", String(i.maxBudgetUsd),
    ],
    // Without the first, tool search adds a tool of its own; without the second, a slow call becomes a background task.
    setEnv: { ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    tokenVariable: TOKEN_VARIABLE,
  };
}

export interface MediatedProcess { lines: AsyncIterable<string>; exited: Promise<ProcessExit>; kill(): Promise<void> }
/** Starts the vendor's program. NEXUS has no implementation of this: writing and wiring one is part of a first trial. */
export interface MediatedLauncher {
  launch(spec: { args: string[]; env: Record<string, string>; cwd: string; input: string; timeoutMs: number; signal: AbortSignal }): MediatedProcess;
}
export interface MediatedAdapterOptions {
  launcher: MediatedLauncher;
  openToolServer(o: { tools: ToolPort; lifetimeMs: number; signal: AbortSignal }): Promise<{ url: string; token: string; close(): Promise<void> }>;
  /** The profile and system variables the runner made for the program. Never a copy of NEXUS's environment. */
  home: Readonly<Record<string, string>>;
  /** The program's settings folder for this connection, which holds the vendor's own sign-in. */
  configDir: string;
  cwd: string;
  limits: StreamLimits;
  maxTurns: number;
  maxBudgetUsd: number;
  timeoutMs: number;
  noKeyMeans?: "subscription" | "unknown";
  newSessionId?: () => string;
}

/** A real model answers in text; a document in that text is read as one, and the engine judges it either way. */
export function document(output: unknown): unknown {
  if (typeof output !== "string") return output;
  try { return JSON.parse(output) as unknown; } catch { return output; }
}

export function claudeMediatedAdapter(o: MediatedAdapterOptions): ProviderAdapter {
  const scrubbed = new Set(MANDATORY_ENV_SCRUB);
  const keyed = Object.keys(o.home ?? {}).map((n) => n.toUpperCase()).filter((n) => scrubbed.has(n));
  if (keyed.length) throw new TypeError(`the program may not be given ${keyed.join(", ")}`);

  return {
    id: "claude-code", transport: "live",
    start(request: ProviderRequest, tools: ToolPort) {
      let proc: MediatedProcess | undefined;
      let server: { url: string; token: string; close(): Promise<void> } | undefined;
      let cancelled = false;
      let ended: Promise<void> | undefined;
      const shutDown = (): Promise<void> => (ended ??= (async () => { await proc?.kill(); await server?.close(); })());

      async function* events(): AsyncGenerator<ProviderEvent> {
        try {
          const effort = EFFORT.find((e) => e === request.effort);
          if (effort === undefined) { yield { type: "failed", blocked: false, reason: "the connection must name an approved reasoning setting" }; return; }
          const lifetimeMs = Math.min(o.timeoutMs + 30_000, request.authorisedMs ?? Number.MAX_SAFE_INTEGER);
          server = await o.openToolServer({ tools, lifetimeMs, signal: request.signal });
          if (cancelled || request.signal.aborted) return;
          const sessionId = (o.newSessionId ?? randomUUID)();
          const plan = mediatedLaunch({
            sessionId, model: request.model, effort, tools: tools.definitions().map((d) => d.name), serverUrl: server.url, maxTurns: o.maxTurns, maxBudgetUsd: o.maxBudgetUsd,
          });
          proc = o.launcher.launch({
            args: plan.args, cwd: o.cwd, input: request.prompt, signal: request.signal, timeoutMs: Math.min(o.timeoutMs, request.authorisedMs ?? o.timeoutMs),
            env: { ...o.home, ...plan.setEnv, [plan.tokenVariable]: server.token, CLAUDE_CONFIG_DIR: o.configDir },
          });
          for await (const event of claudeEvents(proc.lines, { sessionId, limits: o.limits, ...(o.noKeyMeans ? { noKeyMeans: o.noKeyMeans } : {}) })) {
            yield event.type === "completed" ? { ...event, output: document(event.output) } : event;
          }
          const exit = await proc.exited;
          if (exit.code !== 0) yield { type: "failed", blocked: false, reason: `the provider process ended unexpectedly: exit code ${exit.code}` };
        } finally { await shutDown(); }
      }
      return { events: events(), cancel: async () => { cancelled = true; await shutDown(); } };
    },
  };
}
