// The sign-in screens (ui/public/auth.js), rendered into the fake DOM against a scripted server. A real browser is what
// shows how they look; this shows what they build, send, keep and clear.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { byTag, FakeElement, installFakeDom, textOf } from "../../testkit/fakedom.ts";
import { createAuthUi, ACTION_LABELS } from "../../ui/public/auth.js";
import { STEP_UP_ACTIONS } from "../../src/auth/step-up.ts";

const PASSWORD = "synthetic-owner-passphrase-1";
const TOKEN = "ab".repeat(32);
installFakeDom();

interface Sent { method: string; path: string; body: unknown; headers: Record<string, string> }
type Answer = { status: number; body: unknown };
const ok = (result: unknown): Answer => ({ status: 200, body: { ok: true, result } });
const no = (status: number, code: string, extra: Record<string, unknown> = {}): Answer => ({ status, body: { ok: false, error: { code, message: `server says ${code}`, ...extra } } });
const statusOf = (registered: boolean, signedIn: boolean) => ok({ registered, signedIn, lockedForMs: 0, passwordMin: 12, idleDays: 30, expiresAt: null });

let sent: Sent[];
let answers: Record<string, Answer[]>;
let kept: string | null;
let events: string[];
let now: number;
let body: FakeElement;
let ui: ReturnType<typeof createAuthUi>;
/** What the last sign-out asked the next page load to say. */
let toSay: string | undefined;

beforeEach(() => {
  sent = []; answers = {}; kept = null; events = []; now = 1_000_000; toSay = undefined;
  body = new FakeElement("body");
  ui = createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body } as unknown as Document,
    request: async (method: string, path: string, b: unknown, headers: Record<string, string>) => {
      sent.push({ method, path, body: b, headers });
      return answers[path]?.shift() ?? ok({});
    },
    store: { get: () => kept, set: (t: string) => { kept = t; }, clear: () => { kept = null; } },
    onSignedIn: () => { events.push("in"); },
    onSignedOut: (say?: string) => { events.push("out"); toSay = say; },
    now: () => now,
  });
});

const tick = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const dialog = () => byTag(body, "dialog")[0]!;
const isOpen = () => dialog().open;
const inputs = () => byTag(dialog(), "input").filter((i) => i.getAttribute("type") === "password");
const button = (label: string, root: unknown = dialog()) => byTag(root, "button").find((b) => b.textContent === label)!;
const words = () => textOf(dialog());
const alert = () => byTag(dialog(), "p").find((p) => p.getAttribute("role") === "alert")!.textContent;
async function submit(...values: string[]): Promise<void> {
  const fields = inputs();
  values.forEach((v, i) => { fields[i]!.value = v; });
  byTag(dialog(), "form")[0]!.dispatch("submit");
  await tick();
}

test("first run: asks for a new password twice, registers, keeps only the token and clears the fields", async () => {
  answers["/api/auth/status"] = [statusOf(false, false)];
  answers["/api/auth/register"] = [ok({ token: TOKEN, expiresAt: 1 })];
  await ui.start();
  assert.ok(isOpen());
  assert.match(words(), /Create the owner password/);
  assert.match(words(), /at least 12 characters/);
  assert.deepEqual(inputs().map((i) => i.getAttribute("autocomplete")), ["new-password", "new-password"]);
  await submit(PASSWORD, `${PASSWORD}x`);
  assert.match(alert(), /do not match/);
  assert.equal(sent.length, 1, "nothing was sent");
  const fields = inputs();
  await submit(PASSWORD, PASSWORD);
  assert.deepEqual(sent[1], { method: "POST", path: "/api/auth/register", body: { password: PASSWORD }, headers: {} });
  assert.equal(kept, TOKEN);
  assert.equal(isOpen(), false);
  assert.deepEqual(events, ["in"]);
  assert.deepEqual(fields.map((f) => f.value), ["", ""]);
  assert.deepEqual(ui.headers(), { "X-NEXUS-Session": TOKEN });
});

test("sign-in: a wrong password and a lockout are explained, and the field is emptied", async () => {
  answers["/api/auth/status"] = [statusOf(true, false)];
  answers["/api/auth/login"] = [no(401, "LOGIN_FAILED"), no(429, "LOCKED_OUT", { retryAfterMs: 30_000 }), ok({ token: TOKEN, expiresAt: 1 })];
  await ui.start();
  assert.match(words(), /Sign in to NEXUS/);
  assert.deepEqual(inputs().map((i) => i.getAttribute("autocomplete")), ["current-password"]);
  await submit("synthetic-wrong-passphrase");
  assert.match(alert(), /not correct/);
  assert.equal(inputs()[0]!.value, "");
  await submit("synthetic-wrong-passphrase");
  assert.match(alert(), /30 seconds/);
  await submit(PASSWORD);
  assert.equal(isOpen(), false);
});

test("a tab already signed in goes straight on, sending its token", async () => {
  kept = TOKEN;
  answers["/api/auth/status"] = [statusOf(true, true)];
  await ui.start();
  assert.deepEqual(sent[0]!.headers, { "X-NEXUS-Session": TOKEN });
  assert.equal(isOpen(), false);
  assert.deepEqual(events, ["in"]);
});

test("without the access key, and with no server, it says what to do and offers no password field", async () => {
  answers["/api/auth/status"] = [no(403, "ACCESS_KEY_REQUIRED")];
  await ui.start();
  assert.match(words(), /address NEXUS printed in its terminal/);
  assert.equal(inputs().length, 0);
});

test("without the access key, a page on another port says which, and how a desktop icon user gets the key", async () => {
  body = new FakeElement("body");
  ui = createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body } as unknown as Document,
    request: async () => no(403, "ACCESS_KEY_REQUIRED"),
    store: { get: () => null, set() {}, clear() {} },
    port: "5123",
  });
  await ui.start();
  assert.match(words(), /port 5123/);
  assert.match(words(), /desktop\.log/);
  assert.match(words(), /do not click/i);
});

test("an expired session drops the token, tells the app to clear itself and asks for the password again", async () => {
  kept = TOKEN;
  answers["/api/auth/status"] = [statusOf(true, true)];
  await ui.start();
  assert.equal(ui.handleError("INVALID_INPUT"), false);
  assert.equal(kept, TOKEN);
  assert.equal(ui.handleError("SESSION_EXPIRED"), true);
  assert.equal(kept, null);
  assert.deepEqual(ui.headers(), {});
  assert.deepEqual(events, ["in", "out"]);
  assert.ok(isOpen());
  assert.match(words(), /session expired/i);
  assert.equal(ui.handleError("SIGN_IN_REQUIRED"), true);
  assert.deepEqual(events, ["in", "out"], "one sign-out, however many requests failed");
});

test("step-up: asks for the password for the named action and returns the one-time confirmation", async () => {
  kept = TOKEN;
  answers["/api/auth/status"] = [statusOf(true, true)];
  await ui.start();
  answers["/api/auth/step-up"] = [no(401, "LOGIN_FAILED"), ok({ stepUp: "cd".repeat(32), expiresAt: 1 })];
  const answer = ui.stepUp("halt.clear", null);
  await tick();
  assert.ok(isOpen());
  assert.match(words(), /Clear an emergency halt/);
  await submit("synthetic-wrong-passphrase");
  assert.match(alert(), /not correct/);
  await submit(PASSWORD);
  assert.equal(await answer, "cd".repeat(32));
  assert.deepEqual(sent.at(-1), { method: "POST", path: "/api/auth/step-up", body: { password: PASSWORD, action: "halt.clear", target: null }, headers: { "X-NEXUS-Session": TOKEN } });
  assert.equal(isOpen(), false);
});

test("step-up can be cancelled, and ends without a confirmation if the session does", async () => {
  kept = TOKEN;
  answers["/api/auth/status"] = [statusOf(true, true)];
  await ui.start();
  const cancelled = ui.stepUp("approval.confirm", "REQ-1");
  await tick();
  assert.match(words(), /REQ-1/);
  button("Cancel").click();
  assert.equal(await cancelled, null);
  assert.equal(isOpen(), false);

  answers["/api/auth/step-up"] = [no(401, "SIGN_IN_REQUIRED")];
  const ended = ui.stepUp("approval.confirm", "REQ-1");
  await tick();
  await submit(PASSWORD);
  assert.equal(await ended, null);
  assert.match(words(), /Sign in to NEXUS/);
  assert.equal(kept, null);
});

test("the account controls sign out, sign out everywhere and change the password", async () => {
  kept = TOKEN;
  answers["/api/auth/status"] = [statusOf(true, true)];
  await ui.start();
  const controls = ui.accountControls() as unknown as FakeElement;
  button("Change password", controls).click();
  await tick();
  assert.deepEqual(inputs().map((i) => i.getAttribute("autocomplete")), ["current-password", "new-password", "new-password"]);
  answers["/api/auth/password"] = [ok({ token: "ef".repeat(32), expiresAt: 1 })];
  await submit(PASSWORD, "synthetic-owner-passphrase-2", "synthetic-owner-passphrase-2");
  assert.equal(kept, "ef".repeat(32));
  assert.equal(isOpen(), false);
  button("Sign out everywhere", controls).click();
  await tick();
  assert.equal(sent.at(-1)!.path, "/api/auth/revoke-all");
  assert.equal(kept, null);
  assert.match(words(), /Sign in to NEXUS/);
  answers["/api/auth/login"] = [ok({ token: TOKEN, expiresAt: 1 })];
  await submit(PASSWORD);
  button("Sign out", controls).click();
  await tick();
  assert.equal(sent.at(-1)!.path, "/api/auth/logout");
  assert.equal(kept, null);
});

test("using the page is reported at most once a minute, and only when signed in", async () => {
  ui.activity();
  await tick();
  assert.equal(sent.length, 0);
  kept = TOKEN;
  ui.activity(); ui.activity();
  now += 59_000;
  ui.activity();
  now += 2_000;
  ui.activity();
  await tick();
  assert.deepEqual(sent.map((s) => s.path), ["/api/auth/activity", "/api/auth/activity"]);
});

test("every action the server can ask to confirm has words of its own", () => {
  assert.deepEqual(Object.entries(ACTION_LABELS).sort(), Object.entries(STEP_UP_ACTIONS).sort());
});

test("auth.js builds with text only, keeps nothing itself and reaches the network only through what it is given", () => {
  const js = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "auth.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|\bfetch\b|localStorage|sessionStorage|document\.cookie|\.style\b|console\./);
  assert.doesNotMatch(js, /\bimport\b/);
  const css = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "auth.css"), "utf8");
  assert.doesNotMatch(css, /url\(|@import|@font-face|:\/\//);
});

test("it loads its own stylesheet, so the page needs no edit", () => {
  const head = new FakeElement("head");
  createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body: new FakeElement("body"), head } as unknown as Document,
    request: async () => ok({}), store: { get: () => null, set: () => {}, clear: () => {} },
  });
  assert.deepEqual(byTag(head, "link").map((l) => [l.getAttribute("rel"), l.getAttribute("href")]), [["stylesheet", "/auth.css"]]);
});

test("where the server has no owner accounts (the demonstration), it shows nothing and says so", async () => {
  answers["/api/auth/status"] = [no(404, "NOT_FOUND")];
  assert.equal(await ui.start(), false);
  assert.equal(isOpen(), false);
  assert.deepEqual(events, []);
  answers["/api/auth/status"] = [statusOf(true, false)];
  assert.equal(await ui.start(), true);
  assert.ok(isOpen());
});

const DIGEST = "12".repeat(32);
const asks = (extra: Record<string, unknown> = {}) => no(403, "STEP_UP_REQUIRED", { action: "limits.change", target: null, digest: DIGEST, summary: ["Limits of all projects.", "maxRunsTotal: 500 -> 600"], ...extra });
/** One request as the page makes it: scripted answers, and the headers each attempt carried. */
function requests(...replies: Answer[]) {
  const carried: Array<Record<string, string>> = [];
  return { carried, once: async (headers: Record<string, string>) => { carried.push(headers); const a = replies.shift()!; return { ok: a.status === 200, status: a.status, json: async () => a.body }; } };
}
const signedInPage = async () => { kept = TOKEN; answers["/api/auth/status"] = [statusOf(true, true)]; await ui.start(); };

test("a refusal that asks for the password is shown in the server's words, and its digest goes back with the password", async () => {
  await signedInPage();
  answers["/api/auth/step-up"] = [ok({ stepUp: "cd".repeat(32), expiresAt: 1 })];
  const asked = requests(asks(), ok({ limits: 1 }));
  const outcome = ui.send(asked.once);
  await tick();
  assert.match(words(), /Change how much agents may run or spend/);
  assert.match(words(), /maxRunsTotal: 500 -> 600/);
  await submit(PASSWORD);
  const done = await outcome;
  assert.equal(done.res.ok, true);
  assert.deepEqual(sent.at(-1)!.body, { password: PASSWORD, action: "limits.change", target: null, digest: DIGEST });
  assert.deepEqual(asked.carried, [{}, { "X-NEXUS-Step-Up": "cd".repeat(32) }]);
  assert.equal(done.notice, undefined);
});

test("a request not confirmed is not repeated, and one refused after confirming is not asked for again", async () => {
  await signedInPage();
  const declined = requests(asks());
  const first = ui.send(declined.once);
  await tick();
  button("Cancel").click();
  assert.match(String((await first).notice), /nothing was done/);
  assert.equal(declined.carried.length, 1);

  answers["/api/auth/step-up"] = [ok({ stepUp: "ef".repeat(32), expiresAt: 1 })];
  const moved = requests(asks(), asks({ digest: "34".repeat(32) }));
  const second = ui.send(moved.once);
  await tick();
  await submit(PASSWORD);
  const outcome = await second;
  assert.equal(moved.carried.length, 2);
  assert.equal(outcome.said, true);
  assert.match(String(outcome.notice), /changed/);
  assert.equal(isOpen(), false, "no second dialog by itself");
});

test("other refusals pass through, and a lost session signs the page out", async () => {
  await signedInPage();
  const plain = await ui.send(requests(no(400, "INVALID_INPUT")).once);
  assert.deepEqual([plain.res.ok, plain.said, plain.notice], [false, false, undefined]);
  const lost = await ui.send(requests(no(401, "SESSION_EXPIRED")).once);
  assert.equal(lost.said, true);
  assert.deepEqual(events, ["in", "out"]);
});

test("the account controls show where the owner is signed in and what has happened, as text", async () => {
  await signedInPage();
  const session = (current: boolean) => ({ id: current ? "S-here" : "S-there", current, createdAt: "2026-01-01T09:00:00.000Z", lastSeenAt: "2026-01-01T09:05:00.000Z", expiresAt: "2026-01-01T09:35:00.000Z" });
  answers["/api/auth/security"] = [ok({
    sessions: [session(true), session(false)], sessionsTotal: 2, failedAttempts: 2, lockedForMs: 0,
    passwordSetAt: "2026-01-01T08:00:00.000Z", passwordChangedAt: "2026-01-01T08:00:00.000Z",
    recent: [{ at: "2026-01-01T09:06:00.000Z", event: "login", outcome: "refused", session: null, detail: "wrong password" }, { at: "2026-01-01T09:00:00.000Z", event: "step-up", outcome: "ok", session: "S-here", detail: "<b>halt.clear</b>" }],
  })];
  button("Security and sessions", ui.accountControls()).click();
  await tick();
  assert.deepEqual([sent.at(-1)!.method, sent.at(-1)!.path], ["GET", "/api/auth/security"]);
  for (const wanted of [/This browser/, /Another browser/, /Wrong passwords since the last sign-in: 2/, /Wrong password \(refused\)|Sign-in \(refused\)/, /<b>halt\.clear<\/b>/, /only on this computer/, /credential storage is blocked/]) assert.match(words(), wanted);
  assert.equal(byTag(dialog(), "b").length, 0);
  assert.equal(inputs().length, 0);
  button("Close").click();
  assert.equal(isOpen(), false);
});

test("the sign-in screen offers the emergency halt without a password, and says whether it took", async () => {
  answers["/api/auth/status"] = [statusOf(true, false)];
  await ui.start();
  answers["/api/emergency-halt"] = [no(403, "ACCESS_KEY_REQUIRED"), ok({ halted: true })];
  const stop = button("Emergency halt: stop all agent work");
  stop.click();
  await tick();
  assert.match(words(), /was NOT confirmed/);
  stop.click();
  await tick();
  assert.deepEqual(sent.at(-1), { method: "POST", path: "/api/emergency-halt", body: {}, headers: {} });
  assert.match(words(), /All agent work is halted/);
  assert.equal(inputs()[0]!.value, "", "no password was involved");
});

test("the sign-in screen says what to do about a forgotten password, and the first screen what a reset keeps", async () => {
  answers["/api/auth/status"] = [statusOf(true, false)];
  await ui.start();
  assert.match(textOf(byTag(dialog(), "details")[0]), /Forgotten the password\?.*cannot be recovered.*auth\.db.*var\/operational.*kept/);
  answers["/api/auth/status"] = [statusOf(false, false)];
  await ui.start();
  assert.match(words(), /projects and records are still there/);
});

test("a server that answers that it has no owner accounts gets no screen either", async () => {
  answers["/api/auth/status"] = [ok({ accounts: false })];
  assert.equal(await ui.start(), false);
  assert.equal(isOpen(), false);
  assert.deepEqual(events, []);
});

test("the words for confirming a provider connection say that approving one is among what they cover", () => {
  assert.equal(STEP_UP_ACTIONS["connection.change"], "Approve, change or remove a provider connection");
  assert.equal(ACTION_LABELS["connection.change"], STEP_UP_ACTIONS["connection.change"]);
});

// NEXUS-08 (D8): the halt is one press. A session that has ended, and a dialog asking for the password, are not in its way.
const HALT = "Emergency halt: stop all agent work";
async function signedInHere(): Promise<void> {
  kept = TOKEN;
  answers["/api/auth/status"] = [statusOf(true, true)];
  await ui.start();
  sent = [];
}

test("the halt button halts with the session where there is one, and leaves the page as it is", async () => {
  await signedInHere();
  answers["/api/halt"] = [ok({ halted: true })];
  assert.deepEqual(await ui.halt(), { halted: true, message: "All agent work is halted." });
  assert.deepEqual(sent.map((s) => [s.path, s.headers["X-NEXUS-Session"]]), [["/api/halt", TOKEN]]);
  assert.deepEqual(events, ["in"]);
});

test("the halt button halts in one press when the session has ended unnoticed, and the sign-in screen says so", async () => {
  await signedInHere();
  answers["/api/halt"] = [no(401, "SESSION_EXPIRED")];
  answers["/api/emergency-halt"] = [ok({ halted: true })];
  assert.equal((await ui.halt()).halted, true);
  assert.deepEqual(sent.map((s) => s.path), ["/api/halt", "/api/emergency-halt"]);
  assert.deepEqual(events, ["in", "out"]);
  assert.match(toSay ?? "", /All agent work is halted/);
  assert.match(words(), /Sign in to NEXUS.*All agent work is halted/);
});

test("nothing signs the page out, and so loads it again, while a halt is on its way", async () => {
  await signedInHere();
  answers["/api/halt"] = [no(401, "SESSION_EXPIRED")];
  answers["/api/emergency-halt"] = [ok({ halted: true })];
  const halting = ui.halt();
  assert.equal(ui.handleError("SESSION_EXPIRED"), true, "a poll finds the session gone at the same moment");
  assert.deepEqual(events, ["in"]);
  await halting;
  assert.deepEqual(events, ["in", "out"]);
});

test("a halt that could not be confirmed says so, and the page stays", async () => {
  await signedInHere();
  answers["/api/halt"] = [no(500, "INTERNAL")];
  answers["/api/emergency-halt"] = [no(500, "INTERNAL")];
  const r = await ui.halt();
  assert.equal(r.halted, false);
  assert.match(r.message, /was NOT confirmed/);
  assert.deepEqual(events, ["in"]);
});

test("a page loaded after a halt says so on the sign-in screen", async () => {
  const fresh = new FakeElement("body");
  const loaded = createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body: fresh } as unknown as Document,
    request: async () => statusOf(true, false), store: { get: () => null, set: () => {}, clear: () => {} }, said: "All agent work is halted.",
  });
  await loaded.start();
  assert.match(textOf(byTag(fresh, "dialog")[0]), /Sign in to NEXUS.*All agent work is halted\./);
});

test("the dialogs that ask for the password offer the halt, which takes none", async () => {
  await signedInHere();
  const asked = ui.stepUp("approval.confirm", "REQ-1");
  await tick();
  answers["/api/halt"] = [ok({ halted: true })];
  button(HALT).click();
  await tick();
  assert.deepEqual(sent.map((s) => [s.path, s.body]), [["/api/halt", { reason: "emergency halt from the workspace" }]]);
  assert.match(words(), /All agent work is halted/);
  assert.equal(inputs().length, 1, "the confirmation is still there to give or to cancel");
  button("Cancel").click();
  assert.equal(await asked, null);

  button("Change password", ui.accountControls()).click();
  await tick();
  assert.ok(button(HALT), "changing the password does not stand in front of it either");
});

test("the workspace's halt button goes through it", () => {
  const app = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "app.js"), "utf8");
  assert.match(app, /button\("btn-halt"\)\.addEventListener\("click", \(\) => \{ void \(operational \? stopAll\(\) : /);
  assert.match(app, /async function stopAll\(\) \{\s*const r = await authUi\.halt\(\);/);
});

// Requirement B1 and B4: a browser on another computer pairs first, and a host that is not answering is waited for.
test("a browser on another computer pairs before anything else, and then sends what shows it was paired", async () => {
  let device: string | null = null;
  const remoteUi = createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body } as unknown as Document,
    request: async (method: string, path: string, b: unknown, headers: Record<string, string>) => { sent.push({ method, path, body: b, headers }); return answers[path]?.shift() ?? ok({}); },
    store: { get: () => kept, set: (t: string) => { kept = t; }, clear: () => { kept = null; } },
    device: { get: () => device, set: (t: string) => { device = t; }, clear: () => { device = null; } },
  });
  const theirs = () => byTag(body, "dialog").at(-1)!;
  answers["/api/auth/status"] = [ok({ registered: true, signedIn: false, lockedForMs: 0, passwordMin: 12, idleDays: 7, expiresAt: null, remote: true, paired: false, remoteAddress: null })];
  answers["/api/auth/pair"] = [ok({ token: TOKEN, deviceToken: "cd".repeat(32), expiresAt: 1 })];
  await remoteUi.start();
  assert.match(textOf(theirs()), /Pair this device with NEXUS/);
  const fields = byTag(theirs(), "input").filter((i) => i.getAttribute("class") !== "auth-hidden" && i.id.startsWith("auth-field"));
  assert.deepEqual(fields.map((f) => f.getAttribute("type")), ["text", "text", "password"]);
  fields[0]!.value = "ABCDE-FGHJK"; fields[1]!.value = "My phone"; fields[2]!.value = PASSWORD;
  byTag(theirs(), "form")[0]!.dispatch("submit");
  await tick();
  assert.deepEqual(sent.at(-1)!.body, { code: "ABCDE-FGHJK", name: "My phone", password: PASSWORD });
  assert.deepEqual(remoteUi.headers(), { "X-NEXUS-Session": TOKEN, "X-NEXUS-Device": "cd".repeat(32) });
  assert.equal(remoteUi.handleError("DEVICE_REQUIRED"), true);
  assert.equal(device, null, "a removed device forgets its token");
  assert.match(textOf(theirs()), /Pair this device with NEXUS/);
});

test("a page that cannot reach NEXUS keeps trying instead of giving up", async () => {
  let retry: (() => void) | undefined;
  let up = false;
  const waiting = createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body } as unknown as Document,
    request: async (method: string, path: string, b: unknown, headers: Record<string, string>) => {
      if (!up) throw new Error("offline");
      sent.push({ method, path, body: b, headers });
      return statusOf(true, true);
    },
    store: { get: () => TOKEN, set: () => {}, clear: () => {} },
    onSignedIn: () => { events.push("in"); },
    later: (run) => { retry = run; },
  });
  await waiting.start();
  assert.match(textOf(byTag(body, "dialog").at(-1)!), /keep trying/);
  up = true;
  retry!();
  await tick();
  assert.deepEqual(events, ["in"]);
});

// Independent review, O7: what did not come through the sealed channel cannot be shown to be NEXUS's, and clears nothing.
test("an answer that could not be shown to be NEXUS's takes no sign-in and no pairing out of this browser", async () => {
  let session: string | null = TOKEN, device: string | null = "cd".repeat(32);
  const unproven = (a: Answer) => ({ ...a, unproven: true });
  const replies = [
    ok({ registered: true, signedIn: false, lockedForMs: 0, passwordMin: 12, idleDays: 7, expiresAt: null, remote: true, paired: false, remoteAddress: null }),
    no(401, "SESSION_EXPIRED"), no(401, "DEVICE_REQUIRED"),
  ];
  let at = 0;
  const ui2 = createAuthUi({
    document: { createElement: (tag: string) => new FakeElement(tag), body } as unknown as Document,
    request: async () => unproven(replies[at++]!),
    store: { get: () => session, set: (t: string) => { session = t; }, clear: () => { session = null; } },
    device: { get: () => device, set: (t: string) => { device = t; }, clear: () => { device = null; } },
    later: () => {},
  });
  await ui2.start();
  assert.deepEqual([session, device], [TOKEN, "cd".repeat(32)], "a status that says signed out");
  for (const refusal of [replies[1]!, replies[2]!]) {
    await ui2.send(async () => Object.assign({ ok: false, status: refusal.status, json: async () => refusal.body }, { unproven: true }));
    assert.deepEqual([session, device], [TOKEN, "cd".repeat(32)], "a refusal of a request of the page");
  }
  await ui2.halt();
  assert.deepEqual([session, device], [TOKEN, "cd".repeat(32)], "a refusal of the halt");
});

test("the sign-in and confirmation dialog is a window like the others: a title bar with maximise, and Close only where it can be dismissed", async () => {
  answers["/api/auth/status"] = [statusOf(false, false)];
  await ui.start();
  const header = byTag(dialog(), "header")[0]!;
  const close = () => byTag(header, "button").find((b) => b.getAttribute("aria-label") === "Close")!;
  assert.match(textOf(header), /Create the owner password/);
  assert.ok(byTag(header, "button").some((b) => b.getAttribute("aria-label") === "Maximise"));
  assert.equal(close().hidden, true, "the way in cannot be closed");
  assert.equal(dialog().getAttribute("data-window"), "auth-sign-in");
  const asked = ui.stepUp("approval.confirm", "REQ-1");
  await tick();
  assert.equal(close().hidden, false);
  assert.equal(dialog().getAttribute("data-window"), "auth-confirm");
  close().click();
  assert.equal(await asked, null, "closing confirms nothing");
  assert.equal(isOpen(), false);
});
