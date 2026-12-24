// NEXUS's tool server for one provider run: loopback only, one bearer token, nothing once it is revoked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { connect } from "node:net";
import { openToolServer, type ToolServer, type ToolServerEvent, type ToolServerOptions } from "../../src/toolserver/server.ts";
import { ToolGateway } from "../../src/providers/gateway.ts";
import type { ToolPort, ToolReply } from "../../src/providers/types.ts";
import { sink, workspace } from "./kit.ts";

const MODERN = "2026-07-28";

/** A tool port that only counts what reaches it. */
function port(reply: (tool: string, input: unknown) => Promise<ToolReply> = async () => ({ ok: true, content: "ok" })) {
  const calls: Array<[string, unknown]> = [];
  const tools: ToolPort = {
    definitions: () => [{ name: "read_file", description: "Read one file of the workspace.", inputSchema: { type: "object" } }],
    call: (tool, input) => { calls.push([tool, input]); return reply(tool, input); },
  };
  return { calls, tools };
}

async function serving(options: Partial<ToolServerOptions>, body: (s: ToolServer) => Promise<void>): Promise<void> {
  const server = await openToolServer({ tools: port().tools, lifetimeMs: 60_000, ...options });
  try { await body(server); } finally { await server.close(); }
}

interface Raw { status: number; headers: Record<string, unknown>; body: string }
/** An HTTP request with exactly these headers (fetch will not send a Host or Origin of one's choosing). */
const raw = (s: ToolServer, o: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<Raw> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: s.port, method: o.method ?? "POST", path: o.path ?? "/mcp", headers: o.headers ?? {}, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(o.body);
  });

const good = (s: ToolServer, patch: Record<string, string> = {}): Record<string, string> =>
  ({ host: `127.0.0.1:${s.port}`, authorization: `Bearer ${s.token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...patch });

let ids = 0;
/** A request of the 2026-07-28 revision, with the headers that revision requires. */
const modern = (s: ToolServer, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, version = MODERN) => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: ++ids, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } } });
  const name: Record<string, string> = typeof params.name === "string" ? { "mcp-name": params.name } : {};
  return raw(s, { headers: good(s, { "mcp-protocol-version": version, "mcp-method": method, ...name, ...headers }), body });
};
const legacy = (s: ToolServer, message: Record<string, unknown>, headers: Record<string, string> = {}) =>
  raw(s, { headers: good(s, headers), body: JSON.stringify({ jsonrpc: "2.0", ...message }) });
/** The fields of an answer these tests read; which of them are there depends on the method asked. */
interface Result {
  resultType: string; supportedVersions: string[]; capabilities: unknown; cacheScope: string; ttlMs: number; protocolVersion: string;
  serverInfo: { name: string }; tools: Array<{ name: string }>; isError: boolean; content: Array<{ type: string; text: string }>;
}
const parsed = (r: Raw) => JSON.parse(r.body) as { id?: unknown; result: Result; error?: { code: number; data: { requested?: string } } };

test("it listens on loopback and hands out a long random token that differs between runs", async () => {
  await serving({}, async (a) => {
    await serving({}, async (b) => {
      assert.equal(a.url, `http://127.0.0.1:${a.port}/mcp`);
      assert.ok(a.token.length >= 43, "256 bits, base64url");
      assert.notEqual(a.token, b.token);
      const other = await modern(a, "tools/list", {}, { authorization: `Bearer ${b.token}` });
      assert.equal(other.status, 401, "another run's token is not this run's token");
    });
  });
});

test("a request without this run's token is refused and reaches no tool", async () => {
  const p = port();
  const events: ToolServerEvent[] = [];
  await serving({ tools: p.tools, onEvent: (e) => events.push(e) }, async (s) => {
    const headers: Array<Record<string, string>> = [
      {}, { authorization: "" }, { authorization: "Bearer " }, { authorization: `Bearer ${s.token}x` }, { authorization: `Basic ${s.token}` }, { authorization: s.token },
    ];
    for (const h of headers) {
      const bare = good(s);
      delete bare.authorization;
      const r = await raw(s, { headers: { ...bare, ...h }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { path: "a" } } }) });
      assert.equal(r.status, 401, JSON.stringify(h));
      assert.equal(r.headers["www-authenticate"], "Bearer");
      assert.doesNotMatch(r.body, new RegExp(s.token.slice(0, 16)));
    }
    assert.equal(p.calls.length, 0);
    assert.equal(s.refused, headers.length);
    assert.equal(events.filter((e) => e.type === "refused").length, headers.length);
    assert.ok(events.every((e) => !JSON.stringify(e).includes(s.token)), "the token is never reported");
  });
});

test("a foreign Host or Origin is refused, whatever token it carries", async () => {
  const p = port();
  await serving({ tools: p.tools }, async (s) => {
    for (const host of [`localhost:${s.port}`, `example.test:${s.port}`, "127.0.0.1", `127.0.0.1:${s.port + 1}`, `[::1]:${s.port}`]) {
      assert.equal((await modern(s, "tools/list", {}, { host })).status, 403, host);
    }
    for (const origin of ["http://example.test", "null", `https://127.0.0.1:${s.port}`, `http://localhost:${s.port}`]) {
      assert.equal((await modern(s, "tools/list", {}, { origin })).status, 403, origin);
    }
    assert.equal((await modern(s, "tools/list", {}, { origin: `http://127.0.0.1:${s.port}` })).status, 200, "its own origin is not foreign");
    assert.equal(p.calls.length, 0);
  });
});

test("only POST to the one path is served", async () => {
  await serving({}, async (s) => {
    for (const method of ["GET", "DELETE", "PUT", "OPTIONS"]) {
      const r = await raw(s, { method, headers: good(s) });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.allow, "POST");
      assert.equal(r.headers["access-control-allow-origin"], undefined, "no browser is ever invited in");
    }
    for (const path of ["/", "/mcp/", "/mcp?token=1", "/other"]) assert.equal((await raw(s, { path, headers: good(s), body: "{}" })).status, 404, path);
  });
});

test("what is not one bounded JSON-RPC message is refused", async () => {
  const p = port();
  await serving({ tools: p.tools, limits: { maxBodyBytes: 1_000 } }, async (s) => {
    assert.equal((await raw(s, { headers: good(s, { "content-type": "text/plain" }), body: "{}" })).status, 415);
    assert.equal(parsed(await raw(s, { headers: good(s), body: "{not json" })).error?.code, -32700);
    for (const body of ["[]", `[{"jsonrpc":"2.0","id":1,"method":"ping"}]`, `"ping"`, "null", `{"jsonrpc":"1.0","id":1,"method":"ping"}`, `{"jsonrpc":"2.0","id":{},"method":"ping"}`]) {
      const r = await raw(s, { headers: good(s), body });
      assert.equal(r.status, 400, body);
      assert.equal(parsed(r).error?.code, -32600, body);
    }
    const long = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_file", arguments: { path: "x".repeat(2_000) } } });
    assert.equal((await raw(s, { headers: good(s), body: long })).status, 413);
    // The same without a declared length: it is counted as it arrives.
    assert.equal((await raw(s, { headers: good(s, { "transfer-encoding": "chunked" }), body: long })).status, 413);
    assert.equal(p.calls.length, 0);
  });
});

test("requests are limited per minute and per run", async () => {
  let now = 0;
  await serving({ limits: { maxRequestsPerMinute: 3, maxRequests: 5 }, now: () => now, lifetimeMs: 3_600_000 }, async (s) => {
    const ping = () => legacy(s, { id: 1, method: "ping" }).then((r) => r.status);
    assert.deepEqual([await ping(), await ping(), await ping(), await ping()], [200, 200, 200, 429]);
    now += 61_000;
    assert.deepEqual([await ping(), await ping()], [200, 200]);
    assert.equal(await ping(), 429, "five is all this run gets");
    now += 61_000;
    assert.equal(await ping(), 429);
  });
});

test("unauthenticated requests do not use up the run's allowance", async () => {
  await serving({ limits: { maxRequestsPerMinute: 2 } }, async (s) => {
    for (let i = 0; i < 10; i++) assert.equal((await raw(s, { headers: good(s, { authorization: "Bearer wrong" }), body: "{}" })).status, 401);
    assert.equal((await legacy(s, { id: 1, method: "ping" })).status, 200);
  });
});

test("a revoked token is refused at once, and the run's abort signal revokes it", async () => {
  const p = port();
  const events: ToolServerEvent[] = [];
  const run = new AbortController();
  await serving({ tools: p.tools, signal: run.signal, onEvent: (e) => events.push(e) }, async (s) => {
    assert.equal((await modern(s, "tools/list")).status, 200);
    run.abort("halted");
    assert.equal(s.revokedBecause, "halted", "revoked before abort() returned");
    assert.equal((await modern(s, "tools/call", { name: "read_file", arguments: { path: "a" } })).status, 401);
    s.revoke("something else");
    assert.equal(s.revokedBecause, "halted", "the first reason stays");
    assert.equal(p.calls.length, 0);
    assert.deepEqual(events.filter((e) => e.type !== "refused"), [{ type: "issued", reason: "" }, { type: "revoked", reason: "halted" }]);
  });
  const already = new AbortController();
  already.abort("paused");
  await serving({ signal: already.signal }, async (s) => assert.equal((await modern(s, "tools/list")).status, 401));
});

test("the token expires with the run", async () => {
  let now = 1_000;
  await serving({ lifetimeMs: 5_000, now: () => now }, async (s) => {
    assert.equal((await modern(s, "tools/list")).status, 200);
    now += 5_000;
    assert.equal((await modern(s, "tools/list")).status, 401);
  });
});

test("an answer is withheld when the run is revoked while the tool is working", async () => {
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const p = port(async () => { entered(); await gate; return { ok: true, content: "the file's secret" }; });
  await serving({ tools: p.tools }, async (s) => {
    const reply = modern(s, "tools/call", { name: "read_file", arguments: { path: "a" } });
    await inside;
    s.revoke("halted");
    release();
    const r = await reply;
    assert.equal(r.status, 401);
    assert.doesNotMatch(r.body, /secret/);
  });
});

test("the current protocol revision: discovery, the run's tools, and a call", async () => {
  const p = port(async (tool) => ({ ok: true, content: `did ${tool}` }));
  await serving({ tools: p.tools }, async (s) => {
    const found = parsed(await modern(s, "server/discover"));
    assert.equal(found.result.resultType, "complete");
    assert.ok(found.result.supportedVersions.includes(MODERN));
    assert.deepEqual(found.result.capabilities, { tools: {} });
    assert.equal(found.result.cacheScope, "private");
    assert.equal(found.result.ttlMs, 0);

    const listed = parsed(await modern(s, "tools/list")).result;
    assert.equal(listed.resultType, "complete");
    assert.deepEqual(listed.tools.map((t: { name: string }) => t.name), ["read_file"]);
    assert.equal(listed.cacheScope, "private");

    const call = parsed(await modern(s, "tools/call", { name: "read_file", arguments: { path: "src/a.ts" } })).result;
    assert.deepEqual([call.resultType, call.isError, call.content], ["complete", false, [{ type: "text", text: "did read_file" }]]);
    assert.deepEqual(p.calls, [["read_file", { path: "src/a.ts" }]]);

    const encoded = `=?base64?${Buffer.from("read_file").toString("base64")}?=`;
    assert.equal((await modern(s, "tools/call", { name: "read_file" }, { "mcp-name": encoded })).status, 200);
  });
});

test("the current protocol revision refuses what its headers and body do not agree on", async () => {
  const p = port();
  await serving({ tools: p.tools }, async (s) => {
    const mismatch = async (headers: Record<string, string>) => {
      const r = await modern(s, "tools/call", { name: "read_file", arguments: {} }, headers);
      assert.equal(r.status, 400, JSON.stringify(headers));
      assert.equal(parsed(r).error?.code, -32020, JSON.stringify(headers));
    };
    await mismatch({ "mcp-protocol-version": "2025-11-25" });
    await mismatch({ "mcp-method": "tools/list" });
    await mismatch({ "mcp-name": "write_file" });

    const old = await modern(s, "tools/list", {}, {}, "2099-01-01");
    assert.equal(old.status, 400);
    assert.equal(parsed(old).error?.code, -32022);
    assert.equal(parsed(old).error?.data.requested, "2099-01-01");

    const unknown = await modern(s, "resources/list");
    assert.equal(unknown.status, 404);
    assert.equal(parsed(unknown).error?.code, -32601);
    assert.equal(p.calls.length, 0);
  });
});

test("the earlier handshake revisions are served too", async () => {
  const p = port();
  await serving({ tools: p.tools }, async (s) => {
    const hello = parsed(await legacy(s, { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "synthetic", version: "0" } } }));
    assert.equal(hello.result.protocolVersion, "2025-06-18");
    assert.deepEqual(hello.result.capabilities, { tools: {} });
    assert.equal(hello.result.serverInfo.name, "nexus");
    const newer = parsed(await legacy(s, { id: 2, method: "initialize", params: { protocolVersion: "2099-01-01" } }));
    assert.equal(newer.result.protocolVersion, "2025-11-25", "what it does not know, it answers with its own latest");

    const note = await legacy(s, { method: "notifications/initialized" }, { "mcp-protocol-version": "2025-06-18" });
    assert.deepEqual([note.status, note.body], [202, ""]);
    const listed = parsed(await legacy(s, { id: 3, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" })).result;
    assert.deepEqual(listed.tools.map((t: { name: string }) => t.name), ["read_file"]);
    const call = parsed(await legacy(s, { id: 4, method: "tools/call", params: { name: "read_file", arguments: { path: "a" } } })).result;
    assert.equal(call.isError, false);
    assert.equal(p.calls.length, 1);
    assert.equal((await legacy(s, { id: 5, method: "tools/list" }, { "mcp-protocol-version": "1999-01-01" })).status, 400);
    assert.equal(parsed(await legacy(s, { id: 6, method: "sampling/createMessage" })).error?.code, -32601);
  });
});

test("behind it the run's gateway decides: a tool the role does not have is refused and recorded", async () => {
  const w = await workspace("reviewer");
  const log = sink();
  const gateway = new ToolGateway({ runId: "RUN-1", session: w.session, allow: ["list_files", "read_file", "write_file"], record: log.record });
  try {
    await serving({ tools: gateway }, async (s) => {
      const listed = parsed(await modern(s, "tools/list")).result;
      assert.deepEqual(listed.tools.map((t: { name: string }) => t.name), ["list_files", "read_file"], "a reviewer is not offered write_file");
      const read = parsed(await modern(s, "tools/call", { name: "read_file", arguments: { path: "src/a.ts" } })).result;
      assert.equal(read.isError, false);
      const write = parsed(await modern(s, "tools/call", { name: "write_file", arguments: { path: "src/a.ts", content: "changed" } })).result;
      assert.equal(write.isError, true);
      assert.match(write.content[0]!.text, /^TOOL_NOT_ALLOWED/);
      assert.equal(w.session.readFile("src/a.ts"), "export const a = 1;\n");
      assert.deepEqual(log.records.map((r) => `${r.tool} ${r.outcome}`), ["read_file requested", "read_file done", "write_file refused"]);
    });
  } finally { await w.cleanup(); }
});

test("once closed nothing answers on the port", async () => {
  const server = await openToolServer({ tools: port().tools, lifetimeMs: 60_000 });
  await server.close();
  await server.close();
  assert.equal(server.revokedBecause, "closed");
  await assert.rejects(modern(server, "tools/list"), /ECONNREFUSED|ECONNRESET/);
});

test("a connection that sends nothing, or too slowly, is not held open", async () => {
  await serving({ limits: { headersMs: 300 } }, async (s) => {
    for (const sent of ["", "POST /mcp HTTP/1.1\r\nhost: "]) {
      const socket = connect({ host: "127.0.0.1", port: s.port });
      const closed = new Promise<"closed">((resolve) => { socket.once("close", () => resolve("closed")); });
      socket.on("error", () => undefined);
      socket.resume();
      if (sent) socket.write(sent);
      let timer: NodeJS.Timeout | undefined;
      const still = new Promise<"still open">((resolve) => { timer = setTimeout(() => resolve("still open"), 4_000); });
      assert.equal(await Promise.race([closed, still]), "closed", JSON.stringify(sent));
      clearTimeout(timer);
      socket.destroy();
    }
  });
});

test("no more connections are accepted at once than the limit", async () => {
  await serving({ limits: { maxConnections: 2, headersMs: 30_000 } }, async (s) => {
    const open = [0, 1].map(() => connect({ host: "127.0.0.1", port: s.port }));
    for (const socket of open) { socket.on("error", () => undefined); await new Promise((done) => socket.once("connect", done)); }
    await assert.rejects(modern(s, "tools/list"), /ECONNRESET|socket hang up|EPIPE/);
    for (const socket of open) socket.destroy();
  });
});
