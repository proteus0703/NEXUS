/**
 * The provider adapter for OpenAI Codex (NEXUS-15), as a Standard Mode connection: the vendor's UNMODIFIED program (`codex exec --json`), with its
 * own tools, inside its own sandbox, started by the launcher this adapter is given. Built from the vendor's documentation (non-interactive mode,
 * CLI reference, configuration reference), read 2026-12-21, and tested here only against synthetic stream lines: Codex is not installed on the
 * computer this was written on, and no run of it has been made. What the documentation does not say is marked UNVERIFIED below and is what the
 * owner's first supervised run shows.
 *
 * What NEXUS chooses of the vendor's own protections, and nothing else:
 *  - the sandbox: `read-only` for an Architect and a Reviewer, and for an Implementer whose connection names neither Command nor Edit;
 *    `workspace-write` otherwise. Never `danger-full-access`, and never the flags that bypass approvals or the sandbox.
 *  - the approval policy `never` (the vendor's documented value for non-interactive runs): Codex asks nobody and does without what its sandbox
 *    refuses. NEXUS calls that `dontAsk`. No permission prompt of Codex's is in force in such a run, and the owner is told so (CODEX_STANDARD_NOTE).
 *
 * Three kinds of fact, kept apart (NEXUS-15C, F5):
 *  - REQUESTED at launch and not said back by Codex: the model, the sandbox, the approval policy, the reasoning setting. The start report marks
 *    the model and the permission mode "configured"; they are what was asked for, not what was seen.
 *  - DETECTED by asking the program before the run: its version (`--version`) and how it is signed in (`login status`).
 *  - REPORTED by the run's own stream: that a session started, each thing it did (a command, a file change, a web search, an MCP call), token
 *    counts, its answer. Codex reports no list of its tools (marked "unreported") and no cost.
 * A command is recorded as a command, whichever sandbox it ran in: `ReadOnlyCommand` in the read-only sandbox, `Command` otherwise. NEXUS did not
 * see what a command did; that the read-only sandbox let it change nothing is Codex's own enforcement, which NEXUS selected and did not observe.
 */
import { nativeRulesFor, nativeToolName, type Connection } from "../../capabilities/connection.ts";
import type { BillingSource, ProviderAdapter, ProviderEvent, ProviderRequest, ToolPort } from "../../providers/types.ts";
import { CODEX_STANDARD_NOTE, codexBilling, codexVersion } from "../../providers/program-facts.ts";
import { document } from "../claude-code/events.ts";
import { outputSchemaForTask, taskWithContract } from "../claude-code/envelope.ts";
import { buildChildEnvironment } from "../claude-code/launch-plan.ts";
import { NATIVE_BASE_ENV } from "../claude-code/native-plan.ts";
import { ANSWER_SCHEMA_FILE, conversationGone, type NativeLauncher } from "../claude-code/native-adapter.ts";

/** The reasoning settings the vendor's configuration reference names for `model_reasoning_effort`. Which of them a model takes is the model's own. */
export const CODEX_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
/** Codex's own kinds of work, as the rules an owner approves: what an item of its stream is recorded as. */
export const CODEX_TOOLS = { readOnlyCommand: "ReadOnlyCommand", command: "Command", edit: "Edit", web: "WebSearch", mcp: "Mcp" } as const;
// What NEXUS reads of the program before a run, and the note shown to the owner, are in providers/program-facts.ts: the catalogue and the look for
// providers need them and are not adapters. They are passed on here so that an adapter's users find them in one place.
export { CODEX_STANDARD_NOTE, codexBilling, codexVersion };
/** Never given to the program: with them gone, what pays is whatever the owner signed in with in the vendor's program. */
export const CODEX_KEY_VARIABLES: readonly string[] = ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT"];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,99}$/;

export type CodexSandbox = "read-only" | "workspace-write";
export function codexSandbox(rules: readonly string[], role: string): CodexSandbox {
  const names = rules.map(nativeToolName);
  return role === "implementer" && (names.includes(CODEX_TOOLS.command) || names.includes(CODEX_TOOLS.edit)) ? "workspace-write" : "read-only";
}

/**
 * What a run is not given (Q8, as observed: the owner's browser-control server and account connectors came with a planning run, and it used one).
 * Ignoring the owner's configuration leaves out their MCP servers, plugins, profiles and trust of project files; their sign-in and their command
 * rules are still used (a rule that would widen the sandbox stops the run: `rulesProblem`). The
 * features are those that bring tools or personal context from elsewhere: the account's connectors, user hooks, memories, browser and computer control.
 * This is a default for every run, not a judgement on any tool: a capability the owner authorises for a project is to be added by name.
 */
export const CODEX_DISABLED: readonly string[] = ["apps", "plugins", "remote_plugin", "hooks", "memories", "browser_use", "browser_use_external",
  "browser_use_full_cdp_access", "computer_use", "in_app_browser", "image_generation", "skill_mcp_dependency_install"];
const ISOLATION: readonly string[] = ["--ignore-user-config", "--no-subagents", ...CODEX_DISABLED.flatMap((f) => ["--disable", f])];
/**
 * A resume is given all of it but the one setting that belongs to the thread. Codex 0.179.0 refuses that on a resume, before any model call
 * ("require a fresh local exec prompt"), and keeps it with the thread. Observed for every model it lists (2026-12-26, no model called): a
 * thread created with it offers no subagent tools when resumed without it. Every conversation NEXUS resumes is one NEXUS created with it.
 */
const RESUMED_ISOLATION: readonly string[] = ISOLATION.filter((flag) => flag !== "--no-subagents");

/** The arguments of one run. No shell reads them: a quote is part of the configuration value (TOML), not of a command line. */
export function codexArgs(o: { model: string; sandbox: CodexSandbox; cwd: string; effort?: string; outputSchema?: string; web?: boolean; resume?: string }): string[] {
  return [
    "exec", "--json", "--color", "never", "--skip-git-repo-check", ...(o.resume === undefined ? ISOLATION : RESUMED_ISOLATION), "--sandbox", o.sandbox, "--cd", o.cwd,
    // "default" names no model: Codex then uses the one it is set to.
    ...(o.model === "default" ? [] : ["--model", o.model]),
    "-c", 'approval_policy="never"',
    // Which Windows sandbox runs the commands was in the owner's file, which is not read: with none named, Codex rejects every command.
    "-c", 'windows.sandbox="elevated"',
    ...(o.web ? [] : ["-c", 'web_search="disabled"']),
    ...(o.effort === undefined ? [] : ["-c", `model_reasoning_effort="${o.effort}"`]),
    ...(o.outputSchema === undefined ? [] : ["--output-schema", o.outputSchema]), // the program reads this file and asks for a strict answer
    ...(o.resume === undefined ? [] : ["resume", o.resume]), // sandbox and isolation above are sent again: a continued conversation is held to them too
    "-", // the task is read from standard input
  ];
}

/** A model's last message as the document it was asked for: the JSON itself, or the JSON inside one fenced block; otherwise the text as it is. */
export function answerDocument(said: string): unknown {
  const direct = document(said.trim());
  if (typeof direct !== "string") return direct;
  const fenced = said.match(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/);
  return fenced ? document(fenced[1]!.trim()) : said;
}

/**
 * Observed (live qualification, 2026-12-24, and reproduced with `codex sandbox`, no model): the sandbox's account may read the working folder but
 * not list the folders above it. PowerShell then opens at a drive root, so that relative paths miss and a listing covers the drive; Node cannot
 * resolve a script's path. This is what works there. It grants nothing: it is how to use what the sandbox already allows.
 */
export const CODEX_WINDOWS_SHELL = "\n\nYour shell may open outside the working folder. Begin every PowerShell command with exactly this, then use relative paths, and never list or search outside the working folder:\n$env:NODE_OPTIONS='--preserve-symlinks --preserve-symlinks-main'; New-PSDrive -Name NX -PSProvider FileSystem -Root ([Environment]::CurrentDirectory) | Out-Null; Set-Location NX:\\;\nFor git use: git -c safe.directory=* <arguments>.";

type Line = Record<string, unknown>;
const text = (v: unknown, max = 300): string => (typeof v === "string" ? v : "").slice(0, max);
const whole = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** What one item of Codex's stream is, as a tool the owner approved or did not; null for what is not a tool (a message, reasoning, a plan). */
export function codexItemTool(type: string, sandbox: CodexSandbox): string | null {
  switch (type) {
    // A command is a command. In the read-only sandbox it has its own name, so that an owner can approve that and not the other.
    case "command_execution": return sandbox === "read-only" ? CODEX_TOOLS.readOnlyCommand : CODEX_TOOLS.command;
    case "file_change": return CODEX_TOOLS.edit;
    case "web_search": return CODEX_TOOLS.web;
    case "mcp_tool_call": return CODEX_TOOLS.mcp;
    default: return null;
  }
}

export interface CodexAdapterOptions {
  launcher: NativeLauncher;
  rightsProblem: () => Promise<string | null>;
  /** Why Codex's own rules, as they would be loaded for this environment and folder, forbid a run; null when they do not (runner/codex-rules.ts). */
  rulesProblem: (env: Readonly<Record<string, string>>, workspaceRoot: string) => Promise<string | null>;
  connection: Connection;
  role: "architect" | "implementer" | "reviewer";
  workspaceRoot: string;
  envSource: () => Record<string, string | undefined>;
  timeoutMs: number;
  /** Runs the vendor's program with these arguments and nothing on standard input, and says what it printed. Used for its version and its sign-in. */
  ask: (args: string[], env: Record<string, string>) => Promise<{ code: number | null; out: string }>;
  maxLineBytes?: number;
}

export function codexAdapter(o: CodexAdapterOptions): ProviderAdapter {
  const c = o.connection;
  return {
    id: "codex", transport: "live", reportsCost: false,
    start(request: ProviderRequest, _tools: ToolPort) {
      let proc: ReturnType<NativeLauncher["launch"]> | undefined;
      let cancelled = false;
      let ended: Promise<void> | undefined;
      const shutDown = (): Promise<void> => (ended ??= (async () => { await proc?.kill(); })());
      const no = (reason: string): ProviderEvent => ({ type: "failed", blocked: false, reason: reason.slice(0, 300) });

      async function* events(): AsyncGenerator<ProviderEvent> {
        try {
          if (c.execution !== "native" || c.permissionMode !== "dontAsk") { yield no("Codex runs only as a Standard Mode connection that asks nobody (its approval policy is never, and its own sandbox decides)"); return; }
          if (!MODEL.test(request.model)) { yield no("that is not a model name"); return; }
          if (request.effort !== undefined && !CODEX_EFFORTS.includes(request.effort)) { yield no(`Codex has no reasoning setting called ${String(request.effort).slice(0, 40)}`); return; }
          const sandbox = codexSandbox(c.nativeTools ?? [], o.role);
          const env = buildChildEnvironment(o.envSource(), { allow: [...NATIVE_BASE_ENV], scrub: [...CODEX_KEY_VARIABLES], configDir: null });
          const unfit = await o.rightsProblem().catch(() => "whether NEXUS runs with ordinary rights could not be determined");
          if (unfit !== null) { yield no(`the program was not started: ${unfit}`); return; }
          const rules = await o.rulesProblem(env, o.workspaceRoot).catch(() => "Codex's own rules could not be read");
          if (rules !== null) { yield no(`the program was not started: ${rules}`); return; }
          if (cancelled || request.signal.aborted) return;
          // Two questions to the program itself, neither of which calls a model: which version it is, and how it is signed in.
          let version: string | null;
          let billing: BillingSource;
          try {
            version = codexVersion((await o.ask(["--version"], env)).out);
            billing = codexBilling(await o.ask(["login", "status"], env));
          } catch (e) { yield no(`the program could not be started: ${(e as Error).message}`); return; }
          if (version === null) { yield no("Codex did not say which version it is"); return; }
          if (billing === "unknown") { yield { type: "failed", blocked: true, reason: "Codex is not signed in, or NEXUS could not tell how: open Codex yourself and sign in, then run this step again" }; return; }
          // Before any task is given to Codex (NEXUS-15C, F1): what would pay is what the owner approved for this connection, or nothing is started.
          if (!c.billingAllowed.includes(billing)) {
            yield { type: "failed", blocked: true, reason: `Codex is signed in so that a run would be paid from ${billing}, and this connection is approved for ${c.billingAllowed.join(", ") || "nothing"} only: nothing was started. Sign in to Codex the other way, or make a connection for ${billing}` };
            return;
          }
          if (cancelled || request.signal.aborted) return;
          let resume = request.resume !== undefined && /^[A-Za-z0-9][A-Za-z0-9-]{7,79}$/.test(request.resume) ? request.resume : undefined;
          const launch = (): ProviderEvent | null => {
          try {
            const schema = outputSchemaForTask(request.prompt);
            proc = o.launcher.launch({
              executable: "codex", args: codexArgs({ model: request.model, sandbox, cwd: o.workspaceRoot, ...(resume === undefined ? {} : { resume }), web: nativeRulesFor(c.nativeTools ?? [], o.role).map(nativeToolName).includes(CODEX_TOOLS.web), ...(request.effort === undefined ? {} : { effort: request.effort }), ...(schema === undefined ? {} : { outputSchema: ANSWER_SCHEMA_FILE }) }),
              ...(schema === undefined ? {} : { answerSchema: JSON.stringify(schema) }),
              cwd: o.workspaceRoot, input: taskWithContract((resume !== undefined ? request.followUp : undefined) ?? request.prompt) + (process.platform === "win32" ? CODEX_WINDOWS_SHELL : ""), signal: request.signal, timeoutMs: Math.min(o.timeoutMs, request.authorisedMs ?? o.timeoutMs), env,
            });
          } catch (e) { return no(`the program could not be started: ${(e as Error).message}`); }

            return null;
          };
          const refused = launch();
          if (refused) { yield refused; return; }

          const seen = new Set<string>();
          let started = false;
          // A continued conversation whose program shows work done, and what its error lines say.
          let ran = false;
          let said = "";
          let turns = 0;
          let answer: string | null = null;
          let failed = false;
          for (;;) {
          for await (const raw of proc!.lines) {
            if (raw.trim() === "") continue;
            if (raw.length > (o.maxLineBytes ?? 4_000_000)) { yield { type: "invalid", reason: "a line of the program's output is too long" }; return; }
            let line: Line;
            try { line = JSON.parse(raw) as Line; } catch { continue; } // what is not an event (a notice of the program's) is not judged
            if (typeof line !== "object" || line === null) continue;
            const type = text(line.type, 60);
            if (!started) {
              if (type === "error") said += `\n${text((line.error as Line | undefined)?.message) || text(line.message)}`;
              if (type.startsWith("turn.") || type.startsWith("item.")) ran = true;
              // A continued conversation may be worked on without being announced again: its turn is read as it is, never run a second time.
              const unannounced = resume !== undefined && (type === "turn.started" || type === "turn.completed" || type.startsWith("item."));
              if (type !== "thread.started" && !unannounced && !(ran && type === "turn.failed")) continue;
              if (type !== "turn.failed") {
                started = true;
                const thread = text(line.thread_id, 80) || (unannounced ? resume! : "");
                // The session started: that much Codex reported. The rest of this report is what NEXUS asked for or found out before, and says so.
                const diverted = resume !== undefined && thread !== "" && thread !== resume;
                yield { type: "started", model: request.model, runtime: version, billing, tools: [], foreign: [], permissionMode: "dontAsk", context: [`codex-sandbox:${sandbox}`, ...(diverted ? ["conversation-changed"] : [])], ...(thread ? { conversation: thread } : {}), ...(diverted ? { diverted } : {}),
                  basis: { model: "configured", permissionMode: "configured", runtime: "detected", billing: "detected", tools: "unreported" } };
                if (type === "thread.started") continue;
              }
            }
            if (type === "turn.completed") {
              turns += 1;
              const u = (line.usage ?? {}) as Line;
              // Codex's input_tokens already includes what it names as cached.
              yield { type: "usage", inputTokens: whole(u.input_tokens), outputTokens: whole(u.output_tokens), costUsdEstimate: null, ...(Number.isSafeInteger(u.cached_input_tokens) && (u.cached_input_tokens as number) >= 0 ? { cachedInputTokens: u.cached_input_tokens as number } : {}) };
            } else if (type === "turn.failed" || type === "error") {
              failed = true;
              const said = text((line.error as Line | undefined)?.message) || text(line.message) || "Codex reported a failure";
              // As the program words it (0.179.0), or as the model's own service codes it.
              const full = /context window|context_length_exceeded/i.test(said);
              yield { type: "failed", blocked: full || /usage limit|rate limit|quota|sign in|login|401|429/i.test(said), reason: `Codex: ${said}`, ...(full ? { limit: "context" as const } : {}) };
            } else if (type.startsWith("item.")) {
              const item = (line.item ?? {}) as Line;
              const kind = text(item.type, 60);
              // How this program's stream names a compaction is not established, so an item that calls itself one is taken at its word.
              if (/compaction/i.test(kind)) { if (type === "item.completed") yield { type: "context", kind: "compaction" }; continue; }
              if (kind === "agent_message") { if (type === "item.completed") answer = typeof item.text === "string" ? item.text : answer; continue; }
              const tool = codexItemTool(kind, sandbox);
              const id = text(item.id, 80) || `${kind}:${seen.size}`;
              if (tool === null) continue;
              // Reported once for each thing Codex does. What the owner did not approve ends the run (the supervisor), after the fact.
              if (!seen.has(id)) {
                seen.add(id);
                const paths = Array.isArray(item.changes) ? (item.changes as Line[]).map((c) => text(c?.path, 300)).filter(Boolean).join(", ") : "";
                yield { type: "foreign-tool", name: tool, callId: id, input: { ...(typeof item.command === "string" ? { command: item.command } : {}), ...(paths ? { path: paths } : {}) } };
              }
              if (type === "item.completed") {
                const exit = Number.isSafeInteger(item.exit_code) ? (item.exit_code as number) : undefined;
                const output = typeof item.aggregated_output === "string" ? item.aggregated_output : undefined;
                yield { type: "tool-result", callId: id, ok: item.status !== "failed" && (exit ?? 0) === 0, ...(exit === undefined ? {} : { exit }), ...(output === undefined ? {} : { text: output }) };
              }
            }
          }
            // Only a conversation the program confirms it does not have is begun again, and only where nothing was run.
            if (started || ran || resume === undefined || cancelled || request.signal.aborted) break;
            const ended = await proc!.exited;
            if (!conversationGone(`${said}\n${ended.errors ?? ""}`, resume, ended.code)) break;
            await proc!.kill();
            resume = undefined;
            const again = launch();
            if (again) { yield again; return; }
          }
          const exit = await proc!.exited;
          if (!started) { yield no(`Codex ended without starting a session${exit.code === null ? "" : ` (exit code ${exit.code})`}`); return; }
          if (failed) return;
          if (exit.code !== 0) { yield no(`the provider process ended unexpectedly: ${exit.code === null ? "no exit code" : `exit code ${exit.code}`}${exit.signal ? ` (${exit.signal})` : ""}`); return; }
          if (answer === null) { yield no("Codex ended without an answer"); return; }
          yield { type: "completed", output: answerDocument(answer), turns: Math.max(1, turns) };
        } finally {
          await shutDown().catch(() => undefined);
        }
      }
      return { events: events(), ran: () => proc !== undefined, cancel: async () => { cancelled = true; await shutDown(); } };
    },
  };
}
