/**
 * The provider adapter for Standard Mode (NEXUS-14): the vendor's UNMODIFIED program, with its own tools, under its own permission prompts,
 * started by a launcher this adapter is GIVEN. It has no way to start a process itself: NEXUS's launcher is runner/native-launcher.ts.
 * Everything else here is pure and tested with a stand-in launcher that replays synthetic stream lines.
 *
 * What it does: builds the launch from the connection the owner approved (the tools by rule, the permission mode, the reasoning setting NEXUS
 * decided), gives the task on standard input, reads the program's stream with the same event reader as ever, and hands the events to the
 * supervisor, which judges them against the same connection. It never retries, resumes, or answers a prompt of the provider's.
 */
import { randomUUID } from "node:crypto";
import { nativeAsks, nativeRulesFor, type Connection } from "../../capabilities/connection.ts";
import type { ProviderAdapter, ProviderEvent, ProviderRequest, ToolPort } from "../../providers/types.ts";
import type { ProcessExit, StreamLimits } from "./contract.ts";
import { CONVERSATION, document, claudeEvents } from "./events.ts";
import { documentSchemaForTask } from "./envelope.ts";
import { buildChildEnvironment } from "./launch-plan.ts";
import { nativeArgs, NATIVE_FIXED_ENV, NATIVE_FOLDER_ENV, NATIVE_UNVERIFIED_FLAGS, standardPolicy, validateNativePolicy } from "./native-plan.ts";

const EFFORT = ["low", "medium", "high", "xhigh", "max"] as const;
const PLACEHOLDER_TOOL = "mcp__nexus__approve";
/** What was opened for one run's prompts. `env` is the one variable the MCP configuration reads the run's token from; the file holds no token. */
export interface NativePrompts { tool: string; mcpConfigPath: string; env: Record<string, string>; close(): Promise<void> }

export interface NativeProcess { lines: AsyncIterable<string>; exited: Promise<ProcessExit>; kill(): Promise<void> }
/** Among the arguments, stands for the path of the file holding `answerSchema`. Adapters touch no file: the launcher writes it for the run. */
export const ANSWER_SCHEMA_FILE = "{nexus-answer-schema}";
/** Starts the vendor's program with exactly these arguments, this environment and this working folder (runner/native-launcher.ts). */
/**
 * Whether a program asked to continue a conversation confirms that there is no such conversation: it ended by itself with an error, and
 * what it said names that conversation as missing. The caller adds that nothing was run. Only then is a task begun again, since
 * every other ending may follow a turn that was already executed. Wording NEXUS does not know is therefore a failure, never a second run.
 */
export function conversationGone(said: string, id: string, code: number | null): boolean {
  if (code === null || code === 0) return false;
  return said.split(/\r?\n/).some((line) => line.includes(id) && /no (conversation|rollout|session|thread)\b[^\n]{0,40}\bfound|(conversation|session|thread|rollout)\b[^\n]{0,80}\bnot found/i.test(line));
}

export interface NativeLauncher {
  launch(spec: { executable: "claude" | "codex"; args: string[]; env: Record<string, string>; cwd: string; input: string; answerSchema?: string; timeoutMs: number; signal: AbortSignal }): NativeProcess;
}
export interface NativeAdapterOptions {
  launcher: NativeLauncher;
  /** null: NEXUS runs with ordinary rights and the program may start; otherwise why not. Asked immediately before the start. */
  rightsProblem: () => Promise<string | null>;
  connection: Connection;
  /** The role of this run: only an implementer may use the tools that change files. */
  role: "architect" | "implementer" | "reviewer";
  workspaceRoot: string;
  /** The runner's environment, to be filtered: this module never reads the real one. */
  envSource: () => Record<string, string | undefined>;
  limits: StreamLimits;
  maxTurns?: number | undefined;
  maxBudgetUsd: number;
  timeoutMs: number;
  /** What `apiKeySource: "none"` means: a subscription only where the owner approved a subscription connection and the key variables were removed. */
  noKeyMeans?: "subscription" | "unknown";
  /**
   * For a mode that asks: opens, for this one run, the NEXUS tool that answers the provider's prompts (the owner decides
   * behind it), and says where the MCP configuration naming it is. Without it such a mode is refused at launch, as before.
   * Whatever it opened is closed when the run is over, however it ends.
   */
  prompts?: (signal: AbortSignal, lifetimeMs: number) => Promise<NativePrompts>;
  /** The assignment is delegated: the program is started to return to the project folder after each shell command. */
  fixFolder?: boolean;
  /** A reading role that may run the delegated verification commands, each put to NEXUS. */
  verifies?: boolean;
  newSessionId?: () => string;
}

/** The program's lines as they are, noting whether any shows work done and what its error results say. */
async function* watched(lines: AsyncIterable<string>, seen: { ran: boolean; said: string }): AsyncIterable<string> {
  for await (const raw of lines) {
    try {
      const line = JSON.parse(raw) as { type?: unknown; subtype?: unknown; num_turns?: unknown; errors?: unknown; result?: unknown };
      if (line.type === "assistant" || line.type === "user" || line.type === "stream_event" || (line.type === "system" && line.subtype === "init") || (typeof line.num_turns === "number" && line.num_turns > 0)) seen.ran = true;
      if (line.type === "result") seen.said += `\n${[...(Array.isArray(line.errors) ? line.errors : []), line.result].filter((x) => typeof x === "string").join("\n")}`;
    } catch { /* not an event: what it says is not judged */ }
    yield raw;
  }
}

export function claudeNativeAdapter(o: NativeAdapterOptions): ProviderAdapter {
  const c = o.connection;
  return {
    id: "claude-code", transport: "live",
    start(request: ProviderRequest, _tools: ToolPort) {
      let proc: ReturnType<NativeLauncher["launch"]> | undefined;
      let cancelled = false;
      let ended: Promise<void> | undefined;
      let asking: NativePrompts | undefined;
      /** Ends the program, once. Rejects when the program, or something found to descend from it, may still be running; a detached one is not found. */
      const shutDown = (): Promise<void> => (ended ??= (async () => { await proc?.kill(); })());
      /** What was opened for the run's prompts is closed once, after the program: by the end of the events, or by cancel() where nobody reads them to the end. */
      let closed: Promise<void> | undefined;
      const closePrompts = (): Promise<void> => (closed ??= (async () => { await asking?.close().catch(() => undefined); })());

      async function* events(): AsyncGenerator<ProviderEvent> {
        try {
          // A model that takes no reasoning setting is started without one; a setting the program does not know is not sent as another.
          const effort = EFFORT.find((e) => e === request.effort);
          if (request.effort !== undefined && effort === undefined) { yield { type: "failed", blocked: false, reason: `the program has no reasoning setting called ${String(request.effort).slice(0, 40)}` }; return; }
          if (c.execution !== "native" || c.permissionMode === undefined) { yield { type: "failed", blocked: false, reason: "this is not a Standard Mode connection with a permission mode" }; return; }
          const base = { model: request.model, allowedTools: nativeRulesFor(c.nativeTools ?? [], o.role), permissionMode: o.verifies ? "default" : c.permissionMode, effort,
            ...(o.maxTurns === undefined ? {} : { maxTurns: o.maxTurns }), maxBudgetUsd: o.maxBudgetUsd, timeoutMs: Math.min(o.timeoutMs, request.authorisedMs ?? o.timeoutMs), limits: o.limits };
          // Judged once before anything is opened for it, with the tool's name standing in for the file that does not exist yet.
          const wanted = (nativeAsks(c) || o.verifies === true) && o.prompts !== undefined;
          const first = validateNativePolicy(standardPolicy(o.workspaceRoot, { ...base, permissionPromptTool: wanted ? PLACEHOLDER_TOOL : null, mcpConfigPath: wanted ? o.workspaceRoot : null }));
          if (!first.ok) { yield { type: "failed", blocked: false, reason: `the launch is refused: ${first.errors.map((e) => `${e.code}: ${e.message}`).join("; ").slice(0, 300)}` }; return; }
          if (cancelled || request.signal.aborted) return;
          if (wanted) {
            try { asking = await o.prompts!(request.signal, Math.min(base.timeoutMs + 30_000, 24 * 3_600_000)); }
            catch (e) { yield { type: "failed", blocked: false, reason: `the program was not started: the approval tool could not be opened (${(e as Error).message})`.slice(0, 300) }; return; }
          }
          const policy = standardPolicy(o.workspaceRoot, {
            ...base, permissionPromptTool: asking?.tool ?? null, mcpConfigPath: asking?.mcpConfigPath ?? null,
          });
          const checked = validateNativePolicy(policy);
          if (!checked.ok) { yield { type: "failed", blocked: false, reason: `the launch is refused: ${checked.errors.map((e) => `${e.code}: ${e.message}`).join("; ").slice(0, 300)}` }; return; }
          if (cancelled || request.signal.aborted) return;
          const unfit = await o.rightsProblem().catch(() => "whether NEXUS runs with ordinary rights could not be determined");
          if (unfit !== null) { yield { type: "failed", blocked: false, reason: `the program was not started: ${unfit}`.slice(0, 300) }; return; }
          if (cancelled || request.signal.aborted) return;
          // A conversation is continued where the program still has it. Where it does not, it says so before it starts anything, and the same
          // task, which carries the engineering record, begins a new one.
          let resume = request.resume !== undefined && CONVERSATION.test(request.resume) ? request.resume : undefined;
          for (;;) {
            const sessionId = resume ?? (o.newSessionId ?? randomUUID)();
            try {
              proc = o.launcher.launch({
                executable: "claude", args: nativeArgs(policy, o.role, sessionId, o.maxTurns, documentSchemaForTask(request.prompt), o.verifies === true, resume !== undefined), cwd: o.workspaceRoot,
                input: (resume !== undefined ? request.followUp : undefined) ?? request.prompt, signal: request.signal, timeoutMs: policy.timeoutMs,
                env: { ...buildChildEnvironment(o.envSource(), { allow: policy.envAllow, scrub: policy.envScrub, configDir: null }), ...NATIVE_FIXED_ENV, ...(o.fixFolder ? NATIVE_FOLDER_ENV : {}), ...(asking?.env ?? {}) },
              });
            } catch (e) { yield { type: "failed", blocked: false, reason: `the program could not be started: ${(e as Error).message}`.slice(0, 300) }; return; }
            let began = false;
            // A failure or fault before the program has shown any work is held until it is known whether this conversation is simply gone.
            const held: ProviderEvent[] = [];
            // What a continued conversation's program did and said, to tell a missing conversation from a turn that ran.
            const seen = { ran: false, said: "" };
            const source = proc.lines[Symbol.asyncIterator]();
            // The reader may stop at a fault without closing the program's output, so that what it writes afterwards is still read.
            const open: AsyncIterable<string> = { [Symbol.asyncIterator]: () => ({ next: () => source.next() }) };
            const lines = resume === undefined ? open : watched(open, seen);
            for await (const event of claudeEvents(lines, { sessionId, limits: o.limits, resumed: resume !== undefined, ...(o.noKeyMeans ? { noKeyMeans: o.noKeyMeans } : {}) })) {
              if (!began && resume !== undefined && !seen.ran && (held.length > 0 || event.type === "failed" || event.type === "invalid")) { held.push(event); continue; }
              began = true;
              yield* held.splice(0);
              yield event.type === "completed" ? { ...event, output: document(event.output) } : event.type === "started" ? { ...event, conversation: event.conversation ?? sessionId } : event;
            }
            if (began || resume === undefined || cancelled || request.signal.aborted) break;
            // Read on until the program ends or shows work. Work after a fault means the turn may be under way: it is ended, never repeated.
            if (!seen.ran) for await (const _line of watched(open, seen)) if (seen.ran) break;
            if (seen.ran) {
              // With nothing held the output is over, and how the program ended is judged below.
              if (held.length === 0) break;
              await shutDown().catch(() => undefined);
              yield* held;
              return;
            }
            const ended = await proc.exited;
            if (!conversationGone(`${seen.said}\n${ended.errors ?? ""}`, resume, ended.code)) { yield* held; break; }
            await proc.kill();
            resume = undefined;
          }
          const exit = await proc!.exited;
          if (exit.code !== 0) yield { type: "failed", blocked: false, reason: `the provider process ended unexpectedly: ${exit.code === null ? "no exit code" : `exit code ${exit.code}`}${exit.signal ? ` (${exit.signal})` : ""}` };
        } finally {
          // The same answer is given again to cancel(), which is what reports "not confirmed"; here it must not turn a result into an error.
          await shutDown().catch(() => undefined);
          // After the program: nothing of the run can ask any more, and the token and its file are gone.
          await closePrompts();
        }
      }
      return { events: events(), ran: () => proc !== undefined, cancel: async () => { cancelled = true; try { await shutDown(); } finally { if (asking !== undefined) await closePrompts(); } } };
    },
  };
}
export { NATIVE_UNVERIFIED_FLAGS };
