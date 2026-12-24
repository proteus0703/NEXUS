// HTTP-level defences of the operational UI server: loopback only, Host/Origin/token/content-type/size, static allow-list, headers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupScratch, demoEnv, raw, scratchDir, startHarness, type Harness } from "./harness.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { DEMO_MARKER_KEY } from "../../src/ui/demo-env.ts";
import { Engine } from "../../src/engine.ts";
import { openDb } from "../../src/db.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import type { AgentAdapter, AgentRequest, AgentResponse, Role } from "../../src/agents.ts";
import { hasCode } from "../../testkit/helpers.ts";
import { SYNTHETIC_OWNER, SyntheticAuthenticator } from "../../testkit/synthetic.ts";

let h: Harness;
before(async () => { h = await startHarness(); });
after(async () => { await h.close(); await cleanupScratch(); });

const stateOf = (hh: Harness, id = "A-3") => hh.env.engine.get("DEMO-1", id)!.state;
const body = { projectId: "DEMO-1", assignmentId: "A-3" };

test("the server listens on 127.0.0.1 only and refuses any other host argument", async () => {
  assert.equal(h.server.host, "127.0.0.1");
  assert.match(h.server.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const env = await demoEnv();
  for (const host of ["0.0.0.0", "::", "::1", "localhost", "192.168.1.10", "", "127.0.0.2", "127.0.0.1 "]) {
    await assert.rejects(createUiServer({ engine: env.engine, db: env.db, credential: env.credential, host, port: 0 }), hasCode("UI_HOST_REFUSED"), JSON.stringify(host));
  }
  env.close();
});

test("a non-loopback interface address does not accept connections", async () => {
  const external = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal);
  if (!external) return; // no external interface on this machine: nothing to probe
  const outcome = await new Promise<string>((resolve) => {
    const s = createConnection({ host: external.address, port: h.port, timeout: 1500 });
    s.on("connect", () => { s.destroy(); resolve("connected"); });
    s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
    s.on("timeout", () => { s.destroy(); resolve("timeout"); });
  });
  assert.notEqual(outcome, "connected");
});

test("requests whose Host header is not this server on loopback are refused (DNS rebinding)", async () => {
  for (const host of ["evil.example", `evil.example:${h.port}`, "127.0.0.1", "127.0.0.1:1", `localhost.evil.example:${h.port}`, `127.0.0.1:${h.port}.evil.example`, "", `0.0.0.0:${h.port}`]) {
    for (const path of ["/", "/api/overview", "/app.js"]) {
      const r = await raw(h.port, "GET", path, { headers: { host } });
      assert.equal(r.status, 403, `${JSON.stringify(host)} ${path}`);
      assert.doesNotMatch(r.text, /NEXUS-03B|nexus-ui-token/);
    }
  }
  for (const host of [`127.0.0.1:${h.port}`, `localhost:${h.port}`, `LOCALHOST:${h.port}`]) {
    assert.equal((await raw(h.port, "GET", "/api/overview", { headers: { host } })).status, 200, host);
  }
  const post = await h.post("/api/pause", body, { host: "evil.example" });
  assert.equal(post.status, 403);
  assert.equal(stateOf(h), "ASSIGNED");
});

test("every response carries the security headers; JSON responses are never cached; no CORS headers are ever sent", async () => {
  const replies = [
    await h.get("/"), await h.get("/api/overview"), await h.get("/app.js"), await h.get("/nope"),
    await h.post("/api/pause", body, { "x-nexus-ui-token": null }), await raw(h.port, "OPTIONS", "/api/overview", { headers: { origin: "http://evil.example", "access-control-request-method": "POST" } }),
  ];
  for (const r of replies) {
    assert.equal(r.headers["content-security-policy"], "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.headers["x-frame-options"], "DENY");
    assert.equal(r.headers["cache-control"], "no-store");
    for (const k of Object.keys(r.headers)) assert.doesNotMatch(k, /^access-control-/, `unexpected CORS header ${k}`);
  }
  for (const r of [replies[1]!, replies[3]!, replies[4]!, replies[5]!]) assert.match(String(r.headers["content-type"]), /^application\/json/);
});

test("the page carries the per-process token; the token never appears in any JSON response", async () => {
  const page = await h.get("/");
  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-type"]), /^text\/html/);
  const m = /<meta name="nexus-ui-token" content="([^"]+)">/.exec(page.text);
  assert.ok(m, "token meta tag present");
  assert.equal(m[1], h.token);
  assert.ok(h.token.length >= 32);
  for (const p of ["/api/overview", "/api/assignment?project=DEMO-1&id=A-2", "/api/assignment?project=DEMO-1&id=NOPE", "/nope"]) {
    const r = await h.get(p);
    assert.ok(!r.text.includes(h.token), `${p} must not echo the token`);
    assert.ok(!r.text.includes(h.env.credential), `${p} must not contain the credential`);
  }
  const other = await startHarness();
  assert.notEqual(other.token, h.token, "the token is random per process");
  await other.close();
});

test("static files come from an explicit allow-list; traversal and listings are refused", async () => {
  const served: Array<[string, RegExp]> = [["/", /^text\/html/], ["/index.html", /^text\/html/], ["/app.js", /^text\/javascript/], ["/view.js", /^text\/javascript/], ["/conversation.js", /^text\/javascript/], ["/dom.js", /^text\/javascript/], ["/expert.js", /^text\/javascript/], ["/layout.js", /^text\/javascript/], ["/markdown.js", /^text\/javascript/], ["/normal.js", /^text\/javascript/], ["/style.css", /^text\/css/]];
  for (const [p, type] of served) {
    const r = await h.get(p);
    assert.equal(r.status, 200, p);
    assert.match(String(r.headers["content-type"]), type, p);
  }
  assert.equal((await h.get("/app.js?x=1")).status, 200, "a query string does not change which file is served");
  const refused = ["/package.json", "/../package.json", "/%2e%2e/package.json", "/%2e%2e%2fpackage.json", "/..%5cpackage.json", "/ui/public/app.js", "/ui/", "/ui/public/", "/app.js/", "/App.js", "/src/engine.ts",
    "//etc/passwd", "/.git/config", "/%00", "/app.js%00.png", "/var/ui-demo/nexus-ui-demo.db", "/favicon.ico", "/index.html/..", "/public/../package.json", "\\package.json"];
  for (const p of refused) {
    const r = await h.get(p);
    assert.ok([400, 404].includes(r.status), `${JSON.stringify(p)} -> ${r.status}`);
    assert.doesNotMatch(r.text, /"name":\s*"nexus"|import \{/);
  }
  const absolute = await raw(h.port, "GET", "http://evil.example/app.js", { headers: { host: `127.0.0.1:${h.port}` } });
  assert.equal(absolute.status, 400, "absolute-form request targets are refused");
  assert.equal(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8").includes('"nexus"'), true);
});

test("mutating requests need the token, compared exactly", async () => {
  for (const t of [null, "", "x", h.token.slice(0, -1), `${h.token}x`, h.token.toUpperCase()]) {
    const r = await h.post("/api/pause", body, { "x-nexus-ui-token": t });
    assert.equal(r.status, 403, JSON.stringify(t));
    assert.equal((r.json as { error: { code: string } }).error.code, t === null || t === "" ? "TOKEN_REQUIRED" : "TOKEN_INVALID");
  }
  assert.equal(stateOf(h), "ASSIGNED", "nothing changed");
  const viaOtherHeader = await raw(h.port, "POST", "/api/pause", { headers: { "content-type": "application/json", authorization: h.token, cookie: `x-nexus-ui-token=${h.token}` }, body: JSON.stringify(body) });
  assert.equal(viaOtherHeader.status, 403);
  assert.equal(stateOf(h), "ASSIGNED");
});

test("cross-origin requests are refused even with a valid token", async () => {
  for (const origin of ["http://evil.example", "null", "https://127.0.0.1:" + h.port, `http://127.0.0.1:${h.port + 1}`, "http://localhost.evil.example", `http://evil.example:${h.port}`]) {
    const r = await h.post("/api/pause", body, { origin });
    assert.equal(r.status, 403, origin);
    assert.equal((r.json as { error: { code: string } }).error.code, "ORIGIN_REFUSED");
  }
  const crossSite = await h.post("/api/pause", body, { "sec-fetch-site": "cross-site" });
  assert.equal(crossSite.status, 403);
  assert.equal(stateOf(h), "ASSIGNED");
  const noOrigin = await h.post("/api/pause", body, { origin: null });
  assert.equal(noOrigin.status, 200, "a same-process client without an Origin header is allowed when the token is valid");
  await h.post("/api/resume", body, { origin: `http://localhost:${h.port}`, "sec-fetch-site": "same-origin" });
  assert.equal(stateOf(h), "ASSIGNED");
});

test("only application/json bodies of at most 64 KiB, and only JSON objects, are accepted", async () => {
  for (const ct of [null, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonx", "text/json"]) {
    const r = await h.post("/api/pause", body, { "content-type": ct });
    assert.equal(r.status, 415, String(ct));
  }
  assert.notEqual((await h.post("/api/pause", body, { "content-type": "application/json; charset=utf-8" })).status, 415);
  await h.post("/api/resume", body);
  const big = await h.post("/api/pause", JSON.stringify({ ...body, pad: "x".repeat(70 * 1024) }));
  assert.equal(big.status, 413);
  const chunked = await raw(h.port, "POST", "/api/pause", { headers: { "content-type": "application/json", "x-nexus-ui-token": h.token, "transfer-encoding": "chunked" }, body: JSON.stringify({ ...body, pad: "x".repeat(70 * 1024) }) });
  assert.equal(chunked.status, 413);
  for (const bad of ["{", "", "null", "[]", "\"x\"", "42", "{\"a\":"]) {
    const r = await h.post("/api/pause", bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal((r.json as { ok: boolean }).ok, false);
  }
  assert.equal(stateOf(h), "ASSIGNED");
});

test("unknown routes are 404, wrong methods are 405, and no method but GET and POST is served", async () => {
  assert.equal((await h.post("/api/nope", {})).status, 404);
  assert.equal((await h.get("/api/pause")).status, 405);
  assert.equal((await h.post("/api/overview", {})).status, 405);
  assert.equal((await h.post("/app.js", {})).status, 405);
  for (const m of ["PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "TRACE"]) {
    const r = await raw(h.port, m, "/api/overview", { headers: { "x-nexus-ui-token": h.token } });
    assert.equal(r.status, 405, m);
    assert.match(String(r.headers.allow ?? ""), /GET/);
  }
});

test("errors are structured JSON and never leak internals", async () => {
  const r = await h.post("/api/pause", { projectId: "NOPE", assignmentId: "A-1" });
  assert.equal(r.status, 404);
  const j = r.json as { ok: boolean; error: { code: string; message: string } };
  assert.equal(j.ok, false);
  assert.equal(j.error.code, "ASSIGNMENT_NOT_FOUND");
  assert.doesNotMatch(r.text, /node_modules|\.ts:|at \w+ \(/);
  const malformed = await h.post("/api/pause", { projectId: 5, assignmentId: ["x"] });
  assert.equal(malformed.status, 400);
  assert.equal((malformed.json as { error: { code: string } }).error.code, "INVALID_INPUT");
});

// ---- start-up refusal and request-time fail-closed ----------------------------------------------------------------------------

class StubAdapter implements AgentAdapter {
  agentId: string; role: Role; kind: string;
  constructor(agentId: string, role: Role, kind: string) { this.agentId = agentId; this.role = role; this.kind = kind; }
  async run(_req: AgentRequest): Promise<AgentResponse> { return { status: "failed", turns: 1, reason: "stub" }; }
}

test("the server refuses to start on a database without the disposable marker", async () => {
  const env = await demoEnv();
  env.db.prepare("DELETE FROM meta WHERE key=?").run(DEMO_MARKER_KEY);
  await assert.rejects(createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0 }), hasCode("GATE_CLOSED"));
  env.close();
});

test("the server refuses to start when a database lies outside var/ui-demo, even with marker and simulated adapters", async () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(DEMO_MARKER_KEY, "{}");
  const engine = new Engine({ db, authenticator: new SyntheticAuthenticator(), agents: [new SimulatedArchitect("a"), new SimulatedImplementer("i"), new SimulatedReviewer("r")] });
  await assert.rejects(createUiServer({ engine, db, credential: SYNTHETIC_OWNER, port: 0 }), hasCode("GATE_CLOSED"));
  db.close();
});

test("the server refuses to start when any registered adapter is not simulated", async () => {
  const env = await demoEnv();
  const engine = new Engine({ db: env.db, authenticator: new SyntheticAuthenticator(), agents: [new SimulatedArchitect("a"), new SimulatedImplementer("i"), new StubAdapter("claude-code", "reviewer", "claude-code")] });
  await assert.rejects(createUiServer({ engine, db: env.db, credential: SYNTHETIC_OWNER, port: 0 }), hasCode("GATE_CLOSED"));
  env.close();
});

test("approval and every control refuse at request time when an adapter stops being simulated", async () => {
  const dir = scratchDir();
  const env = await demoEnv({ dir });
  const flip = new StubAdapter("claude-code", "reviewer", "simulated");
  // A second engine on the same database that also knows a stub adapter; the stub reports "simulated" at first.
  const engine = new Engine({ db: env.db, authenticator: { authenticate: (c) => (c === env.credential ? { kind: "owner", id: "ui-synthetic-owner", assurance: "synthetic" } : null) },
    agents: [new SimulatedArchitect("arch-sim"), new SimulatedImplementer("impl-sim"), flip] });
  const hh = await startHarness({ dir, env: { ...env, engine } });
  const req = engine.approvals.openRequest("DEMO-1", "A-1")!;
  const decision = { requestId: req.id, projectId: "DEMO-1", assignmentId: "A-1", requirementsDigest: req.requirementsSnapshotDigest, candidateId: null, requestedDecision: req.requestedDecision, verdict: "approve" };
  flip.kind = "claude-code";
  const before = engine.get("DEMO-1", "A-1")!.state;
  for (const [path, payload] of [["/api/decision", decision], ["/api/confirm", decision], ["/api/pause", { projectId: "DEMO-1", assignmentId: "A-1" }], ["/api/start", { projectId: "DEMO-1", assignmentId: "A-3" }],
    ["/api/step", { projectId: "DEMO-1", assignmentId: "A-1" }], ["/api/halt", { reason: "x" }], ["/api/clear-halt", {}], ["/api/recover", {}], ["/api/assignments", { projectId: "DEMO-1", title: "t" }]] as const) {
    const r = await hh.post(path, payload);
    assert.equal(r.status, 403, path);
    assert.equal((r.json as { error: { code: string } }).error.code, "GATE_CLOSED", path);
  }
  assert.equal(engine.get("DEMO-1", "A-1")!.state, before, "nothing changed");
  assert.equal(engine.approvals.openRequest("DEMO-1", "A-1")?.status, "pending");
  assert.equal(engine.approvals.decisionLog("DEMO-1", "A-1").length, 0, "the broker was never reached");
  const overview = ((await hh.get("/api/overview")).json as { result: { gate: { ok: boolean; reasons: string[] } } }).result;
  assert.equal(overview.gate.ok, false);
  assert.ok(overview.gate.reasons.some((r) => r.includes("claude-code")));
  flip.kind = "simulated";
  assert.equal((await hh.post("/api/pause", { projectId: "DEMO-1", assignmentId: "A-3" })).status, 200, "the gate reopens when the condition clears");
  await hh.close();
});

test("removing the marker, or recording a non-simulated session, closes the gate at request time", async () => {
  const hh = await startHarness();
  // a session that did not use a simulated adapter, recorded against A-3 only
  hh.env.db.prepare("INSERT INTO agent_sessions(id,project_id,assignment_id,role,agent_id,adapter,status,created_at) VALUES('SESS-real','DEMO-1','A-3','implementer','impl-sim','claude-code','completed',?)").run(new Date().toISOString());
  const refused = await hh.post("/api/pause", { projectId: "DEMO-1", assignmentId: "A-3" });
  assert.equal(refused.status, 403);
  assert.equal(hh.env.engine.get("DEMO-1", "A-3")!.state, "ASSIGNED");
  assert.equal((await hh.post("/api/pause", { projectId: "DEMO-1", assignmentId: "A-1" })).status, 200, "other assignments are unaffected");
  hh.env.db.prepare("DELETE FROM meta WHERE key=?").run(DEMO_MARKER_KEY);
  const second = await hh.post("/api/resume", { projectId: "DEMO-1", assignmentId: "A-1" });
  assert.equal(second.status, 403);
  assert.equal(hh.env.engine.get("DEMO-1", "A-1")!.state, "PAUSED");
  await hh.close();
});

// NEXUS-07: the page asks every server whether it has owner accounts. The demonstration used to answer "not found",
// which the browser logged as an error on every load.
test("the demonstration says it has no owner accounts, and offers none of what goes with them", async () => {
  const r = await raw(h.port, "GET", "/api/auth/status");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, result: { accounts: false } });
  for (const [method, path] of [["GET", "/api/auth/security"], ["POST", "/api/auth/login"], ["POST", "/api/auth/status"], ["POST", "/api/emergency-halt"]] as const) {
    assert.ok((await raw(h.port, method, path, { headers: { "content-type": "application/json", "x-nexus-ui-token": h.server.token }, body: method === "POST" ? "{}" : undefined })).status >= 400, `${method} ${path}`);
  }
  assert.equal(stateOf(h), "ASSIGNED");
});
