/**
 * NEXUS's side of every provider tool request. A request is checked against what this run is allowed, recorded, and only
 * then performed by the ExecutionSession, which applies the role's permissions and the path rules again. A request that
 * cannot be recorded is not performed.
 */
import { digestOf } from "../digest.ts";
import { NexusError } from "../errors.ts";
import { relPath } from "../execution/paths.ts";
import type { ExecutionSession, RolePermissions } from "../execution/types.ts";
import { bounded, redact, scrubPaths } from "../redact.ts";
import { TOOL_NAMES, type ToolDefinition, type ToolName, type ToolPort, type ToolRecord, type ToolReply } from "./types.ts";

const DEFAULT_MAX_CALLS = 200;
const MAX_REPLY_CHARS = 200_000;
/** A tool name or a path longer than this is none, and is not gone through to be cleaned. */
const MAX_NAME = 200;
const MAX_SUBJECT = 1024;
/** How many refused paths are kept to be named to the owner; every refusal is in the record. */
const MAX_OUTSIDE = 20;
const CHANGING: readonly ToolName[] = ["write_file", "delete_file"];
/** How many waiting requests of a closed run are judged before anything else gets a turn. Each may write a record. */
const JUDGED_AT_ONCE = 10;

type Args = Record<string, unknown>;
interface Tool {
  description: string;
  /** Every argument is a string, or a list of strings; `?` marks an optional one. */
  args: Record<string, "string" | "string?" | "strings?">;
  run(session: ExecutionSession, a: Args): Promise<string> | string;
}
/** Program output and errors go to the provider, so they are cleaned of host paths and tokens. File content is not: a model
 * that writes back what it read would otherwise damage the file. */
const outbound = (session: ExecutionSession, s: string): string => redact(scrubPaths(s, [{ path: session.root, label: "." }]));
const text = (v: unknown): string => v as string;
const list = (v: unknown): string[] | undefined => v as string[] | undefined;
const report = (s: ExecutionSession, r: { outcome: string; exitCode: number | null; stdout: string; stderr: string }): string =>
  outbound(s, `outcome: ${r.outcome}, exit code ${r.exitCode}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);

const TOOLS: Record<ToolName, Tool> = {
  list_files: { description: "List the files of the workspace.", args: {}, run: (s) => s.listFiles().join("\n") },
  read_file: { description: "Read one file of the workspace.", args: { path: "string" }, run: (s, a) => s.readFile(text(a.path)) },
  write_file: { description: "Create or replace one file of the workspace.", args: { path: "string", content: "string" }, run: (s, a) => { s.writeFile(text(a.path), text(a.content)); return "written"; } },
  delete_file: { description: "Delete one file of the workspace.", args: { path: "string" }, run: (s, a) => { s.deleteFile(text(a.path)); return "deleted"; } },
  run_tests: { description: "Run the workspace's tests.", args: { files: "strings?" }, run: async (s, a) => report(s, await s.run({ tool: "node-test", ...(a.files === undefined ? {} : { files: list(a.files)! }) })) },
  run_script: { description: "Run one script of the workspace.", args: { script: "string", args: "strings?" }, run: async (s, a) => report(s, await s.run({ tool: "node-script", script: text(a.script), ...(a.args === undefined ? {} : { args: list(a.args)! }) })) },
  git_status: { description: "Show the repository status.", args: {}, run: async (s) => report(s, await s.git({ op: "status" })) },
  git_diff: { description: "Show the changes.", args: {}, run: async (s) => report(s, await s.git({ op: "diff" })) },
  git_log: { description: "Show the history.", args: {}, run: async (s) => report(s, await s.git({ op: "log" })) },
  git_commit: { description: "Commit the changes.", args: { message: "string" }, run: async (s, a) => report(s, await s.git({ op: "commit", message: text(a.message) })) },
};

/** The tools a role's permissions can serve at all. */
export function toolsFor(p: RolePermissions): ToolName[] {
  const reads = p.workspace !== "none";
  const writes = p.workspace === "write";
  const verifies = reads && p.terminal !== "none";
  const develops = writes && p.terminal === "develop";
  const has: Record<ToolName, boolean> = {
    list_files: reads, read_file: reads, write_file: writes, delete_file: writes, run_tests: verifies, run_script: develops,
    git_status: verifies, git_diff: verifies, git_log: verifies, git_commit: develops,
  };
  return TOOL_NAMES.filter((name) => has[name]);
}

/** How these tools are described to a provider. */
export function toolDefinitions(names: readonly ToolName[]): ToolDefinition[] {
  return names.map((name) => {
    const { description, args } = TOOLS[name];
    const properties = Object.fromEntries(Object.entries(args).map(([k, kind]) => [k, kind.startsWith("strings") ? { type: "array", items: { type: "string" } } : { type: "string" }]));
    const required = Object.entries(args).filter(([, kind]) => !kind.endsWith("?")).map(([k]) => k);
    return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
  });
}

/**
 * How a use of a tool in a provider's stream is matched with the request NEXUS received: the name, and a fingerprint of the
 * arguments. A request may be megabytes, and what it carried is not kept for the rest of the run.
 */
export function callKey(tool: string, input: unknown): string {
  const name = String(tool).slice(0, MAX_NAME);
  try { return `${name} ${digestOf([tool, input])}`; } catch { return `${name} unreadable`; }
}

/** The path as the session will read it, or null when it is none: the session then refuses it itself. */
function changedPath(input: unknown): string | null {
  try { return relPath(input); } catch { return null; }
}

function badInput(tool: Tool, input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return "the arguments must be an object";
  const a = input as Args;
  for (const key of Object.keys(a)) if (!Object.hasOwn(tool.args, key)) return `unknown argument ${key.slice(0, 100)}`;
  for (const [key, kind] of Object.entries(tool.args)) {
    const v = a[key];
    if (v === undefined) { if (!kind.endsWith("?")) return `${key} is required`; continue; }
    const ok = kind.startsWith("strings") ? Array.isArray(v) && v.every((x) => typeof x === "string") : typeof v === "string";
    if (!ok) return `${key} has the wrong type`;
  }
  return null;
}

export interface Violation { code: "TOOL_NOT_ALLOWED" | "RECORDING_FAILED" | "CALL_LIMIT"; message: string }
export interface GatewayOptions {
  runId: string;
  session: ExecutionSession;
  allow: readonly ToolName[];
  /** Must be durable when it returns. If it throws, nothing is performed. */
  record(entry: ToolRecord): void;
  /** Called once, for the first request that must end the run. */
  onViolation?(violation: Violation): void;
  maxCalls?: number;
  /** Whether the approved plan allows this file to be changed. Without it, the role's permissions are the only limit. */
  approved?(path: string): boolean;
}

/** One request of a provider; `judged` once looked at while it was still waiting, with `reply` if it was refused then. */
interface Request { tool: string; input: unknown; judged?: true; reply?: ToolReply }
type Entry = {
  seq: number; name: string; given: Args;
  note(outcome: ToolRecord["outcome"], code: string): boolean;
  refuse(code: string, why: string): ToolReply;
};

export class ToolGateway implements ToolPort {
  #o: GatewayOptions;
  #offered: ToolName[];
  #seq = 0;
  #closed = false;
  #turn: Promise<unknown> = Promise.resolve();
  #violation: Violation | null = null;
  /** Received and not yet looked at, behind a request that is being served. */
  #waiting = new Set<Request>();
  /** One entry for every request received, performed or not. */
  readonly calls: string[] = [];
  /** Files a change was asked for that the approved plan does not allow. */
  readonly outsidePlan: string[] = [];

  constructor(options: GatewayOptions) {
    this.#o = options;
    const permitted = toolsFor(options.session.permissions);
    this.#offered = permitted.filter((name) => options.allow.includes(name));
  }

  get violation(): Violation | null { return this.#violation; }
  get offered(): readonly ToolName[] { return this.#offered; }

  definitions(): ToolDefinition[] { return toolDefinitions(this.#offered); }

  /** Nothing more is performed, from this call on. Nothing is written: what stops a run does not wait for the record. */
  seal(): void { this.#closed = true; }

  /**
   * After `seal`: what is still waiting its turn and may never be done is recorded and held against the run, without
   * waiting for the request in front of it. A few at a time, so that a long queue does not keep everything else waiting.
   */
  async judge(): Promise<void> {
    let looked = 0;
    for (const request of [...this.#waiting]) {
      if (looked > 0 && looked % JUDGED_AT_ONCE === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      if (request.judged || !this.#waiting.has(request)) continue; // its turn came first
      request.judged = true;
      looked += 1;
      request.reply = this.#forbidden(this.#entry(request), request) ?? undefined;
    }
  }

  /** `seal` and then `judge`. */
  close(): Promise<void> {
    this.seal();
    return this.judge();
  }

  /** Requests are served one at a time, in the order they arrive. Never rejects. */
  call(tool: string, input: unknown): Promise<ToolReply> {
    this.calls.push(callKey(tool, input));
    const request: Request = { tool, input };
    this.#waiting.add(request);
    const reply = this.#turn.then(() => this.#serve(request));
    this.#turn = reply.catch(() => undefined);
    return reply;
  }

  /** A request as it goes into the record, under the next number, and the ways it is noted. */
  #entry({ tool, input }: Request) {
    const seq = ++this.#seq;
    // Both come from the provider and go into the record: nothing shaped like a secret is copied there.
    const name = redact(bounded(String(tool), MAX_NAME)).slice(0, 80);
    const given = (input ?? {}) as Args;
    const subject = redact(bounded([given.path, given.script].find((v) => typeof v === "string")?.toString() ?? "", MAX_SUBJECT)).slice(0, 200);
    let inputSha256 = "";
    try { inputSha256 = digestOf(input); } catch { /* not representable: the input check refuses it */ }
    const note = (outcome: ToolRecord["outcome"], code: string): boolean => {
      try {
        this.#o.record({ runId: this.#o.runId, seq, tool: name, subject, inputSha256, outcome, code, at: new Date().toISOString() });
        return true;
      } catch {
        this.#violate("RECORDING_FAILED", "a tool request could not be recorded");
        return false;
      }
    };
    const refuse = (code: string, why: string): ToolReply => { note("refused", code); return { ok: false, content: `${code}: ${why}` }; };
    return { seq, name, given, note, refuse };
  }

  /** The refusal of a tool the run does not offer, or of a change the plan does not allow; null when it is neither. */
  #forbidden({ name, given, refuse }: Entry, { tool, input }: Request): ToolReply | null {
    const allowed = this.#offered.find((n) => n === tool);
    if (!allowed) {
      const reply = refuse("TOOL_NOT_ALLOWED", `${name} is not a tool of this run`);
      this.#violate("TOOL_NOT_ALLOWED", `the provider asked for ${name}, which this run does not offer`);
      return reply;
    }
    const path = !badInput(TOOLS[allowed], input) && this.#o.approved && CHANGING.includes(allowed) ? changedPath(given.path) : null;
    if (path === null || this.#o.approved!(path)) return null;
    if (this.outsidePlan.length < MAX_OUTSIDE) this.outsidePlan.push(redact(path));
    return refuse("OUTSIDE_PLAN", "the approved plan does not allow this file to be changed");
  }

  async #serve(request: Request): Promise<ToolReply> {
    this.#waiting.delete(request);
    if (request.reply) return request.reply; // refused when the run was closed
    const entry = this.#entry(request);
    const { seq, given, note, refuse } = entry;
    const { tool, input } = request;

    // One whose turn comes before it was judged is judged here.
    if (this.#closed) return this.#forbidden(entry, request) ?? refuse("CLOSED", "the run has ended");
    if (this.#violation) return refuse(this.#violation.code, "the run is being stopped");
    const allowed = this.#offered.find((n) => n === tool);
    if (!allowed) return this.#forbidden(entry, request)!;
    if (seq > (this.#o.maxCalls ?? DEFAULT_MAX_CALLS)) {
      const reply = refuse("CALL_LIMIT", "too many tool requests");
      this.#violate("CALL_LIMIT", "the run made more tool requests than it may");
      return reply;
    }
    const problem = badInput(TOOLS[allowed], input);
    if (problem) return refuse("BAD_INPUT", problem);
    const outside = this.#forbidden(entry, request);
    if (outside) return outside;
    if (!note("requested", "")) return { ok: false, content: "RECORDING_FAILED: the request could not be recorded, so it was not performed" };
    try {
      const content = await TOOLS[allowed].run(this.#o.session, given);
      note("done", "");
      return { ok: true, content: content.slice(0, MAX_REPLY_CHARS) };
    } catch (e) {
      if (e instanceof NexusError) return refuse(e.code, outbound(this.#o.session, e.message));
      note("failed", "TOOL_FAILED");
      return { ok: false, content: "TOOL_FAILED: the tool could not be carried out" };
    }
  }

  #violate(code: Violation["code"], message: string): void {
    if (this.#violation) return;
    this.#violation = { code, message };
    this.#o.onViolation?.(this.#violation);
  }
}
