/**
 * NEXUS's tool server for ONE provider run. It listens on 127.0.0.1 only and serves POST /mcp and nothing else. Every
 * request is checked for its Host, its Origin and the run's bearer token, and the token again before the answer leaves.
 * Size, rate, total and connections are bounded. Revoking the grant ends the server's usefulness at once, and the run's
 * abort signal revokes it.
 *
 * What this cannot do: another program of the same user can still connect to the port. It gets nowhere without the token,
 * but it can occupy connections. Keeping it from connecting at all would need the operating system.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ToolPort } from "../providers/types.ts";
import { RunGrant } from "./grant.ts";
import { answerMcp, refusal, type McpReply } from "./mcp.ts";

export interface ToolServerLimits { maxBodyBytes: number; maxRequestsPerMinute: number; maxRequests: number; maxConnections: number; headersMs: number }
/** A written file may be 4 MiB (ExecutionSession); a run may ask for 200 tools (ToolGateway). */
const LIMITS: ToolServerLimits = { maxBodyBytes: 5 * 1024 * 1024, maxRequestsPerMinute: 600, maxRequests: 2_000, maxConnections: 8, headersMs: 10_000 };
/** Past this many, refused requests are only counted: a flood of them is not to fill the records. */
const REPORTED_REFUSALS = 20;
/** For a whole request to arrive; a tool may then take as long as it takes. */
const REQUEST_MS = 30_000;

export interface ToolServerEvent { type: "issued" | "revoked" | "refused"; reason: string }
export interface ToolServerOptions {
  tools: ToolPort;
  /** The token is good for this long at most, whatever else happens. */
  lifetimeMs: number;
  /** Aborted when the run is over, halted or paused: the token is revoked before abort() returns. */
  signal?: AbortSignal;
  limits?: Partial<ToolServerLimits>;
  onEvent?(event: ToolServerEvent): void;
  now?: () => number;
}
export interface ToolServer {
  url: string;
  port: number;
  /** For the provider process of this run and nothing else. */
  token: string;
  revoke(reason: string): void;
  readonly revokedBecause: string | null;
  readonly refused: number;
  close(): Promise<void>;
}

export async function openToolServer(o: ToolServerOptions): Promise<ToolServer> {
  const limits = { ...LIMITS, ...o.limits };
  const now = o.now ?? Date.now;
  const grant = new RunGrant({ lifetimeMs: o.lifetimeMs, now });
  let refused = 0;
  let served = 0;
  let windowStart = now();
  let inWindow = 0;
  let port = 0;

  // Whoever listens cannot change what happens to a request: a failure to note something is not a reason to serve it.
  const report = (event: ToolServerEvent): void => {
    try { o.onEvent?.(event); }
    catch (e) { process.emitWarning(`a tool server event could not be recorded: ${(e as Error).message}`); }
  };
  const revoke = (reason: string): void => { if (grant.revoke(reason)) report({ type: "revoked", reason }); };

  const send = (res: ServerResponse, reply: McpReply, extra: Record<string, string> = {}): void => {
    const body = reply.body === undefined ? "" : JSON.stringify(reply.body);
    res.writeHead(reply.status, {
      ...(body === "" ? {} : { "content-type": "application/json" }), "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra,
    });
    res.end(body);
  };
  /** Refuses without reading what is being sent; the connection is not used again. */
  const turnAway = (req: IncomingMessage, res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}): void => {
    send(res, refusal(status, null, -32600, message), { connection: "close", ...extra });
    req.resume();
  };
  const deny = (req: IncomingMessage, res: ServerResponse, status: number, reason: string, extra: Record<string, string> = {}): void => {
    if (++refused <= REPORTED_REFUSALS) report({ type: "refused", reason });
    turnAway(req, res, status, reason, extra);
  };
  const unauthorised = (req: IncomingMessage, res: ServerResponse, why: string): void =>
    deny(req, res, 401, `token ${why}`, { "www-authenticate": "Bearer" });

  const read = (req: IncomingMessage): Promise<Buffer | null> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limits.maxBodyBytes) { chunks.length = 0; resolve(null); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("the request was cut off")));
  });

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers.host !== `127.0.0.1:${port}`) return deny(req, res, 403, "foreign host");
    if (req.headers.origin !== undefined && req.headers.origin !== `http://127.0.0.1:${port}`) return deny(req, res, 403, "foreign origin");
    if (req.url !== "/mcp") return turnAway(req, res, 404, "there is nothing here");
    if (req.method !== "POST") return turnAway(req, res, 405, "only POST is served", { allow: "POST" });
    const denial = grant.check(req.headers.authorization);
    if (denial) return unauthorised(req, res, denial);
    if (now() - windowStart >= 60_000) { windowStart = now(); inWindow = 0; }
    if (inWindow >= limits.maxRequestsPerMinute || served >= limits.maxRequests) return deny(req, res, 429, "too many requests");
    inWindow += 1;
    served += 1;
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return turnAway(req, res, 415, "application/json is expected");
    if (Number(req.headers["content-length"] ?? 0) > limits.maxBodyBytes) return turnAway(req, res, 413, "the request is too large");
    const body = await read(req);
    if (body === null) return turnAway(req, res, 413, "the request is too large");
    let message: unknown;
    try { message = JSON.parse(body.toString("utf8")); }
    catch { return send(res, refusal(400, null, -32700, "the body is not JSON")); }
    // It may have been revoked while the body was arriving, or while the tool was working.
    const before = grant.check(req.headers.authorization);
    if (before) return unauthorised(req, res, before);
    const reply = await answerMcp(message, req.headers, o.tools);
    const after = grant.check(req.headers.authorization);
    if (after) return unauthorised(req, res, after);
    send(res, reply);
  };

  // Node looks for late requests only every 30 seconds unless told otherwise.
  const server = createServer({ connectionsCheckingInterval: Math.min(1_000, limits.headersMs) }, (req, res) => {
    serve(req, res).catch(() => { res.destroy(); });
  });
  server.maxConnections = limits.maxConnections;
  server.maxHeadersCount = 50;
  server.headersTimeout = limits.headersMs;
  server.requestTimeout = Math.max(REQUEST_MS, limits.headersMs);
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  port = (server.address() as { port: number }).port;

  const token = grant.take();
  report({ type: "issued", reason: "" });
  const onAbort = (): void => { revoke(typeof o.signal?.reason === "string" ? o.signal.reason : "cancelled"); };
  if (o.signal?.aborted) onAbort();
  else o.signal?.addEventListener("abort", onAbort, { once: true });

  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}/mcp`, port, token, revoke,
    get revokedBecause() { return grant.revokedBecause; },
    get refused() { return refused; },
    close: () => (closing ??= new Promise<void>((resolve) => {
      revoke("closed");
      o.signal?.removeEventListener("abort", onAbort);
      server.close(() => resolve());
      server.closeAllConnections();
    })),
  };
}
