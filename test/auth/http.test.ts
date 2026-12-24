// The authentication endpoints and request guards on a real node:http server on loopback, wired the way the UI server is
// expected to wire them, in front of a real engine. Every password here is synthetic.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { tempDir } from "../../testkit/tmp.ts";
import { hasCode } from "../../testkit/helpers.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { AGENTS, REQS } from "../../testkit/world.ts";
import { openOwnerAuth, type OwnerAuth } from "../../src/auth/service.ts";
import { createAuthHttp, type AuthHttp } from "../../src/auth/http.ts";
import { stepUpFor } from "../../src/auth/step-up.ts";
import { ROUTES } from "../../src/ui/actions.ts";

const KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };
const PASSWORD = "synthetic-owner-passphrase-1";
const OTHER = "synthetic-owner-passphrase-2";
const KEY = "ab".repeat(32);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

/** What these tests read from an answer, whichever route gave it. */
interface Answer {
  ok: boolean;
  result: { token: string; signedIn: boolean; stepUp: string; registered: boolean; lockedForMs: number; principal: { method: string; assurance: string } };
  error: { code: string; action?: string; target?: string | null; retryAfterMs?: number };
}
interface Reply { status: number; headers: Record<string, string | string[] | undefined>; json: Answer; text: string }

async function world() {
  const t = tempDir("auth-http-");
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const auth: OwnerAuth = openOwnerAuth({ dir: t.dir, kdf: KDF, now: () => clock.now, confirmEvery: true });
  const http: AuthHttp = createAuthHttp(auth, { launchKey: KEY });
  const db = openDb(":memory:");
  const engine = new Engine({ db, authenticator: auth.authenticator, agents: [new SimulatedArchitect(AGENTS.architect, {}), new SimulatedImplementer(AGENTS.implementer, {}), new SimulatedReviewer(AGENTS.reviewer, {})] });
  const server: Server = createServer((req, res) => {
    (async () => {
      if (await http.handle(req, res, req.url ?? "")) return;
      const done = (value: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true, result: value })); };
      if (req.url === "/api/work") { const s = http.requireSession(req); done({ id: s.id, principal: auth.authenticator.authenticate(s.credential), expiresAt: s.expiresAt }); return; }
      if (req.url === "/api/halt") { engine.halt(http.requireSession(req).credential, "test"); done({}); return; }
      if (req.url === "/api/clear-halt") { engine.clearHalt(http.requireStepUp(req, "halt.clear", null).credential); done({}); return; }
      res.writeHead(404); res.end();
    })().catch((e: unknown) => { if (!http.sendError(res, e)) { res.writeHead(500); res.end(String(e)); } });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(async () => {
    await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
    auth.close(); db.close(); t.cleanup();
  });

  const send = (method: string, path: string, opts: { headers?: Record<string, string | null>; body?: unknown } = {}): Promise<Reply> => new Promise((resolve, reject) => {
    const merged: Record<string, string | null> = {
      connection: "close", "x-nexus-ui-token": KEY,
      ...(method === "POST" ? { "content-type": "application/json", origin: `http://127.0.0.1:${port}` } : {}),
      ...opts.headers,
    };
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(merged)) if (v !== null) headers[k] = v;
    const req = request({ host: "127.0.0.1", port, method, path, headers, setHost: !("host" in headers) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = {} as Answer;
        try { json = JSON.parse(text) as Answer; } catch { /* not JSON: the fields stay absent */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
      });
    });
    req.on("error", reject);
    if (opts.body !== undefined) req.write(typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body));
    req.end();
  });
  const register = async (): Promise<string> => (await send("POST", "/api/auth/register", { body: { password: PASSWORD } })).json.result.token as string;
  return { auth, http, engine, db, port, clock, send, register };
}

const as = (token: string, extra: Record<string, string> = {}) => ({ "x-nexus-session": token, ...extra });

test("status says whether an owner exists and whether this request is signed in", async () => {
  const w = await world();
  const before = await w.send("GET", "/api/auth/status");
  assert.equal(before.status, 200);
  assert.deepEqual(before.json.result, { registered: false, signedIn: false, lockedForMs: 0, passwordMin: 12, idleDays: 30, expiresAt: null, remote: false, paired: false, remoteAddress: null });
  const token = await w.register();
  const after = await w.send("GET", "/api/auth/status", { headers: as(token) });
  assert.equal(after.json.result.registered, true);
  assert.equal(after.json.result.signedIn, true);
  assert.equal(after.headers["cache-control"], "no-store");
  assert.equal(after.headers["x-content-type-options"], "nosniff");
  assert.equal(after.headers["set-cookie"], undefined);
});

test("without the launcher's key nobody can register, so no other program can claim ownership first", async () => {
  const w = await world();
  for (const key of [null, "", "cd".repeat(32), KEY.slice(1), `${KEY}0`]) {
    const r = await w.send("POST", "/api/auth/register", { body: { password: OTHER }, headers: { "x-nexus-ui-token": key } });
    assert.equal(r.status, 403, String(key));
    assert.equal(r.json.error.code, "ACCESS_KEY_REQUIRED");
  }
  assert.equal(w.auth.registered(), false);
  assert.ok(await w.register());
  const second = await w.send("POST", "/api/auth/register", { body: { password: OTHER } });
  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, "ALREADY_REGISTERED");
});

test("without the key nobody can try passwords either, so another program cannot lock the owner out", async () => {
  const w = await world();
  await w.register();
  for (let i = 0; i < 12; i++) assert.equal((await w.send("POST", "/api/auth/login", { body: { password: "synthetic-wrong-passphrase" }, headers: { "x-nexus-ui-token": null } })).status, 403);
  assert.equal(w.auth.lockedForMs(), 0);
});

test("a protected request needs a session token in the header; a cookie or a query string is not one", async () => {
  const w = await world();
  const token = await w.register();
  for (const [headers, path] of [[{}, "/api/work"], [{ cookie: `session=${token}; x-nexus-session=${token}` }, "/api/work"], [{ authorization: `Bearer ${token}` }, "/api/work"]] as const) {
    const r = await w.send("GET", path, { headers });
    assert.equal(r.status, 401);
    assert.equal(r.json.error.code, "SIGN_IN_REQUIRED");
  }
  assert.equal((await w.send("GET", `/api/work?session=${token}`)).status, 404);
  const ok = await w.send("GET", "/api/work", { headers: as(token) });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.result.principal.assurance, "authenticated");
  assert.equal(ok.json.result.principal.method, "local-password");
});

test("cross-origin, cross-site, wrong-host and non-JSON requests are refused before anything happens", async () => {
  const w = await world();
  const token = await w.register();
  const body = { password: PASSWORD };
  const cases: Array<[Record<string, string | null>, number, string]> = [
    [{ origin: "http://127.0.0.1:1" }, 403, "ORIGIN_REFUSED"],
    [{ origin: "http://evil.example" }, 403, "ORIGIN_REFUSED"],
    [{ origin: "null" }, 403, "ORIGIN_REFUSED"],
    [{ "sec-fetch-site": "same-site" }, 403, "ORIGIN_REFUSED"],
    [{ "sec-fetch-site": "cross-site" }, 403, "ORIGIN_REFUSED"],
    [{ host: "evil.example", origin: null }, 403, "HOST_REFUSED"],
    [{ host: `evil.example:${w.port}`, origin: `http://evil.example:${w.port}` }, 403, "HOST_REFUSED"],
    [{ host: "127.0.0.1:1", origin: null }, 403, "HOST_REFUSED"],
    [{ "content-type": "text/plain" }, 415, "UNSUPPORTED_MEDIA_TYPE"],
  ];
  for (const [headers, status, code] of cases) {
    const r = await w.send("POST", "/api/auth/login", { body, headers });
    assert.deepEqual([r.status, r.json.error.code], [status, code], JSON.stringify(headers));
  }
  const cross = await w.send("POST", "/api/halt", { headers: as(token, { origin: "http://127.0.0.1:1" }), body: {} });
  assert.equal(cross.status, 403);
  assert.equal(w.engine.isHalted(), false);
  assert.equal((await w.send("POST", "/api/auth/login", { body, headers: { host: `localhost:${w.port}`, origin: `http://localhost:${w.port}` } })).status, 200);
});

test("malformed and oversized bodies and unknown auth paths are refused", async () => {
  const w = await world();
  for (const body of ["{", "[]", "1", "null"]) assert.equal((await w.send("POST", "/api/auth/login", { body })).json.error.code, "INVALID_JSON", body);
  const big = await w.send("POST", "/api/auth/register", { body: { password: "x".repeat(20_000) } });
  assert.equal(big.status, 413);
  assert.equal((await w.send("GET", "/api/auth/nope")).status, 404);
  assert.equal((await w.send("GET", "/api/auth/login")).status, 405);
  assert.equal((await w.send("POST", "/api/auth/status", { body: {} })).status, 405);
  assert.equal(await w.http.handle({ headers: {}, method: "GET" } as never, {} as never, "/api/overview"), false, "other paths are left to the server");
});

test("lockout answers 429 with Retry-After, and no reply ever repeats a password", async () => {
  const w = await world();
  await w.register();
  const wrong = "synthetic-wrong-passphrase";
  for (let i = 0; i < 5; i++) {
    const r = await w.send("POST", "/api/auth/login", { body: { password: wrong } });
    assert.deepEqual([r.status, r.json.error.code], [401, "LOGIN_FAILED"]);
    assert.equal(r.text.includes(wrong), false);
  }
  const locked = await w.send("POST", "/api/auth/login", { body: { password: PASSWORD } });
  assert.deepEqual([locked.status, locked.json.error.code, locked.json.error.retryAfterMs, locked.headers["retry-after"]], [429, "LOCKED_OUT", 30_000, "30"]);
  assert.equal((await w.send("GET", "/api/auth/status")).json.result.lockedForMs, 30_000);
});

test("reading does not keep a session alive; doing something, or reporting activity, does", async () => {
  const w = await world();
  const token = await w.register();
  const days = (n: number) => { w.clock.now += n * 86_400_000; };
  days(20);
  assert.equal((await w.send("GET", "/api/work", { headers: as(token) })).status, 200);
  days(11);
  const expired = await w.send("GET", "/api/work", { headers: as(token) });
  assert.deepEqual([expired.status, expired.json.error.code], [401, "SESSION_EXPIRED"]);
  assert.equal((await w.send("GET", "/api/auth/status", { headers: as(token) })).json.result.signedIn, false);

  const next = (await w.send("POST", "/api/auth/login", { body: { password: PASSWORD } })).json.result.token as string;
  days(20);
  assert.equal((await w.send("POST", "/api/auth/activity", { headers: as(next), body: {} })).status, 200);
  days(20);
  assert.equal((await w.send("GET", "/api/work", { headers: as(next) })).status, 200);
});

test("sign-out, sign-out everywhere and a password change end sessions", async () => {
  const w = await world();
  const a = await w.register();
  const login = async (password = PASSWORD) => (await w.send("POST", "/api/auth/login", { body: { password } })).json.result?.token as string;
  const alive = async (t: string) => (await w.send("GET", "/api/work", { headers: as(t) })).status === 200;
  const b = await login();
  assert.equal((await w.send("POST", "/api/auth/logout", { headers: as(a), body: {} })).status, 200);
  assert.deepEqual([await alive(a), await alive(b)], [false, true]);
  const c = await login();
  assert.equal((await w.send("POST", "/api/auth/revoke-all", { headers: as(b), body: {} })).status, 200);
  assert.deepEqual([await alive(b), await alive(c)], [false, false]);
  const d = await login();
  const e = await login();
  const changed = await w.send("POST", "/api/auth/password", { headers: as(d), body: { current: PASSWORD, next: OTHER } });
  assert.equal(changed.status, 200);
  assert.deepEqual([await alive(d), await alive(e), await alive(changed.json.result.token)], [false, false, true]);
  assert.equal(await login(), undefined);
  assert.ok(await login(OTHER));
  for (const path of ["/api/auth/logout", "/api/auth/revoke-all", "/api/auth/password", "/api/auth/step-up", "/api/auth/activity"]) {
    assert.equal((await w.send("POST", path, { body: {} })).status, 401, path);
  }
});

test("a high-impact operation needs a fresh, single-use confirmation; stopping work never does", async () => {
  const w = await world();
  const token = await w.register();
  w.engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/p1" });
  w.engine.freezeRequirements("P-1", REQS);
  assert.equal((await w.send("POST", "/api/halt", { headers: as(token), body: {} })).status, 200, "halting asks for nothing more");

  const without = await w.send("POST", "/api/clear-halt", { headers: as(token), body: {} });
  assert.deepEqual([without.status, without.json.error.code, without.json.error.action, without.json.error.target], [403, "STEP_UP_REQUIRED", "halt.clear", null]);
  assert.equal(w.engine.isHalted(), true);

  const up = await w.send("POST", "/api/auth/step-up", { headers: as(token), body: { password: PASSWORD, action: "halt.clear", target: null } });
  assert.equal(up.status, 200);
  const stepped = as(token, { "x-nexus-step-up": up.json.result.stepUp });
  assert.equal((await w.send("POST", "/api/clear-halt", { headers: stepped, body: {} })).status, 200);
  assert.equal(w.engine.isHalted(), false);
  w.engine.halt(w.auth.session(token, { touch: true }).credential, "again");
  assert.equal((await w.send("POST", "/api/clear-halt", { headers: stepped, body: {} })).status, 403, "the confirmation is used up");
  assert.equal(w.engine.isHalted(), true);
});

test("approvals made in a signed-in session are recorded as authenticated, with the step-up for the final acceptance", async () => {
  const w = await world();
  const token = await w.register();
  w.engine.registerProject({ id: "P-1", name: "P-1", workspaceRoot: "C:/synthetic/p1" });
  w.engine.freezeRequirements("P-1", REQS);
  const id = w.engine.createAssignment("P-1", { title: "synthetic assignment", agents: AGENTS }).id;
  w.engine.start("P-1", id);
  await w.engine.runToWait("P-1", id);
  const binding = () => {
    const q = w.engine.approvals.openRequest("P-1", id)!;
    return { requestId: q.id, projectId: "P-1", assignmentId: id, requirementsDigest: q.requirementsSnapshotDigest, candidateId: q.candidateId, requestedDecision: q.requestedDecision };
  };
  const credential = () => w.auth.session(token, { touch: true }).credential;
  assert.throws(() => w.engine.approvals.submitDecision(token, { ...binding(), verdict: "approve" }), hasCode("UNAUTHENTICATED"), "the token itself is not a credential");
  w.engine.approvals.submitDecision(credential(), { ...binding(), verdict: "approve" });
  await w.engine.runToWait("P-1", id);
  const b = binding();
  const first = w.engine.approvals.submitDecision(credential(), { ...b, verdict: "approve" });
  assert.equal(first.outcome, "awaiting_confirmation");
  const session = w.auth.session(token, { touch: true });
  const up = await w.auth.stepUp(session.id, PASSWORD, "approval.confirm", b.requestId);
  const stepped = w.auth.consumeStepUp(session, up.stepUp, "approval.confirm", b.requestId);
  w.engine.approvals.confirmDecision(stepped.credential, { ...b, token: (first as { confirmationToken: string }).confirmationToken });
  assert.equal(w.engine.get("P-1", id)!.state, "ACCEPTED");
  const accepted = w.engine.approvals.decisionLog("P-1", id).filter((r) => r.outcome === "accepted");
  assert.deepEqual(accepted.map((r) => r.assurance), ["authenticated", "authenticated", "authenticated"]);
  assert.deepEqual((accepted[2]!.principal as { stepUp: string }).stepUp, "approval.confirm");
  assert.equal(JSON.stringify(w.engine.approvals.decisionLog("P-1", id)).includes(token), false);
});

test("which UI routes need confirmation: widening ones do, stopping ones never", () => {
  for (const route of ["halt", "project-halt", "pause", "project-pause", "pause-all", "execution-stop"]) {
    assert.ok((ROUTES as readonly string[]).includes(route), route);
    assert.equal(stepUpFor(route, { projectId: "P-1" }), null, route);
  }
  assert.deepEqual(stepUpFor("confirm", { requestId: "REQ-1" }), { action: "approval.confirm", target: "REQ-1" });
  assert.deepEqual(stepUpFor("clear-halt", {}), { action: "halt.clear", target: null });
  assert.deepEqual(stepUpFor("project-clear-halt", { projectId: "P-1" }), { action: "halt.clear", target: "P-1" });
  assert.deepEqual(stepUpFor("execution-role", { projectId: "P-1" }), { action: "execution.permissions", target: "P-1" });
  assert.deepEqual(stepUpFor("connection-remove", { id: "C-1" }), { action: "connection.change", target: "C-1" });
  assert.deepEqual(stepUpFor("confirm", { requestId: "not an identifier!" }), { action: "approval.confirm", target: null });
  assert.deepEqual(stepUpFor("project-settings", { projectId: "P-1", maxRuns: 0 }), { action: "limits.change", target: "P-1" }, "run and budget limits of one project");
  assert.equal(stepUpFor("toString", {}), null);
});

test("creating a project with a workspace, or resuming one, widens what can happen and is confirmed", () => {
  for (const workspace of ["new", "folder:site"]) {
    assert.deepEqual(stepUpFor("project-create", { name: "x", workspace }), { action: "execution.permissions", target: null }, workspace);
  }
  for (const body of [{ name: "x" }, { name: "x", workspace: "" }]) assert.equal(stepUpFor("project-create", body), null, "nothing on this computer is granted");
  // Lifting one project's pause after another would otherwise do what "resume all" asks the password for.
  assert.deepEqual(stepUpFor("project-resume", { projectId: "P-1" }), { action: "project.resume", target: "P-1" });
});

test("a confirmation is for one operation: it does not fit another that names the same thing", () => {
  assert.deepEqual(stepUpFor("limits", {}), { action: "limits.change", target: null });
  assert.deepEqual(stepUpFor("execution-limits", {}), { action: "resources.change", target: null });
  assert.deepEqual(stepUpFor("execution-limits", { projectId: "P-1" }), { action: "resources.change", target: "P-1" });
  assert.deepEqual(stepUpFor("execution-limits", { projectId: "P-1", assignmentId: "A-1" }), { action: "resources.change", target: "P-1:A-1" });
  assert.deepEqual(stepUpFor("connection-save", { id: "C-1" }), { action: "connection.change", target: "C-1" }, "changing that one, not any");
  assert.deepEqual(stepUpFor("connection-save", {}), { action: "connection.change", target: null });
});

test("the launch key must be long enough to be a secret", () => {
  const t = tempDir("auth-key-");
  const auth = openOwnerAuth({ dir: t.dir, kdf: KDF });
  cleanups.push(() => { auth.close(); t.cleanup(); });
  for (const launchKey of ["", "short", "a".repeat(31)]) assert.throws(() => createAuthHttp(auth, { launchKey }), hasCode("INVALID_INPUT"));
});

test("the security overview is for a signed-in owner only, and asking for it keeps no session alive", async () => {
  const w = await world();
  const token = await w.register();
  assert.equal((await w.send("GET", "/api/auth/security")).status, 401);
  assert.equal((await w.send("POST", "/api/auth/security", { headers: as(token), body: {} })).status, 405);
  w.clock.now += 30 * 86_400_000 - 60_000;
  const seen = await w.send("GET", "/api/auth/security", { headers: as(token) });
  assert.equal(seen.status, 200);
  assert.ok(!seen.text.includes(token) && !seen.text.includes(PASSWORD));
  w.clock.now += 61_000;
  assert.equal((await w.send("GET", "/api/auth/security", { headers: as(token) })).json.error.code, "SESSION_EXPIRED");
});
