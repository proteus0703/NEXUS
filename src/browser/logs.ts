/** The console and network records of one browser session. Bounded: a noisy page cannot fill memory. */
import type { ConsoleCall, ExceptionThrown, LogEntryAdded } from "./protocol.ts";
import type { ConsoleEntry, NetworkEntry } from "../execution/types.ts";

const MAX_CONSOLE = 1000;
const MAX_NETWORK = 2000;
const MAX_TEXT = 2000;

/** A copy, not a slice: a slice keeps the whole text it was cut from. */
const start = (text: string): string => Buffer.from(text.slice(0, MAX_TEXT), "utf16le").toString("utf16le");
export const clip = (text: string): string => (text.length > MAX_TEXT ? `${start(text)} [cut]` : text);
/** The level of each kind of message a page can print. */
const LEVELS: Record<string, ConsoleEntry["level"]> = { log: "log", info: "info", warning: "warning", error: "error", debug: "debug", verbose: "debug", assert: "error" };

export class Logs {
  #console: ConsoleEntry[] = [];
  #network: NetworkEntry[] = [];
  /** All that was ever entered, whatever has been dropped since. */
  #said = 0;
  requests = 0;
  refused = 0;

  /** How many of the oldest entries have been dropped. */
  get dropped(): { console: number; network: number } {
    return { console: this.#said - this.#console.length, network: this.requests - this.#network.length };
  }

  say(level: ConsoleEntry["level"], text: string, from?: "nexus"): void {
    this.#console.push({ level, text: clip(text), at: new Date().toISOString(), ...(from ? { from } : {}) });
    this.#said++;
    if (this.#console.length > MAX_CONSOLE) this.#console.shift();
  }

  /** A line of NEXUS's own: what a page prints never carries the mark. */
  notice(level: ConsoleEntry["level"], text: string): void { this.say(level, text, "nexus"); }

  /** Returns the stored entry, which the caller completes when the response arrives. */
  request(method: string, url: string, blocked: boolean, failure?: string): NetworkEntry {
    const entry: NetworkEntry = { method, url: clip(url), status: null, blocked, ...(failure === undefined ? {} : { failure }), at: new Date().toISOString() };
    this.#network.push(entry);
    this.requests++;
    if (blocked) this.refused++;
    if (this.#network.length > MAX_NETWORK) this.#network.shift();
    return entry;
  }

  console(): ConsoleEntry[] { return this.#console.map((e) => ({ ...e })); }
  network(): NetworkEntry[] { return this.#network.map((e) => ({ ...e })); }

  /** Turns a Runtime or Log event into a console entry; other events are ignored. */
  event(method: string, params: Record<string, unknown>): void {
    if (method === "Runtime.consoleAPICalled") {
      const call = params as unknown as ConsoleCall;
      const text = call.args.map((a) => (typeof a.value === "string" ? a.value : a.value !== undefined ? JSON.stringify(a.value) : String(a.description ?? a.type))).join(" ");
      this.say(LEVELS[call.type] ?? "log", text);
    } else if (method === "Runtime.exceptionThrown") {
      const details = (params as unknown as ExceptionThrown).exceptionDetails;
      this.say("error", `${details.text} ${details.exception?.description ?? details.exception?.value ?? ""}`.trim());
    } else if (method === "Log.entryAdded" && (params as unknown as LogEntryAdded).entry.source !== "worker") { // a worker's console arrives from the worker
      const { level, text, url } = (params as unknown as LogEntryAdded).entry;
      this.say(level === "verbose" ? "debug" : level, url ? `${text} (${url})` : text);
    } else if (method === "Nexus.leftOut") { // from cdp.ts, in place of a message it would not hold
      this.notice(LEVELS[String(params.type)] ?? "log", "a console message of the page was too large to keep and was left out");
    }
  }
}
