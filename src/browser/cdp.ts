/**
 * Chrome DevTools Protocol over the remote-debugging pipe: one JSON message per NUL-terminated chunk. No port is involved.
 */
import { inTurns, type PipeReader, type PipeWriter } from "../execution/process.ts";
import { NexusError } from "../errors.ts";

export type Params = Record<string, unknown>;
export interface CdpEvent { method: string; params: Record<string, unknown>; sessionId?: string }

/** What the browser sends: an answer to a numbered question, or an event. */
interface Incoming { id?: unknown; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string }

/** A single message larger than this ends the connection rather than filling memory. */
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
/**
 * How large an event may be whose size a page chooses and that NEXUS can do without. A larger one is let go as it
 * arrives: what a page prints (said to have been left out), and what passes over its connections (NEXUS reads none of it).
 */
export const MAX_SAID_BYTES = 1024 * 1024;
const SAID = /^\{"method":"(Runtime\.consoleAPICalled|Runtime\.exceptionThrown|Log\.entryAdded)"/;
const UNREAD = /^\{"method":"Network\./;

interface Waiting { resolve(result: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout>; sessionId?: string }

export class CdpConnection {
  #out: PipeWriter;
  #next = 0;
  #waiting = new Map<number, Waiting>();
  #parts: Buffer[] = [];
  #buffered = 0;
  /** The message arriving is being let go; `say` is what is told of it when it has passed. */
  #leaving: { say: CdpEvent | null } | null = null;
  #dead: Error | null = null;
  #listeners: Array<(event: CdpEvent) => void> = [];

  #broken: () => void;

  /** `broken` is called once when the connection can no longer be used; the browser must not outlive it. */
  constructor(out: PipeWriter, input: PipeReader, broken: () => void) {
    this.#out = out;
    this.#broken = broken;
    input.on("data", inTurns(input, (chunk: Buffer) => this.#receive(chunk)));
    input.on("error", (e) => this.fail(new NexusError("BROWSER_FAILED", `the browser pipe failed: ${e.message}`)));
  }

  onEvent(listener: (event: CdpEvent) => void): void { this.#listeners.push(listener); }

  /** `T` is the shape the caller reads from the answer; see protocol.ts. */
  send<T = unknown>(method: string, params: Params = {}, sessionId?: string, timeoutMs = 30_000): Promise<T> {
    if (this.#dead) return Promise.reject(this.#dead);
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id);
        reject(new NexusError("BROWSER_FAILED", `the browser did not answer ${method} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#waiting.set(id, { resolve: (result) => resolve(result as T), reject, timer, sessionId });
      this.#out.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }

  /** A target that went away never answers what was asked of it. */
  forget(sessionId: string): void {
    for (const [id, w] of this.#waiting) {
      if (w.sessionId !== sessionId) continue;
      clearTimeout(w.timer);
      this.#waiting.delete(id);
      w.reject(new NexusError("BROWSER_FAILED", "the tab was closed"));
    }
  }

  fail(reason: Error): void {
    if (this.#dead) return;
    this.#dead = reason;
    this.#parts = [];
    for (const w of this.#waiting.values()) { clearTimeout(w.timer); w.reject(reason); }
    this.#waiting.clear();
    this.#broken();
  }

  #receive(chunk: Buffer): void {
    let from = 0;
    while (!this.#dead) {
      const end = chunk.indexOf(0, from);
      const part = chunk.subarray(from, end < 0 ? chunk.length : end);
      const before = this.#buffered;
      this.#buffered += part.length; // counted whether it is held or let go: the size limit is one
      if (this.#buffered > MAX_MESSAGE_BYTES) {
        this.fail(new NexusError("BROWSER_FAILED", "the browser sent a message over the size limit"));
        return;
      }
      if (!this.#leaving) {
        this.#parts.push(part);
        if (before <= MAX_SAID_BYTES && this.#buffered > MAX_SAID_BYTES) this.#letGo();
      }
      if (end < 0) return;
      from = end + 1;
      if (this.#leaving) {
        const { say } = this.#leaving;
        this.#leaving = null;
        this.#buffered = 0;
        if (say) for (const listener of this.#listeners) listener(say);
        continue;
      }
      const text = Buffer.concat(this.#parts).toString("utf8");
      this.#parts = [];
      this.#buffered = 0;
      this.#dispatch(text);
    }
  }

  /** Decides from its first bytes whether a message that has grown large is one to do without. */
  #letGo(): void {
    const head = Buffer.concat(this.#parts, Math.min(this.#buffered, 4096)).toString("utf8");
    const of = SAID.exec(head)?.[1];
    if (of === undefined && !UNREAD.test(head)) return;
    const type = of === "Runtime.exceptionThrown" ? "error" : /"(?:type|level)":"(\w+)"/.exec(head)?.[1];
    this.#leaving = { say: of === undefined ? null : { method: "Nexus.leftOut", params: { type } } };
    this.#parts = [];
  }

  #dispatch(text: string): void {
    let message: Incoming;
    try { message = JSON.parse(text) as Incoming; }
    catch { this.fail(new NexusError("BROWSER_FAILED", "the browser sent a message that is not JSON")); return; }
    if (typeof message.id === "number") {
      const w = this.#waiting.get(message.id);
      if (!w) return;
      this.#waiting.delete(message.id);
      clearTimeout(w.timer);
      if (message.error) w.reject(new NexusError("BROWSER_FAILED", `browser error: ${message.error.message}`, message.error));
      else w.resolve(message.result);
      return;
    }
    if (typeof message.method !== "string") return;
    const event: CdpEvent = { method: message.method, params: message.params ?? {}, sessionId: message.sessionId };
    for (const listener of this.#listeners) listener(event);
  }
}
