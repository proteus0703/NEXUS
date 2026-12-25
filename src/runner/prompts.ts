/**
 * The owner's answers to a provider's own permission prompts (NEXUS-14 Q5). In a mode that asks, the vendor's program sends
 * each prompt it would have shown to the tool named by `--permission-prompt-tool`; that tool is `approve`, served by NEXUS's
 * loopback tool server for the one run. This desk is what stands behind it: it shows the owner what is asked, waits for the
 * owner's answer, and gives the program that answer and no other.
 *
 * Where the owner left an assignment unattended (NXR-1), nothing is put to them and everything that would have been is refused.
 *
 * What it never does: allow anything the owner has not: by their answer, or by the delegation they gave the assignment (delegation.ts).
 * What it never does besides: No answer in time, a run that ended, a request that could not be read or
 * recorded, a request for a tool the connection does not name, a writing tool for a role that reads, a check: each is a
 * refusal. The provider's own rules come first and are not changed: a deny rule never reaches here, and what the owner
 * pre-approved is not asked about. The provider's program enforces the answer; NEXUS records that it was asked and what was
 * answered, by tool name and a hash of the input, never the input itself.
 *
 * Documented basis (code.claude.com/docs, read 2026-12-21): the answer is one text block holding `{"behavior":"allow"}` or
 * `{"behavior":"deny","message":...}`. The fields of the request are not documented; `tool_name` and `input` are what the
 * vendor's SDK names them, and a request without them is refused. Not exercised against the vendor's program yet.
 */
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openToolServer, type ToolServerEvent } from "../toolserver/server.ts";
import { nativeReadsOnly, nativeRulesFor, nativeToolName, type Connection } from "../capabilities/connection.ts";
import { digestOf } from "../digest.ts";
import { NexusError } from "../errors.ts";
import { redactCommand, type PermissionRecord, type Ruling } from "../delegation.ts";
import type { Owner } from "../execution/types.ts";
import type { ToolDefinition, ToolPort, ToolRecord, ToolReply } from "../providers/types.ts";

/** The tool's name on NEXUS's tool server, and as the vendor's program names it. */
export const PROMPT_TOOL = "approve";
export const PROMPT_TOOL_FULL = `mcp__nexus__${PROMPT_TOOL}`;
/**
 * How long the owner has for one prompt. The run's own time limit keeps running meanwhile and ends the wait too.
 *
 * Observed in the owner's Q5 run (2026-12-21, program 2.1.353): with a wait of 60 s here, NEXUS sent its refusal 60.005 s after the
 * request arrived, and the program had by then stopped waiting by itself and told the model "the call timed out; no result was
 * received". The command did not run either way, but the program got no answer from NEXUS. The program's own limit is not
 * documented for this tool; it was not longer than about 60 s then. So NEXUS answers well before that, and its refusal is what
 * the program is told.
 */
export const PROMPT_MS = 45_000;
/** One run may ask this often, and have this many prompts open at once; past that it is refused without the owner being asked. */
const MAX_PROMPTS = 30;
const MAX_OPEN = 4;
/** Requests a delegation may answer in one run; a run that asks more is going round. */
const MAX_DELEGATED = 100;
/** What the owner is shown of a request. Past this it is cut, and the owner is told so. */
const SHOWN_CHARS = 4_000;
/** A request larger than this is not copied back into the answer (the vendor's own advice for large inputs). */
const ECHO_CHARS = 30_000;

export type PromptOutcome = "OWNER_ALLOWED" | "OWNER_REFUSED" | "PROMPT_TIMEOUT" | "RUN_ENDED" | "CHECK_ANSWERS_NONE" | "TOOL_NOT_APPROVED" | "ROLE_READS_ONLY" | "PROMPT_UNREADABLE" | "TOO_MANY_PROMPTS" | "RECORDING_FAILED" | "UNATTENDED" | "AWAITS_DECISION" | "DECLINED";
export interface PendingPrompt {
  id: string; runId: string; connectionId: string; projectId: string; assignmentId: string; role: string;
  /** The provider's own tool the program wants to use, by name. */
  tool: string;
  /** What it wants to do with it, as the program sent it; `cut` when it was longer than is shown. */
  detail: string; cut: boolean;
  askedAt: string; expiresAt: string;
}
interface Open extends PendingPrompt { settle(outcome: PromptOutcome): void }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const said = (v: unknown): string | undefined => (typeof v === "string" && v !== "" && v.length <= 200 ? v : undefined);
const WHY: Record<Exclude<PromptOutcome, "OWNER_ALLOWED">, string> = {
  OWNER_REFUSED: "the owner refused this request",
  PROMPT_TIMEOUT: "the owner did not answer in time, which counts as a refusal",
  RUN_ENDED: "the run ended before the owner answered",
  CHECK_ANSWERS_NONE: "a connection check answers no permission request",
  TOOL_NOT_APPROVED: "this tool is not one the owner approved for this connection",
  ROLE_READS_ONLY: "this role only reads: it is not given a tool that writes, runs or reaches out",
  PROMPT_UNREADABLE: "the request could not be read, so it was not shown to the owner",
  TOO_MANY_PROMPTS: "the run asked more often than it may",
  RECORDING_FAILED: "the request could not be recorded, so it was not approved",
  UNATTENDED: "the owner is away and asked not to be asked: what was not approved beforehand does not run. Do not try it another way",
  AWAITS_DECISION: "this needs a decision, which is made after your run and is recorded. Do not try it another way: finish what does not need it and say in your answer what waits",
  DECLINED: "this command was already refused or left out. Do not try it another way",
};

/** What the owner is shown: a command or a path where the request has one, and otherwise the request as it came. */
function shown(input: Record<string, unknown>): { detail: string; cut: boolean } {
  const line = typeof input.command === "string" ? input.command : typeof input.file_path === "string" ? input.file_path : JSON.stringify(input, null, 1);
  const rest = typeof input.command === "string" || typeof input.file_path === "string" ? Object.keys(input).filter((k) => k !== "command" && k !== "file_path") : [];
  const full = rest.length ? `${line}\n(also given: ${rest.join(", ")})` : line;
  return { detail: full.slice(0, SHOWN_CHARS), cut: full.length > SHOWN_CHARS };
}

export interface PromptDeskOptions {
  /** Each request and each answer is written here first; one that cannot be written is refused. */
  record(entry: ToolRecord): void;
  now?: () => number;
  waitMs?: number;
  /** Whether the owner left this assignment unattended: then nothing is put to them. */
  unattended?(projectId: string, assignmentId: string): boolean;
  /** What the owner's delegation says of a request (delegation.ts). Without it, nothing is delegated. */
  rule?(owner: Owner, connection: Connection, tool: string, input: Record<string, unknown>): Ruling;
  /** Whether a Reviewer's or Architect's request is delegated verification (delegation.ts). Without it, they only read. */
  verifies?(owner: Owner, connection: Connection, input: Record<string, unknown>): boolean;
  /** Keeps the request, redacted, with what became of it, for the owner and the Architect. One that throws refuses nothing. */
  note?(owner: Owner, record: PermissionRecord): void;
}

export class PromptDesk {
  #o: PromptDeskOptions;
  #open = new Map<string, Open>();
  constructor(o: PromptDeskOptions) { this.#o = o; }

  /** What waits for the owner, oldest first; of one project, or of all. */
  pending(projectId?: string): PendingPrompt[] {
    return [...this.#open.values()].filter((p) => projectId === undefined || p.projectId === projectId)
      .map(({ settle: _settle, ...p }) => p).sort((a, b) => (a.askedAt < b.askedAt ? -1 : a.askedAt > b.askedAt ? 1 : 0));
  }

  /**
   * The owner's answer to one prompt that is still open. `authorise` is given the prompt before anything is answered, and
   * throws where the one who answers is not the owner.
   */
  answer(id: string, verdict: unknown, authorise: (prompt: PendingPrompt) => void): PendingPrompt {
    if (verdict !== "allow" && verdict !== "deny") throw new NexusError("INVALID_INPUT", "the answer is allow or deny");
    const open = this.#open.get(id);
    if (!open) throw new NexusError("PROMPT_NOT_FOUND", "that request is no longer waiting: it was answered, it ran out of time, or its run ended");
    { const { settle: _s, ...asked } = open; authorise(asked); }
    const { settle, ...prompt } = open;
    settle(verdict === "allow" ? "OWNER_ALLOWED" : "OWNER_REFUSED");
    return prompt;
  }

  /** Refuses what already waits for one assignment: its owner has just left it unattended. */
  refuseWaiting(projectId: string, assignmentId: string): void {
    for (const open of [...this.#open.values()]) if (open.projectId === projectId && open.assignmentId === assignmentId) open.settle("UNATTENDED");
  }

  /**
   * The tool one run's program is given. `answers: false` is a connection check, which is refused everything. The signal is
   * the run's: when it is aborted (the run ended, a pause, a halt, the time limit), every open prompt of the run is refused.
   */
  port(owner: Owner, connection: Connection, signal: AbortSignal, o: { answers: boolean }): ToolPort {
    const now = this.#o.now ?? Date.now;
    const approved = new Set(nativeRulesFor(connection.nativeTools ?? [], owner.role).map(nativeToolName));
    let asked = 0;
    let open = 0;
    const write = (seq: number, subject: string, hash: string, outcome: ToolRecord["outcome"], code: string): boolean => {
      try { this.#o.record({ runId: owner.runId, seq, tool: PROMPT_TOOL, subject, inputSha256: hash, outcome, code, at: new Date(now()).toISOString() }); return true; }
      catch { return false; }
    };
    const deny = (why: Exclude<PromptOutcome, "OWNER_ALLOWED">): ToolReply => ({ ok: true, content: JSON.stringify({ behavior: "deny", message: `NEXUS: ${WHY[why]}.` }) });

    const call = async (tool: string, raw: unknown): Promise<ToolReply> => {
      // Anything but the one tool is not a tool of this server.
      if (tool !== PROMPT_TOOL) return { ok: false, content: "TOOL_NOT_ALLOWED: this server answers permission requests only" };
      const seq = ++asked;
      const request = isRecord(raw) ? raw : {};
      const name = said(request.tool_name) ?? said(request.toolName);
      const input = isRecord(request.input) ? request.input : undefined;
      const hash = digestOf(input ?? null);
      const subject = name ?? "unnamed";
      if (!write(seq, subject, hash, "requested", "")) return deny("RECORDING_FAILED");
      let ruling: Ruling = { kind: "none" };
      const target = input === undefined ? "" : String(input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? "");
      /** The readable side of the record: what was asked, redacted, and what became of it. */
      const keep = (disposition: PermissionRecord["disposition"], why: string): void => {
        if (name === undefined || input === undefined) return;
        const shownAs = redactCommand(target);
        try {
          this.#o.note?.(owner, {
            runId: owner.runId, seq, at: new Date(now()).toISOString(), tool: name, command: shownAs.text, masked: shownAs.masked, digest: digestOf(target),
            scope: ruling.kind === "judge" ? "architect" : "owner", script: ruling.kind === "judge" || ruling.kind === "outside" ? ruling.script ?? null : null,
            scriptDigest: ruling.kind === "judge" || ruling.kind === "outside" ? ruling.scriptDigest ?? null : null, disposition, why,
          });
        } catch { /* the run record above already holds that it was asked and answered */ }
      };
      const refuse = (why: Exclude<PromptOutcome, "OWNER_ALLOWED">): ToolReply => {
        write(seq, subject, hash, "refused", why);
        keep(why === "AWAITS_DECISION" ? "WAITING" : "REFUSED", ruling.kind === "outside" ? ruling.why : why);
        return deny(why);
      };
      const allow = (code: string): ToolReply => {
        // The run may have ended while the answer was on its way: an allowance is for a run that is still the owner's to watch.
        if (signal.aborted) return refuse("RUN_ENDED");
        if (!write(seq, subject, hash, "done", code)) return deny("RECORDING_FAILED");
        keep("ALLOWED", code);
        const echo = JSON.stringify(input).length <= ECHO_CHARS;
        return { ok: true, content: JSON.stringify({ behavior: "allow", ...(echo ? { updatedInput: input } : {}) }) };
      };
      if (name === undefined || input === undefined) return refuse("PROMPT_UNREADABLE");
      if (!o.answers) return refuse("CHECK_ANSWERS_NONE");
      if (owner.role !== "implementer" && name === "Bash" && this.#o.verifies !== undefined) {
        // Exactly a delegated test command, or nothing: these roles are never put to the owner.
        let may = false;
        try { may = !signal.aborted && this.#o.verifies(owner, connection, input); } catch { may = false; }
        return may && seq <= MAX_DELEGATED ? allow("DELEGATED_VERIFICATION") : refuse("ROLE_READS_ONLY");
      }
      if (owner.role !== "implementer" && !nativeReadsOnly(name)) return refuse("ROLE_READS_ONLY");
      if (!approved.has(nativeToolName(name))) return refuse("TOOL_NOT_APPROVED");
      if (signal.aborted) return refuse("RUN_ENDED");
      // A delegation is the Implementer's alone.
      try { ruling = (owner.role === "implementer" ? this.#o.rule?.(owner, connection, name, input) : undefined) ?? ruling; } catch { ruling = { kind: "none" }; }
      if (ruling.kind === "allow") return seq > MAX_DELEGATED ? refuse("TOO_MANY_PROMPTS") : allow(`DELEGATED_${ruling.basis.replace("-", "_").toUpperCase()}`);
      if (ruling.kind === "declined") return refuse("DECLINED");
      if (this.#o.unattended?.(owner.projectId, owner.assignmentId) === true) {
        return refuse(ruling.kind === "none" ? "UNATTENDED" : seq > MAX_DELEGATED ? "TOO_MANY_PROMPTS" : "AWAITS_DECISION");
      }
      if (seq > MAX_PROMPTS || open >= MAX_OPEN) return refuse("TOO_MANY_PROMPTS");

      const id = `PROMPT-${randomBytes(6).toString("hex")}`;
      const waitMs = this.#o.waitMs ?? PROMPT_MS;
      open += 1;
      const outcome = await new Promise<PromptOutcome>((resolve) => {
        const done = (result: PromptOutcome): void => {
          if (!this.#open.delete(id)) return; // answered once: a later answer, a timeout or the run's end changes nothing
          clearTimeout(timer);
          signal.removeEventListener("abort", ended);
          resolve(result);
        };
        const ended = (): void => done("RUN_ENDED");
        const timer = setTimeout(() => done("PROMPT_TIMEOUT"), waitMs);
        this.#open.set(id, {
          id, runId: owner.runId, connectionId: connection.id, projectId: owner.projectId, assignmentId: owner.assignmentId, role: owner.role, tool: name, ...shown(input),
          askedAt: new Date(now()).toISOString(), expiresAt: new Date(now() + waitMs).toISOString(), settle: done,
        });
        signal.addEventListener("abort", ended, { once: true });
      });
      open -= 1;
      if (outcome !== "OWNER_ALLOWED") return refuse(outcome);
      return allow("OWNER_ALLOWED");
    };
    const definition = {
      name: PROMPT_TOOL, description: "Asks the owner of this computer whether the provider's program may use one of its own tools. Called by the program itself, not by the model.",
      inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" }, tool_use_id: { type: "string" } }, required: ["tool_name", "input"] },
    } as unknown as ToolDefinition;
    return { definitions: () => [definition], call };
  }
}

/** The variable the MCP configuration reads the run's token from. The file itself holds no token. */
export const PROMPT_TOKEN_ENV = "NEXUS_TOOL_TOKEN";
/** What the run's adapter is handed: the tool's full name, the configuration's path, the one variable for the program, and how to end it all. */
export interface RunPrompts { tool: string; mcpConfigPath: string; env: Record<string, string>; close(): Promise<void> }
export interface RunPromptsOptions {
  desk: PromptDesk; owner: Owner; connection: Connection;
  /** The run's own folder in NEXUS's data, where the MCP configuration is written and removed again. */
  folder: string;
  signal: AbortSignal; lifetimeMs: number;
  /** False for a connection check. */
  answers: boolean;
  onEvent?(event: ToolServerEvent): void;
}
/**
 * What one run in a mode that asks is given: NEXUS's loopback tool server with the one tool `approve`, good for this run's
 * token only, and the MCP configuration that names it. Closing revokes the token, removes the file and stops the server.
 */
export async function openRunPrompts(o: RunPromptsOptions): Promise<RunPrompts> {
  const server = await openToolServer({
    tools: o.desk.port(o.owner, o.connection, o.signal, { answers: o.answers }), lifetimeMs: o.lifetimeMs, signal: o.signal,
    ...(o.onEvent ? { onEvent: o.onEvent } : {}),
  });
  const file = join(o.folder, "approval-mcp.json");
  try {
    writeFileSync(file, JSON.stringify({ mcpServers: { nexus: { type: "http", url: server.url, headers: { Authorization: `Bearer \${${PROMPT_TOKEN_ENV}}` } } } }), { flag: "wx" });
  } catch (e) { await server.close(); throw e; }
  return {
    tool: PROMPT_TOOL_FULL, mcpConfigPath: file, env: { [PROMPT_TOKEN_ENV]: server.token },
    close: async () => { server.revoke("the run is over"); try { rmSync(file, { force: true }); } finally { await server.close(); } },
  };
}
