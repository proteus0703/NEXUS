/**
 * Every http(s) request of every target passes through here (CDP Fetch domain): refused unless its origin is allowed at
 * that moment, recorded either way, and documents and worker scripts get the content policy added on the way back.
 */
import type { PausedRequest, ReadResult, StreamResult } from "./protocol.ts";
import type { NetworkEntry } from "../execution/types.ts";
import type { CdpConnection, CdpEvent } from "./cdp.ts";
import type { Logs } from "./logs.ts";
import { contentPolicy, originAllowed } from "./policy.ts";

export const FETCH_PATTERNS = [{ urlPattern: "*", requestStage: "Request" }, { urlPattern: "*", requestStage: "Response" }];

/** The resource types a content policy can arrive with. Streams (XHR, fetch, events, media) are never buffered. */
const CARRIES_POLICY = new Set(["Document", "Script", "Other"]);
/** The statuses the browser follows when they come with a Location. */
const FOLLOWED = new Set([301, 302, 303, 307, 308]);
/** A response larger than this cannot be given the policy, and so is not delivered. */
const MAX_BODY = 32 * 1024 * 1024;
/** The body is re-served decoded; the last three would report to addresses outside interception. */
const DROPPED_HEADERS = /^(content-encoding|content-length|transfer-encoding|reporting-endpoints|report-to|nel)$/i;

export class Interceptor {
  #cdp: CdpConnection;
  #logs: Logs;
  #allowed: () => readonly string[];
  #open = new Map<string, NetworkEntry>();

  constructor(cdp: CdpConnection, logs: Logs, allowedOrigins: () => readonly string[]) {
    this.#cdp = cdp;
    this.#logs = logs;
    this.#allowed = allowedOrigins;
  }

  async paused({ params, sessionId }: CdpEvent): Promise<void> {
    const paused = params as unknown as PausedRequest;
    const { requestId, request, networkId, resourceType, responseStatusCode, responseErrorReason } = paused;
    const key = `${sessionId}:${networkId ?? requestId}`;
    const send = (method: string, more: Record<string, unknown> = {}) => this.#cdp.send(method, { requestId, ...more }, sessionId);

    if (responseStatusCode === undefined && responseErrorReason === undefined) {
      // data: and blob: carry their content with them; nothing is sent anywhere.
      const allowed = /^(data|blob):/i.test(request.url) || originAllowed(request.url, this.#allowed());
      this.#open.set(key, this.#logs.request(request.method, request.url, !allowed, allowed ? undefined : "origin not allowed"));
      if (this.#open.size > 500) this.#open.delete(this.#open.keys().next().value!);
      await (allowed ? send("Fetch.continueRequest") : send("Fetch.failRequest", { errorReason: "BlockedByClient" }));
      return;
    }

    const entry = this.#open.get(key);
    if (entry) {
      entry.status = responseStatusCode ?? null;
      if (responseErrorReason !== undefined) entry.failure ??= responseErrorReason;
    }
    // Only a redirect the browser will follow has no page to protect. Any other 3xx answer is shown like a 200.
    const redirect = responseStatusCode !== undefined && FOLLOWED.has(responseStatusCode)
      && (paused.responseHeaders ?? []).some((h) => h.name.toLowerCase() === "location" && h.value.trim() !== "");
    const bodiless = request.method === "HEAD" || responseStatusCode === 204 || responseStatusCode === 304;
    if (responseStatusCode === undefined || responseErrorReason !== undefined || redirect || bodiless || !CARRIES_POLICY.has(resourceType)) {
      await send("Fetch.continueRequest");
      return;
    }
    try {
      const body = await this.#body(requestId, sessionId);
      const headers = (paused.responseHeaders ?? []).filter((h) => !DROPPED_HEADERS.test(h.name));
      // Only a replaced response gets the added header parsed; continueResponse would ignore it.
      await send("Fetch.fulfillRequest", {
        responseCode: responseStatusCode, responsePhrase: paused.responseStatusText || undefined,
        responseHeaders: [...headers, { name: "Content-Security-Policy", value: contentPolicy(this.#allowed()) }],
        body: body.toString("base64"),
      });
    } catch (e) {
      // What cannot be given the policy is not delivered.
      if (entry) entry.failure = `withheld: ${(e as Error).message}`;
      await send("Fetch.failRequest", { errorReason: "Failed" });
    }
  }

  /** The whole (decoded) response body, read in pieces so that no size the server chooses can flood the pipe. */
  async #body(requestId: string, sessionId: string | undefined): Promise<Buffer> {
    const { stream } = await this.#cdp.send<StreamResult>("Fetch.takeResponseBodyAsStream", { requestId }, sessionId);
    const pieces: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const { data, base64Encoded, eof } = await this.#cdp.send<ReadResult>("IO.read", { handle: stream, size: 1024 * 1024 }, sessionId);
        const piece = Buffer.from(data, base64Encoded ? "base64" : "utf8");
        size += piece.length;
        if (size > MAX_BODY) throw new Error(`the response is too large (over ${MAX_BODY / 1024 / 1024} MiB)`);
        pieces.push(piece);
        if (eof) return Buffer.concat(pieces);
      }
    } finally {
      await this.#cdp.send("IO.close", { handle: stream }, sessionId).catch(() => undefined);
    }
  }
}
