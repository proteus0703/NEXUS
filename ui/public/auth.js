// @ts-check
// Sign-in for operational mode (NEXUS-06): first-run password, sign-in, expiry, step-up confirmation and sign-out.
//
// The module builds its own elements (text only), reaches the server only through the function it is given, and keeps the
// session token and device token only in the stores it is given (this browser's storage, through session.js). It never keeps a password: a
// field is emptied as soon as it has been sent. No cookie is involved: a loopback cookie would be sent to every port.

/**
 * @typedef {{ accounts?: false, passwordMin: number, idleDays: number, registered: boolean, signedIn: boolean, stepUp: string, token: string,
 *   remote?: boolean, paired?: boolean, remoteAddress?: string | null, deviceToken: string, code: string, address: string }} Result
 * @typedef {{ ok?: boolean, result?: Result, error?: { code: string, message: string, retryAfterMs?: number } }} Body
 * @typedef {{ status: number, body: unknown, unproven?: boolean }} Reply `unproven`: it could not be shown to be NEXUS's (channel.js).
 * @typedef {{ ok: boolean, status?: number, unproven?: boolean, json: () => Promise<unknown> }} PageReply A request of the page itself, as the browser answers it.
 * @typedef {{ digest: string, summary: readonly string[] }} Shown What the server says a confirmation is for.
 * @typedef {(method: "GET" | "POST", path: string, body: object | undefined, headers: Record<string, string>) => Promise<Reply>} Request
 * @typedef {{ sessions: Array<{ current: boolean, createdAt: string, lastSeenAt: string, expiresAt: string }>, sessionsTotal: number,
 *   failedAttempts: number, lockedForMs: number, passwordSetAt: string, passwordChangedAt: string,
 *   recent: Array<{ at: string, event: string, outcome: string, detail: string | null }>,
 *   devices?: Array<{ id: string, name: string, createdAt: string, lastSeenAt: string, expiresAt: string }> }} Overview
 * @typedef {{ get(): string | null, set(token: string): void, clear(): void }} Store
 */

/** The words for each action the server can ask to confirm; test/auth/ui.test.ts keeps them equal to the server's. */
export const ACTION_LABELS = Object.freeze({
  "approval.confirm": "Accept a candidate (final approval)",
  "assignment.reject": "Reject an assignment (final)",
  "run.repeat": "Run a step again although its finished work is kept",
  "correction.extend": "Allow one more correction cycle",
  "team.change": "Change which models a project's team or a preset uses",
  "halt.clear": "Clear an emergency halt",
  "work.resume-all": "Resume all paused projects",
  "project.resume": "Resume a paused project",
  "project.archive": "Archive or restore a project",
  "execution.permissions": "Change what agents may do on this computer",
  "limits.change": "Change how much agents may run or spend",
  "resources.change": "Change what programs on this computer may use",
  "connection.change": "Approve, change or remove a provider connection",
  "credential.change": "Store or delete a provider credential",
  "evidence.export": "Export an evidence package", "workspace.resolve": "Keep a mixed workspace on a branch", "cost.reconcile": "Record what an unreported cost was",
  "delegation.grant": "Let agents run commands while you are away",
  "files.delete": "Delete files from a project folder",
  "files.cleanup-authority": "Change which generated files NEXUS may delete by itself",
});

const SIGNED_OUT = new Set(["SIGN_IN_REQUIRED", "SESSION_EXPIRED", "DEVICE_REQUIRED"]);
/** @type {Readonly<Record<string, string>>} */
const EVENT_LABELS = {
  "halt.signed-out": "Emergency halt without sign-in", "register": "Owner password created", "login": "Sign-in", "logout": "Sign-out", "sessions.ended": "Sessions ended",
  "session.expired": "Session expired", "password.change": "Password change", "pair": "Device pairing", "pair.code": "Pairing code made", "device.revoked": "Device removed", "step-up": "Password confirmation", "step-up.use": "Confirmation used",
};
const ACTIVITY_EVERY_MS = 60_000;
const RETRY_EVERY_MS = 3_000;
/** What gateways and proxies answer with when the host behind them is away. NEXUS itself never does. */
const AWAY = new Set([408, 502, 503, 504]);
/**
 * Whether a reply is NEXUS's own: its envelope, and not a gateway's status. Anything else (a proxy's page, another
 * network's sign-in screen, half a reply) says nothing about the sign-in or the work, and counts as no answer.
 * @param {number} status @param {unknown} body @returns {boolean}
 */
export function nexusAnswer(status, body) {
  if (AWAY.has(status) || typeof body !== "object" || body === null) return false;
  const b = /** @type {{ ok?: unknown, result?: unknown, error?: { code?: unknown, message?: unknown } }} */ (body);
  if (b.ok === true) return b.result !== undefined;
  return b.ok === false && typeof b.error?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(b.error.code) && typeof b.error.message === "string";
}
const HALTED = "All agent work is halted.";
const SEE = "Sign in to see what was stopped and to clear the halt.";
/** @param {{ message: string }} error */
const unconfirmed = (error) => `The halt was NOT confirmed. ${error.message} If agents must stop now, close NEXUS in its terminal.`;

/** What a page without the access key is told. @param {string | undefined} port this page's port */
const needsKey = (port) => "Open the address NEXUS printed in its terminal; it carries the access key. Then reload this page. "
  + "Using the desktop icon? Choose Stop NEXUS, then run the start command written at the top of var\\desktop\\desktop.log in the NEXUS folder"
  + (port ? `; it keeps this page's port ${port} and your options.` : "; it keeps your options.")
  + " Copy the address it prints into the browser; do not click it, because that puts the key on a command line other programs can read.";

/**
 * `onSignedOut` is given what the next load of the page is to say, when that must not be lost, and `said` is that.
 * @param {{ document: Document, request: Request, store: Store, onSignedIn?: () => void, onSignedOut?: (say?: string) => void, said?: string, now?: () => number, device?: Store, later?: (run: () => void, ms: number) => void, onOpen?: () => void, port?: string, window?: (dialog: HTMLElement, header: HTMLElement, maxButton: HTMLElement) => { apply: () => void } }} deps
 */
export function createAuthUi(deps) {
  const { document, request, store } = deps;
  const now = deps.now ?? (() => Date.now());
  let signedIn = false;
  let passwordMin = 12;
  let idleDays = 30;
  /** This page was loaded from another computer than the one NEXUS runs on; and, on that computer, the address for others. */
  let remote = false;
  /** @type {string | null} */
  let remoteAddress = null;
  let lastActivity = -Infinity;
  /** True while the dialog is the way in, so that it cannot be dismissed. */
  let gate = false;
  let listening = false;
  /** Halts on their way. Nothing may load the page again while there is one: that would cut its request off. */
  let stopping = 0;
  /** @type {((value: string | null) => void) | null} */
  let waiting = null;

  /** @param {string} tag @param {string} [className] @param {string} [text] */
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // Its own stylesheet, so that the page itself needs no edit.
  if (document.head) {
    const sheet = el("link");
    sheet.setAttribute("rel", "stylesheet");
    sheet.setAttribute("href", "/auth.css");
    document.head.append(sheet);
  }

  const dialog = /** @type {HTMLDialogElement} */ (el("dialog", "auth"));
  dialog.setAttribute("aria-labelledby", "auth-title");
  // The title bar and what scrolls under it, the same for every view.
  const header = el("header", "win-header");
  const title = el("h2", "", "");
  title.id = "auth-title";
  const maximise = el("button", "win-max-button auth-window-button");
  for (const [k, v] of [["type", "button"], ["aria-label", "Maximise"], ["title", "Maximise"]]) maximise.setAttribute(String(k), String(v));
  const cross = el("button", "auth-window-button", "\u2715");
  for (const [k, v] of [["type", "button"], ["aria-label", "Close"], ["title", "Close"]]) cross.setAttribute(String(k), String(v));
  header.append(title, maximise, cross);
  const content = el("div", "auth-body");
  dialog.append(header, content);
  document.body.append(dialog);
  const frame = deps.window?.(dialog, header, maximise);

  const open = () => {
    if (dialog.open) return;
    if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.open = true;
  };
  const close = () => {
    gate = false;
    if (typeof dialog.close === "function") dialog.close(); else dialog.open = false;
    title.textContent = "";
    content.replaceChildren();
  };
  /**
   * Draws one view. `dismissable`: the title bar offers Close, which does what Cancel and Escape do.
   * @param {string} heading @param {string} kind @param {boolean} dismissable @param {...Node} nodes
   */
  const show = (heading, kind, dismissable, ...nodes) => {
    title.textContent = heading;
    cross.hidden = !dismissable;
    dialog.setAttribute("data-window", kind);
    content.replaceChildren(...nodes);
    open();
    frame?.apply();
    // The keyboard starts in what the dialog says, not on its title bar.
    /** @type {HTMLElement | null | undefined} */ (content.querySelector?.("button, input, summary"))?.focus?.();
  };
  const settle = (/** @type {string | null} */ value) => {
    const resolve = waiting;
    waiting = null;
    resolve?.(value);
  };
  const dismiss = () => { close(); settle(null); };
  cross.addEventListener("click", dismiss);
  // Escape closes a dialog of choice, never the way in. A browser may close it anyway on a second Escape: put it back.
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); if (!gate) dismiss(); });
  dialog.addEventListener("close", () => { if (gate) open(); });

  /** @returns {Record<string, string>} */
  const headers = () => {
    const token = store.get();
    const device = deps.device?.get();
    return { ...(token ? { "X-NEXUS-Session": token } : {}), ...(device ? { "X-NEXUS-Device": device } : {}) };
  };

  const unreachable = () => ({ code: "UNREACHABLE", message: "NEXUS did not answer. Check that it is still running." });

  /** @param {"GET" | "POST"} method @param {string} path @param {object} [body] @returns {Promise<{ result: Result, unproven?: boolean, error?: undefined } | { error: { code: string, message: string, retryAfterMs?: number }, unproven?: boolean, result?: undefined }>} */
  const call = async (method, path, body) => {
    try {
      const reply = await request(method, path, body, headers());
      const answer = /** @type {Body | null} */ (reply.body);
      if (!nexusAnswer(reply.status, answer)) return { error: unreachable() };
      // What cannot be shown to be NEXUS's does not sign anybody out: it counts as no answer.
      if (reply.unproven && SIGNED_OUT.has(answer?.error?.code ?? "")) return { error: unreachable() };
      if (answer?.ok === true && answer.result) return { result: answer.result, unproven: reply.unproven };
      return { error: answer?.error ?? { code: "INTERNAL", message: "NEXUS could not do that." } };
    } catch (e) {
      // Where what answers could not be shown to be NEXUS, say that, and not only that nothing answered.
      return { error: /** @type {{ identity?: boolean }} */ (e)?.identity ? { code: "UNREACHABLE", message: /** @type {Error} */ (e).message } : unreachable() };
    }
  };

  /** @param {{ code: string, message: string, retryAfterMs?: number }} error */
  const sentence = (error) => {
    if (error.code === "LOGIN_FAILED") return "That password is not correct.";
    if (error.code === "LOCKED_OUT") return `Too many wrong passwords. Try again in ${Math.ceil((error.retryAfterMs ?? 0) / 1000)} seconds.`;
    return error.message;
  };

  /**
   * One form in the dialog. `send` receives the passwords and answers with a sentence to show, or nothing when done.
   * @param {{ title: string, intro: string[], fields: Array<[string, string, string?]>, action: string,
   *   cancel?: boolean, below?: HTMLElement[], send: (values: string[]) => Promise<string | undefined> }} view
   */
  const form = (view) => {
    const error = el("p", "auth-error");
    error.id = "auth-error";
    error.setAttribute("role", "alert");
    const node = el("form");
    // A password manager needs a name to file the password under.
    const who = /** @type {HTMLInputElement} */ (el("input", "auth-hidden"));
    for (const [k, v] of [["type", "text"], ["autocomplete", "username"], ["tabindex", "-1"], ["aria-hidden", "true"], ["readonly", ""]]) who.setAttribute(String(k), String(v));
    who.value = "owner";
    node.append(who);
    const fields = view.fields.map(([label, autocomplete, type = "password"], i) => {
      const input = /** @type {HTMLInputElement} */ (el("input"));
      input.id = `auth-field-${i}`;
      input.setAttribute("type", type);
      input.setAttribute("autocomplete", autocomplete);
      input.setAttribute("required", "");
      input.setAttribute("aria-describedby", "auth-error");
      const name = el("label", "", label);
      name.setAttribute("for", input.id);
      node.append(name, input);
      return input;
    });
    const submit = /** @type {HTMLButtonElement} */ (el("button", "primary", view.action));
    submit.setAttribute("type", "submit");
    const actions = el("div", "auth-actions");
    if (view.cancel) {
      const cancel = el("button", "", "Cancel");
      cancel.setAttribute("type", "button");
      cancel.addEventListener("click", dismiss);
      actions.append(cancel);
    }
    actions.append(submit);
    node.append(error, actions);
    node.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      const values = fields.map((f) => f.value);
      const both = view.fields.filter(([, kind]) => kind === "new-password").length === 2;
      if (both && values.at(-1) !== values.at(-2)) { error.textContent = "The two new passwords do not match."; return; }
      submit.disabled = true;
      error.textContent = "";
      for (const [i, f] of fields.entries()) if ((view.fields[i]?.[2] ?? "password") === "password") f.value = "";
      const problem = await view.send(values);
      submit.disabled = false;
      if (problem !== undefined) { error.textContent = problem; fields[0]?.focus?.(); }
    });
    show(view.title, view.cancel ? "auth-confirm" : "auth-sign-in", view.cancel === true, ...view.intro.map((line) => el("p", "auth-intro", line)), node, ...(view.below ?? []));
    fields[0]?.focus?.();
  };

  /** A message with no way through it from here. @param {string} heading @param {string} line */
  const notice = (heading, line) => {
    gate = true;
    const text = el("p", "auth-intro", line);
    text.setAttribute("role", "alert");
    show(heading, "auth-notice", false, text);
  };

  const enter = (/** @type {string} */ token) => {
    store.set(token);
    signedIn = true;
    close();
    deps.onSignedIn?.();
  };

  /**
   * Stops all agent work, asking for no password: as the owner where the session still holds, and without it where it
   * does not.
   */
  const stopAll = async () => {
    stopping += 1;
    try {
      let sessionOver = false;
      if (store.get()) {
        const r = await call("POST", "/api/halt", { reason: "emergency halt from the workspace" });
        if (!r.error) return { sessionOver, error: undefined };
        sessionOver = SIGNED_OUT.has(r.error.code);
      }
      const r = await call("POST", "/api/emergency-halt", {});
      return { sessionOver, error: r.error };
    } finally { stopping -= 1; }
  };

  /**
   * The page's halt button: one press. A session found to have ended is left only once the halt has been confirmed.
   * @returns {Promise<{ halted: boolean, message: string }>}
   */
  const halt = async () => {
    const r = await stopAll();
    if (r.error) return { halted: false, message: unconfirmed(r.error) };
    if (!r.sessionOver) return { halted: true, message: HALTED };
    const message = `${HALTED} ${SEE}`;
    leave(message, message);
    return { halted: true, message };
  };

  /** Stopping is never behind the password: it is offered wherever one is asked for, for work that must stop now. */
  const emergency = () => {
    const box = el("div", "auth-emergency");
    const stop = el("button", "danger", "Emergency halt: stop all agent work");
    stop.setAttribute("type", "button");
    const said = el("p", "auth-intro");
    said.setAttribute("role", "status");
    stop.addEventListener("click", async () => {
      const r = await stopAll();
      if (!r.error && r.sessionOver) { leave(`${HALTED} ${SEE}`, `${HALTED} ${SEE}`); return; }
      said.textContent = r.error ? unconfirmed(r.error) : signedIn ? HALTED : `${HALTED} ${SEE}`;
    });
    box.append(stop, said);
    return box;
  };

  /** There is no way back into a password, only a new one; this says how, and that the work survives it. */
  const forgotten = () => {
    const box = el("details", "auth-forgotten");
    box.append(el("summary", "", "Forgotten the password?"), el("p", "auth-intro",
      "It cannot be recovered. To choose a new one, stop NEXUS, delete auth.db (and auth.db-wal and auth.db-shm, if present) in its var/operational folder, then start it again. Projects and records are kept. Anyone who can change files in that folder can do this."));
    return box;
  };

  /** @param {string} [why] */
  const showSignIn = (why) => {
    gate = true;
    form({
      title: "Sign in to NEXUS", intro: why ? [why] : [], fields: [["Owner password", "current-password"]], action: "Sign in",
      below: [forgotten(), emergency()],
      send: async ([password]) => {
        const r = await call("POST", "/api/auth/login", { password });
        if (r.error) return sentence(r.error);
        enter(r.result.token);
        return undefined;
      },
    });
  };

  const showRegister = () => {
    gate = true;
    form({
      title: "Create the owner password",
      intro: [
        "This is the first run. The password protects approvals and controls in this installation.",
        `Use at least ${passwordMin} characters; a sentence is a good choice. It cannot be recovered, only reset.`,
        "If you removed an earlier password, your projects and records are still there.",
      ],
      fields: [["New password", "new-password"], ["Repeat the new password", "new-password"]],
      action: "Create password",
      send: async ([password]) => {
        const r = await call("POST", "/api/auth/register", { password });
        if (r.error?.code === "ALREADY_REGISTERED") { showSignIn("An owner is already registered."); return undefined; }
        if (r.error) return sentence(r.error);
        enter(r.result.token);
        return undefined;
      },
    });
  };

  /** A browser on another computer, before it is paired. There is nothing it can do but pair. @param {string} [why] */
  const showPairing = (why) => {
    gate = true;
    form({
      title: "Pair this device with NEXUS",
      intro: [...(why ? [why] : []), "On the computer NEXUS runs on, open Security and sessions, choose Pair a remote device, and type the code here."],
      fields: [["Pairing code", "one-time-code", "text"], ["A name for this device", "off", "text"], ["Owner password", "current-password"]],
      action: "Pair and sign in",
      send: async ([code, name, password]) => {
        const r = await call("POST", "/api/auth/pair", { code, name, password });
        if (r.error) return sentence(r.error);
        deps.device?.set(r.result.deviceToken);
        enter(r.result.token);
        return undefined;
      },
    });
  };

  /** On the host: a code that pairs one device, shown once. */
  const showPairCode = () => {
    gate = false;
    form({
      title: "Pair a remote device",
      intro: [`The device will open ${remoteAddress ?? "the remote address"} and can sign in for 30 days, until you remove it.`],
      fields: [["Owner password", "current-password"]], action: "Make a pairing code", cancel: true,
      send: async ([password]) => {
        const r = await call("POST", "/api/auth/pair-code", { password });
        if (r.error && handleError(r.error.code)) return undefined;
        if (r.error) return sentence(r.error);
        const done = el("button", "primary", "Close");
        done.setAttribute("type", "button");
        done.addEventListener("click", dismiss);
        const actions = el("div", "auth-actions");
        actions.append(done);
        show("Pairing code", "auth-pairing", true, el("p", "auth-code", r.result.code),
          el("p", "auth-intro", `On the other device open ${r.result.address} and enter this code with your password. It works once, for ten minutes, and is not shown again.`), actions);
        return undefined;
      },
    });
  };

  /** The session is over, however that happened. @param {string} why @param {string} [say] */
  const leave = (why, say, unpaired = false) => {
    const was = signedIn;
    signedIn = false;
    store.clear();
    settle(null);
    if (was) deps.onSignedOut?.(say);
    if (unpaired) { deps.device?.clear(); showPairing(why); }
    else showSignIn(why);
  };

  /** For every failed request of the page. True when it meant "signed out" and has been dealt with. @param {string} code */
  const handleError = (code) => {
    if (!SIGNED_OUT.has(code)) return false;
    if (stopping > 0) return true; // the halt leaves once it has been answered
    if (code === "DEVICE_REQUIRED") { if (signedIn || !gate) leave("This device is no longer paired with NEXUS.", undefined, true); return true; }
    if (signedIn || !gate) leave(code === "SESSION_EXPIRED" ? "Your session expired. Sign in again." : "Sign in to continue.");
    return true;
  };

  const activity = () => {
    if (!store.get() || now() - lastActivity < ACTIVITY_EVERY_MS) return;
    lastActivity = now();
    void call("POST", "/api/auth/activity", {}).then((r) => { if (r.error) handleError(r.error.code); });
  };

  /**
   * Asks for the password again before one high-impact action, showing what the server said it is for. The result goes
   * in the X-NEXUS-Step-Up header of that one request; null means the owner did not confirm.
   * @param {keyof typeof ACTION_LABELS} action @param {string | null} target @param {Shown} [what]
   * @returns {Promise<string | null>}
   */
  const stepUp = (action, target, what) => new Promise((resolve) => {
    settle(null);
    gate = false;
    waiting = resolve;
    form({
      title: "Confirm with your password",
      intro: [target === null ? ACTION_LABELS[action] : `${ACTION_LABELS[action]}: ${target}`, ...(what?.summary ?? [])],
      fields: [["Owner password", "current-password"]], action: "Confirm", cancel: true, below: [emergency()],
      send: async ([password]) => {
        const r = await call("POST", "/api/auth/step-up", { password, action, target, ...(what ? { digest: what.digest } : {}) });
        if (r.error && handleError(r.error.code)) return undefined;
        if (r.error) return sentence(r.error);
        close();
        settle(r.result.stepUp);
        return undefined;
      },
    });
  });

  /** @param {PageReply} res @returns {Promise<unknown>} */
  const bodyOf = (res) => res.json().then((v) => v, () => null);
  /** @param {unknown} json */
  const refusalOf = (json) => {
    const e = /** @type {{ error?: { code?: unknown, action?: unknown, target?: unknown, digest?: unknown, summary?: unknown } } | null} */ (json)?.error;
    return {
      code: String(e?.code ?? ""), action: /** @type {keyof typeof ACTION_LABELS} */ (String(e?.action ?? "")),
      target: typeof e?.target === "string" ? e.target : null,
      what: typeof e?.digest === "string" ? { digest: e.digest, summary: Array.isArray(e.summary) ? e.summary.map(String) : [] } : undefined,
    };
  };

  /**
   * One request of the page, made by `once` with the headers given to it; it must send the same bytes each time. Where
   * the server asks for the password first, it is asked for and the request is made once more, and only once. `json` is
   * the refusal (a success is left unread); `said` is true when the owner has been told why, here or by `notice`.
   * @template {PageReply} R
   * @param {(headers: Record<string, string>) => Promise<R>} once
   * @returns {Promise<{ res: R, json: unknown, said: boolean, notice?: string }>}
   */
  const send = async (once) => {
    let res = await once({});
    if (res.ok) return { res, json: null, said: false };
    let json = await bodyOf(res);
    // Only NEXUS can say that the sign-in is over, or ask for the password again.
    if (res.unproven || !nexusAnswer(res.status ?? 0, json)) return { res, json, said: false };
    const asked = refusalOf(json);
    if (asked.code === "STEP_UP_REQUIRED") {
      const proof = await stepUp(asked.action, asked.target, asked.what);
      if (proof === null) return { res, json, said: true, notice: "Not confirmed, so nothing was done." };
      res = await once({ "X-NEXUS-Step-Up": proof });
      if (res.ok) return { res, json: null, said: false };
      json = await bodyOf(res);
      if (refusalOf(json).code === "STEP_UP_REQUIRED") {
        return { res, json, said: true, notice: "Nothing was done: what would happen changed after you confirmed it, or the confirmation ran out. Look again and try once more." };
      }
    }
    return { res, json, said: handleError(refusalOf(json).code) };
  };

  const showChangePassword = () => {
    gate = false;
    form({
      title: "Change the owner password",
      intro: [`At least ${passwordMin} characters. Every other session and every other paired device is signed out.`],
      fields: [["Current password", "current-password"], ["New password", "new-password"], ["Repeat the new password", "new-password"]],
      action: "Change password", cancel: true, below: [emergency()],
      send: async ([current, next]) => {
        const r = await call("POST", "/api/auth/password", { current, next });
        if (r.error && handleError(r.error.code)) return undefined;
        if (r.error) return sentence(r.error);
        store.set(r.result.token);
        close();
        return undefined;
      },
    });
  };

  /** Where the owner is signed in and what has happened, as the server records it. Nothing can be changed from it. */
  const showSecurity = async () => {
    const r = await call("GET", "/api/auth/security");
    if (r.error && handleError(r.error.code)) return;
    settle(null);
    gate = false;
    const heading = "Security and sessions";
    const done = el("button", "primary", "Close");
    done.setAttribute("type", "button");
    done.addEventListener("click", dismiss);
    const actions = el("div", "auth-actions");
    actions.append(done);
    /** @param {string} title @param {string[]} lines */
    const list = (title, lines) => {
      const items = el("ul", "auth-list");
      items.append(...lines.map((line) => el("li", "", line)));
      return [el("h3", "", title), items];
    };
    /** @param {string} iso */
    const when = (iso) => new Date(iso).toLocaleString();
    /** The paired devices, each with its removal, and on the host the way to add one. @param {Overview} o */
    const devicesOf = (o) => {
      const items = el("ul", "auth-list");
      items.append(...(o.devices ?? []).map((d) => {
        const item = el("li", "", `${d.name}: paired ${when(d.createdAt)}, last seen ${when(d.lastSeenAt)}, until ${when(d.expiresAt)} `);
        const off = el("button", "quiet-button", "Remove");
        off.setAttribute("type", "button");
        off.addEventListener("click", async () => {
          const gone = await call("POST", "/api/auth/revoke-device", { id: d.id });
          if (gone.error && handleError(gone.error.code)) return;
          await showSecurity();
        });
        item.append(off);
        return item;
      }));
      if (remote || !remoteAddress) return o.devices?.length ? [el("h3", "", "Paired devices"), items] : [];
      const add = el("button", "", "Pair a remote device");
      add.setAttribute("type", "button");
      add.addEventListener("click", showPairCode);
      return [el("h3", "", "Paired devices"), items, add];
    };
    if (r.error) {
      show(heading, "auth-security", true, el("p", "auth-intro", r.error.message), actions);
    } else {
      const o = /** @type {Overview} */ (/** @type {unknown} */ (r.result));
      show(heading, "auth-security", true,
        ...list(`Signed in: ${o.sessionsTotal}`, o.sessions.map((s) => `${s.current ? "This browser" : "Another browser"}: since ${when(s.createdAt)}, last used ${when(s.lastSeenAt)}, ends by ${when(s.expiresAt)}`)),
        ...list("Password", [`Set ${when(o.passwordSetAt)}; last changed ${when(o.passwordChangedAt)}`, `Wrong passwords since the last sign-in: ${o.failedAttempts}`,
          ...(o.lockedForMs > 0 ? [`Locked for another ${Math.ceil(o.lockedForMs / 1000)} seconds`] : [])]),
        ...list("What this protects", [
          remote ? "This device reaches NEXUS over HTTPS and was paired with it." : remoteAddress ? `Remote access is on at ${remoteAddress}, for paired devices over HTTPS.` : "NEXUS listens only on this computer. Remote access is off.",
          `Signing in lasts until you sign out, or ${idleDays} days without use${remote ? " (30 days at most)" : ""}. A restart does not end it. Irreversible actions still ask for your password.`,
          "Signing out ends control of this installation; it does not stop work already running.",
          "NEXUS holds no provider credentials: credential storage is blocked until isolation is verified.",
        ]),
        ...devicesOf(o),
        ...list("Recent security events", o.recent.map((e) => `${when(e.at)}: ${EVENT_LABELS[e.event] ?? e.event}${e.outcome === "refused" ? " (refused)" : ""}${e.detail ? `: ${e.detail}` : ""}`)),
        actions);
    }
  };

  /** @param {"logout" | "revoke-all"} which */
  const signOut = async (which = "logout") => {
    const r = await call("POST", which === "logout" ? "/api/auth/logout" : "/api/auth/revoke-all", {});
    // If the server could not be told, the token stays valid there until it expires; say so rather than pretend.
    leave(r.error && !SIGNED_OUT.has(r.error.code) ? "This browser is signed out, but NEXUS could not be told. Once it answers, sign in and choose Sign out everywhere." : "You are signed out.");
  };

  return {
    headers,
    handleError,
    halt,
    activity,
    stepUp,
    send,
    signOut,
    /** Buttons for wherever the page wants them. */
    accountControls: () => {
      const bar = el("div", "auth-account");
      bar.setAttribute("role", "group");
      bar.setAttribute("aria-label", "Owner account");
      /** @type {Array<[string, () => void]>} */
      const buttons = [["Security and sessions", () => void showSecurity()], ["Change password", showChangePassword], ["Sign out", () => void signOut("logout")], ["Sign out everywhere", () => void signOut("revoke-all")]];
      for (const [label, run] of buttons) {
        const button = el("button", "quiet-button", label);
        button.setAttribute("type", "button");
        button.addEventListener("click", run);
        bar.append(button);
      }
      return bar;
    },
    /**
     * Asks the server where things stand and shows the matching screen. False when this server has no owner accounts
     * (the demonstration): nothing is shown and the page carries on as it is. What may be done is decided by the server.
     * @returns {Promise<boolean>}
     */
    start: async function start() {
      const r = await call("GET", "/api/auth/status");
      if (r.error?.code === "NOT_FOUND" || r.result?.accounts === false) return false;
      // A host that is restarting, or a connection that is down, is waited for rather than given up on.
      const garbled = r.result !== undefined && r.result.accounts !== false && (typeof r.result.registered !== "boolean" || typeof r.result.signedIn !== "boolean");
      if (r.error?.code === "UNREACHABLE" || garbled) {
        notice("NEXUS", r.error?.message && r.error.message !== unreachable().message ? r.error.message : "NEXUS is not answering. This page will keep trying.");
        // A server with no owner accounts, found on a later try, has a page waiting to be opened.
        (deps.later ?? ((run, ms) => { setTimeout(run, ms); }))(() => { void start().then((accounts) => { if (!accounts) { close(); deps.onOpen?.(); } }); }, RETRY_EVERY_MS);
        return true;
      }
      if (r.error) {
        notice("NEXUS", r.error.code === "ACCESS_KEY_REQUIRED" ? needsKey(deps.port) : r.error.message);
        return true;
      }
      if (!listening && typeof document.addEventListener === "function") {
        listening = true;
        for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, activity, { passive: true });
      }
      passwordMin = r.result.passwordMin;
      idleDays = r.result.idleDays;
      remote = r.result.remote === true;
      remoteAddress = r.result.remoteAddress ?? null;
      if (r.result.signedIn) {
        signedIn = true;
        close();
        deps.onSignedIn?.();
        return true;
      }
      if (!r.unproven) store.clear();
      if (remote && !r.result.paired) {
        if (!r.unproven) deps.device?.clear();
        if (r.result.registered) showPairing(deps.said);
        else notice("NEXUS", "Create the owner password on the computer NEXUS runs on, then pair this device.");
      }
      else if (r.result.registered) showSignIn(deps.said);
      else showRegister();
      return true;
    },
  };
}
