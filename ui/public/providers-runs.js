// @ts-check
// Provider runs (NEXUS-07): the stand-in's connections, what keeps each from being used and who can change that, the
// two-step approval, what each role of a project uses, what runs did, and what is known about each provider. Text only:
// reasons and file names can come from a provider. Everything that is a stand-in says so.

import { details, el, stamp, zoneLine } from "./dom.js";
import { picker } from "./picker.js";
import { tokensLine } from "./view.js";

/** @typedef {import("../../src/runner/model.js").ProvidersModel} ProvidersModel */
/** @typedef {import("../../src/runner/model.js").ConnectionModel} ConnectionModel */
/** @typedef {import("../../src/runner/model.js").ProviderProjectModel} ProjectModel */
/** @typedef {import("../../src/runner/model.js").RunDetail} RunDetail */
/** @typedef {import("../../src/runner/model.js").ProviderRoleName} Role */
/** @typedef {import("./sheets.js").Ui} Ui */
/** @typedef {import("./sheets.js").Sheet} Sheet */

/** @type {Role[]} */
const ROLES = ["architect", "implementer", "reviewer"];
/** @type {Record<Role, string>} */
const ROLE = { architect: "Architect", implementer: "Implementer", reviewer: "Reviewer" };
/** @type {Record<string, string>} */
const WHO = { owner: "you", nexus: "NEXUS, when you run the check", nobody: "nobody, in this version" };
/** The word for each state, and its colour. The word is what tells them apart. @type {Record<string, [string, string]>} */
const STATE = {
  supported: ["supported", "ok"], documented: ["documented", "info"], "experimentally-verified": ["experimentally verified", "info"],
  simulated: ["simulated", "warn"], unavailable: ["unavailable", ""], unauthorized: ["unauthorized", "bad"],
};
/** @type {Record<string, string>} */
const CAPABILITY = {
  "non-interactive-run": "Runs without a person at the keyboard", "event-stream": "Reports what it does as it goes",
  "nexus-tools-over-mcp": "Can use NEXUS's tools", "other-tools-removable": "Its other tools can be removed", "usage-reported": "Reports usage",
  "billing-source-visible": "Shows who is billed", "installed-program": "Installed program observed", "nexus-adapter": "NEXUS's adapter", "live-run": "A live run",
};

/** @param {string} text @param {() => void} onclick @param {string} [kind] @param {boolean} [disabled] @param {string} [name] */
const button = (text, onclick, kind = "", disabled = false, name = undefined) => el("button", { type: "button", class: kind, text, onclick, disabled, label: name });
/** @param {string} text */
const quiet = (text) => el("p", { class: "quiet", text });
/** @param {string} text @param {string} [kind] */
const chip = (text, kind = "") => el("span", { class: `tag ${kind}`.trim(), text });
/** @param {...(Node | null)} nodes */
const actions = (...nodes) => el("div", { class: "actions" }, ...nodes);
/** The dialog's own way on or out, held in view while the dialog scrolls. Never a section's action. @param {...(Node | null)} nodes */
const footer = (...nodes) => el("div", { class: "actions dialog-footer" }, ...nodes);
/** @param {Array<[string, string]>} pairs */
const facts = (pairs) => el("dl", { class: "facts" }, ...pairs.flatMap(([k, v]) => [el("dt", { text: k }), el("dd", { text: v })]));
/** @param {string} label @param {string[]} head @param {Array<Array<string | Node>>} rows */
const table = (label, head, rows) => el("table", { class: "model-table", label },
  el("thead", null, el("tr", null, ...head.map((h) => el("th", { text: h })))),
  el("tbody", null, ...rows.map((r) => el("tr", null, ...r.map((v) => el("td", null, v))))));
/** @param {string} state */
const support = (state) => {
  const [word, kind] = STATE[state] ?? [state, ""];
  return el("span", { class: `tag support ${kind}`.trim(), text: word });
};
/**
 * What "Run the check" sends. Where the connection could be charged, pressing it is the acceptance, and the page says so.
 * @param {{ id: string, values: { billingAllowed: readonly string[] } }} c
 */
const checkOf = (c) => (c.values.billingAllowed.some((b) => b !== "local" && b !== "subscription") ? { id: c.id, acceptCharges: true } : { id: c.id });
/** A live connection: its check is one real run of the vendor's program, and the button says so. @param {{ values: { transport: string } }} c */
const checkLabel = (c) => (c.values.transport === "live" ? "Run the live check (one real call)" : null);
/**
 * What a run did with tools, one row each. NEXUS's own tools are recorded by name. A Standard Mode run's own tools are
 * recorded on the run itself, as "native:<tool>": each is one use the program reported, which the provider's own rules
 * may still have refused.
 * @param {Array<{ tool: string, subject: string, outcome: string, code: string }>} calls @returns {string[][]}
 */
export function toolRows(calls) {
  return calls.flatMap((c) => c.tool !== "run" ? [[c.tool, c.subject, c.outcome, c.code]]
    : c.code.startsWith("native:") ? [[c.code.slice("native:".length), "the provider's own tool", "reported by the program", ""]] : []);
}
/** What else a Standard Mode run's program reported of its own setting (hooks, plug-ins), counted. @param {Array<{ tool: string, code: string }>} calls @returns {string[][]} */
export function contextRows(calls) {
  /** @type {Map<string, number>} */
  const seen = new Map();
  for (const c of calls) if (c.tool === "run" && c.code.startsWith("native-context:")) seen.set(c.code.slice("native-context:".length), (seen.get(c.code.slice("native-context:".length)) ?? 0) + 1);
  for (const c of calls) if (c.tool === "run" && c.code.startsWith("model:")) seen.set(`the model that answered was ${c.code.slice("model:".length)}`, 1);
  for (const c of calls) if (c.tool === "run" && c.code.startsWith("program-version:")) seen.set(`the program had been updated to version ${c.code.slice("program-version:".length)}; it passed the same checks and the run went on`, 1);
  return [...seen].map(([what, n]) => [what, String(n)]);
}

/** @typedef {{ classification: "none" | "real" | "synthetic" | "mixed" | "unresolved", real: number, synthetic: number, unresolved: number }} ExecutionSummary */

/**
 * What a project's usage figures are. The server classed every recorded run from the record of the run and of its connection; nothing here
 * is worked out from the connections that are listed now, so a stand-in that is no longer offered is still the stand-in, and a run whose
 * connection is on no record is neither called a real provider's nor called made up.
 * @param {ExecutionSummary | null | undefined} e
 * @param {boolean} [historical] the application: a stand-in's run is one of an earlier version. Without it (the test environment) the stand-in is what runs.
 */
export function usageNote(e, historical = true) {
  if (!e) return "How these runs were made was not sent with them, so nothing is said of their figures here.";
  if (e.classification === "none") return "No provider run is on record for this project.";
  const VENDOR = "what the vendor's program reported. The cost is its own estimate: a connection billed to a subscription uses your allowance instead, and what was really charged is on the provider's own usage page.";
  const STAND_IN = "made up by the stand-in, a script of NEXUS's own: no model was called for them and nothing was charged.";
  if (!historical && e.classification === "synthetic") return "These figures are made up by the stand-in. Nothing is charged.";
  const runs = (/** @type {number} */ n) => `${n} run${n === 1 ? "" : "s"}`;
  const parts = [];
  if (e.real > 0 && e.synthetic === 0 && e.unresolved === 0) parts.push(`These figures are ${VENDOR}`);
  else if (e.synthetic > 0 && e.real === 0 && e.unresolved === 0) parts.push(`Historical stand-in runs: these figures are ${STAND_IN}`);
  else {
    if (e.real > 0) parts.push(`Real provider (${runs(e.real)}): the figures are ${VENDOR}`);
    if (e.synthetic > 0) parts.push(`Historical stand-in (${runs(e.synthetic)}): the figures are ${STAND_IN}`);
  }
  if (e.unresolved > 0) parts.push(`Not classified (${runs(e.unresolved)}): the connection is on no record that says what it was. These runs are not counted as a real provider's and not as the stand-in's; whether their figures are a vendor's or made up cannot be told.`);
  if (e.real > 0 && e.synthetic + e.unresolved > 0) parts.push("The totals above add all of them together.");
  return parts.join(" ");
}

/** What made one run, beside it. A real provider's run needs no mark. @param {string | undefined} origin */
export function originMark(origin) {
  return origin === "synthetic" ? "Historical stand-in run: no model was called, figures made up"
    : origin === "unresolved" ? "Not classified: its connection is on no record"
      : origin === "real" ? null : "Not classified";
}

/** @param {number} n @param {string} word */
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** @param {Record<string, unknown>} draft */
const opened = (draft) => /** @type {Set<string>} */ (draft.open ?? (draft.open = new Set()));

/** @typedef {{ id?: string, name: string, providerId: string, modelId: string, effort: string, tools: string[], nativeTools?: string[], permissionMode?: string, acceptCharges?: boolean, limits?: Record<string, number>, use?: "reads" | "builds" | "own", typed?: boolean }} Form */

/** The form filled with what a connection of the owner's is. @param {ConnectionModel} c @returns {Form} */
function formOf(c) {
  return {
    id: c.id, name: c.name, /** @type {"own"} */ use: "own", providerId: c.values.transport === "synthetic" ? "nexus-standin" : c.values.adapterId, modelId: c.values.model, effort: c.values.effort ?? "", tools: [...c.values.tools],
    ...(c.values.execution === "native" ? { nativeTools: [...(c.values.nativeTools ?? [])], permissionMode: c.values.permissionMode ?? "dontAsk" } : {}),
    ...(c.values.limits ? { limits: c.values.limits } : {}),
  };
}

/**
 * Why a run did not complete, in plain words, and what the owner can do about it (NEXUS-15). The run's own reason is shown under it: it names
 * the tool, the version or the limit. A code this table does not know is said to be one, not guessed at.
 * @param {string} code @returns {{ what: string, todo: string }}
 */
export function runWords(code) {
  /** @type {Record<string, [string, string]>} */
  const WORDS = {
    CANCELLED: ["You stopped this run.", "Nothing. Continue the assignment when you want the step to run again."],
    TIMEOUT: ["The run took longer than a step may take, and was ended.", "Run the step again. If it happens every time, raise the step's time limit in the project's settings, or give the step less to do."],
    NOT_READY: ["The connection was not ready, so nothing was started.", "Open the connection: it lists what is missing and who can do it."],
    LIVE_NOT_AUTHORISED: ["This connection does not have your consent to run as it is now, so nothing was started.", "Give your consent on the connection (it may have run out, been used up, or the connection was changed), then run the step again."],
    APPROVAL_EXPIRED: ["Your consent ran out while the run was going, and the run was ended.", "Give your consent again, for longer, then run the step again."],
    START_REFUSED: ["The provider's program could not be started. Nothing ran and nothing was used.", "Read the detail below. Usually the program is not installed, is not on the PATH, or NEXUS was started as administrator."],
    PROVIDER_BLOCKED: ["The provider would not go on until you do something: usually a usage limit was reached, or you are not signed in.", "Open the provider's own program, sign in or wait for your allowance to renew, then run the step again."],
    PROVIDER_FAILED: ["The provider's program reported a failure.", "Run the step again. If it fails the same way, read the detail below; the problem is on the provider's side or in what was asked."],
    PROTOCOL: ["NEXUS could not understand what the provider's program sent, and ended the run.", "Run the step again. If it repeats after the program updated itself, the update changed how it reports: tell whoever maintains NEXUS."],
    RUNTIME_MISMATCH: ["The provider's program is a version this connection cannot simply take up (an older one, or a new major version).", "Save the connection again and give your consent again: that takes up the installed version."],
    MODEL_MISMATCH: ["The provider answered with another model than the one this connection names, and the run was ended.", "Choose a model your account has, or the provider's alias for the current one, save the connection and give your consent again."],
    BILLING_SOURCE: ["The provider would have been paid from a source you did not allow for this connection, so the run was ended.", "Check how you are signed in to the provider (a plan or a key). Sign in the way you meant, or make a connection for the way you are signed in."],
    UNMEDIATED_TOOL: ["The provider used, or was set up with, something you did not approve for this connection. The run was ended; what was already done is not undone.", "Look at what it was in the detail below. Add it to the connection if you want to allow it, or check the project for changes you did not expect."],
    TOOL_NOT_ALLOWED: ["The provider was given, or asked for, a tool this connection does not offer.", "Add the tool to the connection if the role needs it, save and give your consent again."],
    UNEXPLAINED_CALL: ["NEXUS received tool requests the model did not report making, and did not take the result.", "Run the step again. If it repeats, do not use this connection and tell whoever maintains NEXUS."],
    BUDGET_EXCEEDED: ["The run reached a limit you set for this connection (tokens or cost), and was ended.", "Raise the limit on the connection if you want it to do more, then run the step again."],
    USAGE_UNREPORTED: ["The provider did not say what the run used, so a limit you set could not be checked.", "Remove the cost limit from this connection (this provider reports tokens only), or use a provider that reports cost."],
    CALL_LIMIT: ["The model asked for more tool calls than one run may make.", "Run the step again, or give the step less to do."],
    RECORDING_FAILED: ["NEXUS could not write its record, so it did not let the run go on.", "Check that the disk has space and the data folder can be written, then run the step again."],
    ADAPTER_MISMATCH: ["The connection names a provider NEXUS did not start it with.", "Save the connection again and give your consent again."],
  };
  const w = WORDS[code];
  return w ? { what: w[0], todo: w[1] } : { what: "The run did not complete.", todo: "Read the detail below." };
}

/**
 * The consent that holds, in a sentence. @param {{ runsLeft: number | null, expiresAt: string } | null} consent @param {string} approvedUntil @param {string} cost
 */
export function consentLine(consent, approvedUntil, cost) {
  const end = consent?.expiresAt ?? approvedUntil;
  const until = end === "until-revoked" ? "until you take it back or change the connection" : `until ${end.replace("T", " ").slice(0, 16)} UTC`;
  const runs = consent && consent.runsLeft !== null ? `: ${consent.runsLeft} ${consent.runsLeft === 1 ? "run" : "runs"} left` : "";
  return `You consented to this connection as it is now${runs}, ${until}.${cost ? ` Cost limit: ${cost}.` : ""}`;
}

/** What a connection may do, value by value, as it is approved. @param {ConnectionModel} c */
function valueRows(c) {
  const v = c.values;
  return /** @type {Array<[string, string]>} */ ([
    ["Adapter", v.adapterId], ["Transport", v.transport], ["Model", v.model], ["Program version", /^\d+(\.\d+)+$/.test(v.runtime) ? `${v.runtime} or a later update of the same major version. An update is checked at the start of every run and recorded with it` : v.runtime], ["Reasoning effort", v.effort ?? "not set"],
    ["Tools", v.tools.join(", ")], ...(v.execution === "native" ? [["Provider's own tools", (v.nativeTools ?? []).join(", ")], ["Tool rules", "A rule with a scope, such as Bash(npm test:*), is enforced by the provider. NEXUS checks and records the tool name only."]] : []), ["Billing", v.billingAllowed.join(", ")],
    ["Programs", v.programs === "synthetic-fixtures" ? "the stand-in project's own. On Windows the operating system holds their administrator rights, memory, processor and processes, and stops their writing except into folders marked low integrity; their reading of files and their network are restricted only from inside the program, not by the operating system" : v.programs],
    ["Isolation backend", v.isolationBackend ?? "none"],
    ["Network", v.providerEgress === "unrestricted-accepted" ? "not restricted by the operating system" : v.providerEgress],
    ["Limits of one run", v.limits ? JSON.stringify(v.limits) : "none"],
  ]);
}

/**
 * The screen, given how to ask this server for something (null when refused). What was asked for is kept in the dialog's
 * draft, so a redraw asks nothing again; `data` set to undefined asks once more.
 *
 * `view` says which of the two screens of operational use is drawn from that one reading (so both show the same connections and models):
 *  - "providers": the providers on this computer, the connections, the models, consent, and which connection each role uses;
 *  - "runs": what ran, what it used, what was asked and answered, costs, and what is known about each provider;
 *  - "role": one role of one project (the dialog's draft names both): its provider, model and reasoning effort, and its consent.
 *  - "consent": only the consent of the one connection the draft names (the setup wizard shows it in its own dialog).
 * Without it everything is on one screen, as the demonstration with the stand-in always had it.
 * @param {(path: string) => Promise<unknown>} get @param {"providers" | "runs" | "role" | "consent"} [view]
 * @returns {((ui: Ui) => Sheet) & { poll: (ui: { draft: Record<string, unknown>, projectId: string | null, redraw: () => void }) => Promise<boolean> }}
 */
export function providerRunsSheet(get, view) {
  /**
   * Looks again, quietly, for the page's regular update. Nothing on screen changes unless what was read differs from what is shown; then the
   * dialog is redrawn once. A reading the owner asked for meanwhile wins, and one in flight is not doubled.
   * @param {{ draft: Record<string, unknown>, projectId: string | null, redraw: () => void }} ui @returns {Promise<boolean>} whether it was redrawn
   */
  const poll = async (ui) => {
    const draft = ui.draft;
    if (draft.data === undefined || draft.loading || draft.looking || draft.polling) return false;
    const asked = draft.asked;
    const project = String(draft.project ?? ui.projectId ?? "");
    draft.polling = true;
    const data = await get(`/api/providers${project ? `?project=${encodeURIComponent(project)}` : ""}`).catch(() => null);
    draft.polling = false;
    if (!data || draft.asked !== asked || draft.loading || JSON.stringify(data) === JSON.stringify(draft.data)) return false;
    draft.data = data;
    ui.redraw();
    return true;
  };
  return Object.assign(build, { poll });
  /** @param {Ui} ui @returns {Sheet} */
  function build(ui) {
    const draft = ui.draft;
    const expert = /** @type {{ mode?: string } | null} */ (ui.preferences)?.mode === "expert";
    const shown = () => String(draft.project ?? ui.projectId ?? "");

    /** Only the newest reading counts: one asked for before a change is thrown away when it arrives. */
    const load = () => {
      const asked = Number(draft.asked ?? 0) + 1;
      draft.asked = asked;
      draft.loading = true;
      draft.failed = false;
      const project = shown();
      void get(`/api/providers${project ? `?project=${encodeURIComponent(project)}` : ""}`).catch(() => null).then((data) => {
        if (draft.asked !== asked) return;
        draft.loading = false;
        if (data) draft.data = data; else draft.failed = true;
        ui.redraw();
      });
    };
    const again = () => { draft.detail = undefined; load(); ui.redraw(); };
    /** One change, then what it left behind. What is on screen stays until then. @param {string} path @param {Record<string, unknown>} body @param {string} done */
    const change = (path, body, done) => { void ui.post(path, body, done).then(load); };
    /** @param {string} runId */
    const openRun = (runId) => {
      void get(`/api/provider-run?id=${encodeURIComponent(runId)}`).catch(() => null).then((detail) => { draft.detail = detail ?? undefined; ui.redraw(); });
    };

    const data = /** @type {ProvidersModel | undefined} */ (draft.data);
    const realConnections = new Set((data?.connections ?? []).filter((c) => !c.synthetic).map((c) => c.id));
    const role = /** @type {Role} */ (ROLES.find((r) => r === draft.role) ?? "architect");
    const title = view === "role" ? `${ROLE[role]} configuration` : view === "providers" ? "Providers" : view === "runs" || realConnections.size ? "Provider runs" : "Provider runs (synthetic stand-in)";
    const setup = view === "providers";
    /** One cost nobody reported, with what the owner says it was, first or in addition. @param {{ kind: string, ref: string, connectionId: string, at: string }} u @param {string} said */
    const costEntry = (u, /** @type {string} */ said) => {
      const field = (/** @type {string} */ label) => /** @type {HTMLInputElement} */ (el("input", { type: "text", label }));
      const name = `${u.kind} ${u.ref}`;
      const amount = field(`USD to add, ${name}`), evidence = field(`What the amount rests on, ${name}`), reason = field(`Why it is settled, ${name}`);
      return el("div", { class: "blk" },
        el("p", { text: `${u.kind === "run" ? "Run" : "Check"} ${u.ref} on ${u.connectionId}, ${stamp(u.at)}: ${said}.` }),
        amount, evidence, reason,
        actions(button("Record what it cost", () => {
          const usd = amount.value.trim() === "" ? NaN : Number(amount.value);
          change("/api/provider-cost-reconcile", { kind: u.kind, ref: u.ref, additionalUsd: Number.isFinite(usd) ? usd : null, evidence: evidence.value, reason: reason.value }, "Recorded.");
        }, "quiet-button", false, `Record what ${name} cost`)));
    };
    if (!data) {
      if (!draft.failed && !draft.loading) load();
      return {
        title,
        body: draft.failed ? [quiet("The provider record could not be read."), actions(button("Try again", again))] : [quiet("Reading the provider record...")],
      };
    }

    /** @param {string} text @param {boolean} on @param {() => void} pick */
    const choice = (text, on, pick) => {
      const b = button(text, () => { pick(); ui.redraw(); }, "quiet-button");
      b.setAttribute("aria-pressed", String(on));
      return b;
    };

    /**
     * The owner's consent (NEXUS-15): one act. What the connection may do and what it does not protect is shown; the owner accepts it, says for how
     * many runs and how long, and can take it back at any time. An optional live check, one real call that uses one run of the consent, is offered in Expert mode only: nothing requires it.
     * @param {ConnectionModel} c
     */
    /** The provider a connection is of. @param {ConnectionModel} c */
    const providerOf = (c) => data.catalogue.providers.find((p) => p.adapterId === c.values.adapterId);
    /** @param {ConnectionModel} c */
    const noteOf = (c) => providerOf(c)?.standardNote ?? [];
    /** @param {ConnectionModel} c */
    const approval = (c) => {
      const live = c.values.transport === "live";
      const check = () => button(checkLabel(c) ?? (checkOf(c).acceptCharges ? "Run the check (may be charged)" : "Run the check"), () => change("/api/provider-check", checkOf(c), "Checked."), "", false, "Run the check");
      const limits = c.values.limits ?? {};
      const cost = [limits.maxCostUsdEstimate !== undefined ? `USD ${limits.maxCostUsdEstimate} for one run` : null, limits.maxTotalCostUsdEstimate !== undefined ? `USD ${limits.maxTotalCostUsdEstimate} in all` : null].filter(Boolean).join(", ");
      if (c.approval && (!live || c.consent?.holds)) {
        return [
          el("p", { text: consentLine(live ? c.consent ?? null : null, c.approval.expiresAt, cost) }),
          actions(button("Take back consent", () => change("/api/provider-consent-withdraw", { id: c.id }, "Consent taken back. Anything running on this connection, a run or a check, was told to stop; its own record says how it ended."), "", false, `Take back consent for ${c.name}`),
            !live || expert ? check() : null),
        ];
      }
      const native = c.values.execution === "native";
      /** @type {{ accepted: boolean }} */
      const given = /** @type {never} */ (draft[`consent-${c.id}`] ?? (draft[`consent-${c.id}`] = { accepted: false }));
      const risks = native ? [el("div", { class: "blk standard-risks" },
        el("p", { class: "warn", text: data.standardMode.title }),
        el("ul", { class: "plain" }, ...data.standardMode.limitations.map((t) => el("li", { text: t }))),
        quiet("What is recommended:"),
        el("ul", { class: "plain" }, ...data.standardMode.recommendations.map((t) => el("li", { text: t }))),
        quiet(data.standardMode.outOfScope.join(" ")),
        // What the shared text does not say of this provider (Codex asks nobody: none of its prompts is in force).
        ...(noteOf(c).length ? [el("p", { class: "warn", text: `For ${providerOf(c)?.name ?? "this provider"}, differently from the text above:` }), el("ul", { class: "plain provider-note" }, ...noteOf(c).map((t) => el("li", { text: t })))] : []),
        actions(choice(data.standardMode.phrase, given.accepted, () => { given.accepted = !given.accepted; })))] : [];
      // While something runs on the connection it can be stopped from here, also when that operation used the last run of the consent (NEXUS-15C, F3).
      const busy = c.inFlight > 0 ? [el("div", { class: "blk in-flight" },
        el("p", { class: "warn", text: `${c.inFlight === 1 ? "A run or a check is" : `${c.inFlight} runs or checks are`} in progress on this connection.${live && c.consent && c.consent.runsLeft === 0 ? " It used the last run of your consent." : ""} Taking the consent back tells it to stop.` }),
        actions(button("Take back consent", () => change("/api/provider-consent-withdraw", { id: c.id }, "Consent taken back. Anything running on this connection, a run or a check, was told to stop; its own record says how it ended."), "", false, `Take back consent for ${c.name}`)))] : [];
      const stale = c.consent && !c.consent.holds ? [quiet(c.consent.runsLeft !== 0 ? "An earlier consent no longer holds: the connection was changed, or its time ran out." : "The runs of your earlier consent are used up.")] : [];
      const SHORT = ["Model", "Provider's own tools", "Billing", "Network", "Limits of one run"];
      const what = el("ul", { class: "plain" }, c.values.tools.length ? el("li", { text: `Tools it may ask NEXUS for: ${c.values.tools.join(", ")}` }) : null,
        ...valueRows(c).filter(([k]) => k !== "Tools" && (expert || SHORT.includes(k))).map(([k, v]) => el("li", { text: `${k}: ${v}` })));
      return [...busy, ...stale, quiet("What you consent to:"), what, ...risks,
        quiet(`${live ? (native ? "A run starts the provider's own program, signed in as you. " : "A run asks the model for real. ") : ""}${cost ? `Cost limit: ${cost}.` : live ? "No cost limit is set for this connection: set one under Change if you want one." : ""} It holds for the connection exactly as it is now, also after NEXUS restarts, until you take it back or change the connection. It sets no number of runs: the project's run limits still apply.`),
        actions(button("Give consent", () => change("/api/provider-consent", { id: c.id,
          ...(native ? { acknowledgement: { disclosure: data.standardMode.digest, phrase: given.accepted ? data.standardMode.phrase : "" } } : {}) }, "Consent recorded."), "primary", native && !given.accepted, `Give consent for ${c.name}`),
          !live ? check() : null)];
    };

    if (view === "consent") {
      const one = data.connections.find((c) => c.id === draft.connection);
      return { title, body: one ? approval(one) : [quiet("That connection is no longer there.")] };
    }

    /** @param {ConnectionModel} c */
    const connection = (c) => {
      const unmet = c.readiness.steps.filter((s) => !s.passed);
      // All that is missing is the owner's own consent, which is asked for right below: said once, not gate by gate.
      const onlyConsent = !expert && unmet.length > 0 && unmet.every((s) => s.gate === "owner-approval" || s.gate === "live-authorisation");
      /** What a role may use, in a line. Standard Mode: the provider's own tools the role keeps. @param {ConnectionModel["compatibility"][number]} r */
      const may = (r) => {
        const own = c.values.nativeTools ?? [];
        const kept = c.values.execution !== "native" ? r.tools : r.role === "implementer" ? own : own.filter((t) => ["Read", "Glob", "Grep", "LS", "NotebookRead"].includes(t.replace(/\(.*$/s, "")));
        const said = !r.usable ? `not usable: ${r.problems.join("; ")}` : kept.length ? kept.join(", ") : "nothing";
        return `${ROLE[r.role]}: ${said}${expert ? r.notes.map((line) => `; ${line}`).join("") : ""}`;
      };
      return el("section", { class: "provider standin-connection" },
        el("header", null, el("strong", { text: c.name }), c.synthetic ? chip("SYNTHETIC", "warn") : null, chip(c.readiness.status, c.readiness.ready ? "ok" : "warn")),
        quiet(c.about),
        c.usedBy.length ? quiet(`Used by: ${c.usedBy.map((u) => `${ROLE[u.role]} of ${u.project}`).join(", ")}. A change here applies to each of them.`) : null,
        c.acknowledgement.status === "not-applicable" ? null : el("p", { class: c.acknowledgement.status === "accepted" ? "" : "warn", text: `Standard Mode risks: ${c.acknowledgement.text}` }),
        el("p", { text: onlyConsent ? "All it needs is your consent, below." : c.readiness.summary }),
        el("h4", { text: "What each role could use of it" }),
        el("ul", null, ...c.compatibility.map((r) => el("li", { text: may(r) }))),
        c.values.execution === "native" && !expert ? quiet(c.values.adapterId === "codex" ? "Codex does the work itself and asks nobody; its own sandbox decides what is refused. NEXUS records what Codex reports and does not confine it." : "The provider's own program does the work with these tools of its own, under its own permission rules. NEXUS records what it reports and does not confine it.") : null,
        quiet(c.usage.runs === 0 ? "Not used by any run yet." : `Used by ${count(c.usage.runs, "run")} so far: ${tokensLine(c.usage)}, reported cost USD ${c.usage.reportedCostUsd}${c.usage.unreported ? `; ${count(c.usage.unreported, "run")} reported no usage` : ""}${c.usage.unknownCost ? `; the cost of ${count(c.usage.unknownCost, "run")} is not known in full` : ""}.`),
        c.editable ? actions(
          button("Change", () => { draft.form = formOf(c); opened(draft).add("make-connection"); ui.redraw(); }, "quiet-button", false, `Change ${c.name}`),
          button("Remove", () => change("/api/provider-connection-remove", { id: c.id }, "Connection removed."), "quiet-button", false, `Remove ${c.name}`)) : null,
        unmet.length === 0 || onlyConsent ? null : el("div", null,
          el("h4", { text: "What is missing" }),
          ...unmet.map((s) => el("div", { class: "blk" }, el("strong", { text: s.title }), el("p", { text: s.detail }),
            el("p", { text: `What to do: ${s.next ?? ""}` }), quiet(`Who: ${WHO[s.who ?? ""] ?? "nobody"}`)))),
        c.readiness.ready || onlyConsent ? null : el("h4", { text: "What you can still do" }),
        c.readiness.ready || onlyConsent ? null : el("ul", null, ...c.usable.map((line) => el("li", { text: line }))),
        ...approval(c),
        setup && /** @type {Form | undefined} */ (draft.form)?.id === c.id ? editor() : null,
        expert ? details(opened(draft), `checks-${c.id}`, "Every check",
          table(`Checks of ${c.name}`, ["Check", "Result", "Found"], c.readiness.steps.map((s) => [s.title, s.passed ? "met" : "not met", s.detail]))) : null,
        expert ? el("div", null,
          facts([...valueRows(c), ["Configuration", c.configuration]]),
          c.approvals.length ? table(`Approvals of ${c.name}`, ["Approval", "Given", "Ends", "Assurance", "Taken back"],
            c.approvals.map((a) => [a.id, stamp(a.approvedAt), a.expiresAt === "until-revoked" ? "When taken back" : stamp(a.expiresAt), a.assurance, a.revoked ? "yes" : "no"])) : quiet("Never approved."),
          c.decisions.length ? table(`Decisions about ${c.name}`, ["At", "Action", "Outcome", "Refusal"], c.decisions.map((d) => [stamp(d.at), d.action, d.outcome, d.code])) : null) : null);
    };

    /** The form as it stands; a new one starts with the first provider that can be used and a model that costs nothing, set up to read. */
    // On the Providers screen a connection is made of a real provider only, in Expert mode too.
    const usable = () => data.catalogue.providers.filter((p) => p.unavailable === null && (!setup || p.kind !== "standin"));
    /** @param {Form} f @param {"reads" | "builds"} use */
    const applyUse = (f, use) => {
      const d = data.catalogue.uses[f.providerId]?.[use];
      f.use = use;
      if (!d) return;
      f.tools = [...d.tools];
      f.nativeTools = d.nativeTools ? [...d.nativeTools] : undefined;
      f.permissionMode = d.permissionMode;
    };
    /** @param {Form} f @param {string} providerId */
    const applyProvider = (f, providerId) => {
      f.providerId = providerId;
      f.modelId = (data.catalogue.models.find((m) => m.providerId === providerId && !m.chargeable) ?? data.catalogue.models.find((m) => m.providerId === providerId))?.id ?? "";
      f.effort = "";
      f.acceptCharges = false;
      f.typed = false;
      applyUse(f, f.use === "builds" ? "builds" : "reads");
    };
    const form = () => {
      if (!draft.form) {
        /** @type {Form} */
        const f = { name: "", providerId: "nexus-standin", modelId: "", effort: "", tools: [] };
        applyProvider(f, ((setup ? usable().find((p) => p.kind !== "standin" && p.state === "available") : undefined) ?? usable().find((p) => p.id === "nexus-standin") ?? usable()[0])?.id ?? "nexus-standin");
        draft.form = f;
      }
      return /** @type {Form} */ (draft.form);
    };
    /** What NEXUS found on this computer, provider by provider, and the button that looks again. */
    const STATE = /** @type {Record<string, [string, string]>} */ ({ available: ["Available", "ok"], disconnected: ["Disconnected", "bad"], unavailable: ["Unavailable", ""], "not-implemented": ["Not implemented", ""] });
    /** @param {string} state */
    const stateChip = (state) => chip(STATE[state]?.[0] ?? state, STATE[state]?.[1] ?? "");
    const found = () => {
      const live = data.catalogue.providers.filter((p) => p.kind !== "standin");
      if (live.length === 0) return null;
      return el("div", { class: "blk providers-found" },
        el("p", { class: "field-label", text: "Providers on this computer" }),
        el("ul", { class: "plain provider-states" },
          ...live.map((p) => el("li", null, stateChip(p.state), el("strong", { text: ` ${p.name}` }), ` ${p.stateDetail}`)),
          ...(setup ? data.catalogue.notImplemented.map((name) => el("li", null, stateChip("not-implemented"), el("strong", { text: ` ${name}` }), " NEXUS does not have it yet. It cannot be connected or chosen.")) : [])),
        setup ? quiet("Available: found here and ready to be used. Disconnected: it is here, or you have a connection to it, and it cannot be used as it is. Unavailable: not found here. Not implemented: planned, not built.") : null,
        ...(setup ? live.filter((p) => p.program).map((p) => location(p.id, p.name, p.program?.location ?? "")) : []),
        quiet("Looking asks Claude Code for its version, Codex for its version and how it is signed in, and Ollama for its version and models. Claude Code's sign-in is not checked. It calls no model and costs nothing."),
        actions(button(draft.looking ? "Looking…" : "Look for providers", () => {
          draft.looking = true;
          ui.redraw();
          void ui.post("/api/provider-discover", {}, "Looked for providers.").finally(() => { draft.looking = false; load(); });
        }, "", draft.looking === true)));
    };
    /** Where a provider's program is, when the owner would rather say than have NEXUS look. @param {string} id @param {string} name @param {string} now */
    const location = (id, name, now) => {
      const box = /** @type {HTMLInputElement} */ (el("input", { type: "text", label: `Program file of ${name}` }));
      box.setAttribute("autocomplete", "off");
      box.setAttribute("placeholder", "Leave empty and NEXUS looks for it");
      box.value = String(draft[`path-${id}`] ?? now);
      box.addEventListener("input", () => { draft[`path-${id}`] = box.value; });
      return details(opened(draft), `location-${id}`, `${name}: program location (optional)${now ? `, set to ${now}` : ""}`,
        quiet("The full path of the program file. NEXUS looks on the PATH and in the vendor's own install folder by itself. Changing this takes back your consent to this provider's connections."),
        box,
        actions(button("Save the location", () => void ui.post("/api/provider-program-location", { providerId: id, path: box.value.trim() }, "Program location saved. Press Look for providers.")
          .then((saved) => { if (saved) delete draft[`path-${id}`]; load(); }), "quiet-button", false, `Save the program location of ${name}`)));
    };
    const editor = () => {
      const f = form();
      const name = /** @type {HTMLInputElement} */ (el("input", { type: "text", label: "Name of the connection" }));
      name.setAttribute("maxlength", "60");
      name.setAttribute("autocomplete", "off");
      name.value = f.name;
      name.addEventListener("input", () => { f.name = name.value; });
      const provider = data.catalogue.providers.find((p) => p.id === f.providerId);
      const models = data.catalogue.models.filter((m) => m.providerId === f.providerId);
      const listed = models.find((m) => m.id === f.modelId);
      // A model typed by hand takes what the provider says any model of it takes.
      const model = listed ?? (provider?.anyModel && f.modelId ? { id: f.modelId, name: f.modelId, efforts: provider.efforts, chargeable: provider.kind === "native", billing: "" } : undefined);
      const saved = data.connections.find((c) => c.id === f.id)?.values;
      const native = provider?.kind === "native";
      /** The provider's own tools, one rule per line or separated by commas; a comma inside a scope is kept. */
      const rulesOf = (/** @type {string} */ text) => text.split(/\r?\n|,(?![^()]*\))/).map((t) => t.trim()).filter(Boolean);
      const rules = /** @type {HTMLTextAreaElement} */ (el("textarea", { label: "The provider's own tools, one rule per line" }));
      rules.setAttribute("rows", "4");
      rules.setAttribute("placeholder", "Read\nEdit\nBash(npm test:*)");
      rules.value = (f.nativeTools ?? []).join("\n");
      rules.addEventListener("input", () => { f.nativeTools = rulesOf(rules.value); f.use = "own"; });
      const typed = /** @type {HTMLInputElement} */ (el("input", { type: "text", label: "Another model, by the provider's own name for it" }));
      typed.setAttribute("maxlength", "100");
      typed.setAttribute("autocomplete", "off");
      typed.value = f.typed ? f.modelId : "";
      typed.addEventListener("input", () => { f.typed = typed.value.trim() !== ""; if (f.typed) f.modelId = typed.value.trim(); });
      const save = () => void ui.post("/api/provider-connection-save", {
        ...(f.id ? { id: f.id } : {}), name: f.name, providerId: f.providerId, modelId: f.modelId, ...(f.typed ? { customModel: true } : {}),
        ...(f.effort ? { effort: f.effort } : {}), ...(f.limits ? { limits: f.limits } : {}), tools: data.catalogue.tools.filter((tool) => f.tools.includes(tool)),
        ...(f.nativeTools ? { nativeTools: f.nativeTools, permissionMode: f.permissionMode ?? "dontAsk" } : {}),
        ...(f.acceptCharges ? { acceptCharges: true } : {}),
      }, "Connection saved. Give your consent on it, then set a role to it.").then((saved) => { if (saved) draft.form = undefined; load(); });
      const use = data.catalogue.uses[f.providerId];
      const modes = provider?.permissionModes ?? ["dontAsk", "plan", "default"];
      return details(opened(draft), "make-connection", f.id ? "Change a connection of yours" : "Make a connection of your own",
        quiet("A connection is one provider, one model and what it may do. Make one for each role that should differ. A change takes back the consent given before."),
        setup ? null : found(),
        el("div", { class: "field" }, el("span", { class: "field-label", text: "Name" }), name),
        usable().length > 1 || setup ? el("div", { class: "field" }, el("span", { class: "field-label", text: "Provider" }),
          usable().length === 0 ? quiet("No provider was found on this computer. Install one and sign in to it in its own program, then press Look for providers.") : null,
          actions(...usable().map((p) => choice(`Provider: ${p.name}`, f.providerId === p.id, () => { if (f.providerId !== p.id) applyProvider(f, p.id); })))) : null,
        el("div", { class: "field" }, el("span", { class: "field-label", text: "Model" }),
          // Three kinds, told apart (NEXUS-15C): what the provider listed here, what the vendor's documentation names, and what you type yourself.
          ...[["discovered", "Found: the provider listed these on this computer."], ["documented", provider?.kind === "standin" ? "" : "Suggested: names from the vendor's documentation. NEXUS has not seen that your account offers them; the first run shows it."]].flatMap(([source, says]) => {
            const of = models.filter((m) => m.source === source);
            return of.length === 0 ? [] : [says ? quiet(says) : null, actions(...of.map((m) => choice(`Model: ${m.name}`, !f.typed && f.modelId === m.id, () => { f.modelId = m.id; f.typed = false; if (f.effort !== "automatic" && !m.efforts.includes(f.effort)) f.effort = ""; })))];
          }),
          provider?.modelListing === "none-documented" ? quiet(`${provider.name} has no documented way to list the models of your account, so none is found here.`) : null,
          models.length ? null
            : quiet(provider?.kind === "mediated" ? "This provider has no models yet. Get one (for Ollama: ollama pull <model>), then press Look for providers." : "No model is listed for this provider."),
          expert && provider?.anyModel ? el("div", null, quiet("Expert: a model typed by hand, by the provider's own name for it. Unverified: NEXUS does not know it, and the run says whether the provider does."), typed) : null),
        model && model.efforts.length ? el("div", { class: "field" }, el("span", { class: "field-label", text: "Reasoning" }),
          // Saying nothing about a connection that exists keeps what it has; only a choice made here changes it.
          actions(f.id && saved?.effort === undefined ? choice("Reasoning: as saved, none", f.effort === "", () => { f.effort = ""; }) : null,
            choice("Reasoning: automatic", f.effort === "automatic" || (!f.id && f.effort === ""), () => { f.effort = "automatic"; }), ...model.efforts.map((e) => choice(`Reasoning: ${e}`, f.effort === e, () => { f.effort = e; }))),
          quiet("Automatic: NEXUS picks the least that suits each step, within the limits in the project's settings. Not every model takes every setting; the provider uses the nearest it has.")) : null,
        use ? el("div", { class: "field" }, el("span", { class: "field-label", text: "What it is for" }),
          actions(choice("For reading: an Architect or a Reviewer", f.use === "reads", () => applyUse(f, "reads")),
            choice("For building: an Implementer", f.use === "builds", () => applyUse(f, "builds"))),
          quiet(f.use === "reads" || f.use === "builds" ? use[f.use].says : "Set by hand below.")) : null,
        model && model.chargeable ? el("div", { class: "field" }, quiet(native ? "This model is used through your own sign-in to the provider: it uses your plan's allowance. API-key authentication is refused: a Claude Code run that reports it is stopped, though a request already sent by then could be charged, and Codex signed in with a key is not started." : "This model does not run on this computer: using it is charged to your account with the provider."),
          actions(choice("I accept that it uses my subscription's allowance", f.acceptCharges === true, () => { f.acceptCharges = !f.acceptCharges; }))) : null,
        !expert ? null : el("div", { class: "field" }, el("span", { class: "field-label", text: "Expert: tools it may ask NEXUS for" }),
          actions(...data.catalogue.tools.map((tool) => choice(`Tool: ${tool}`, f.tools.includes(tool),
            () => { f.use = "own"; f.tools = f.tools.includes(tool) ? f.tools.filter((x) => x !== tool) : [...f.tools, tool]; })))),
        !expert || provider?.kind === "mediated" ? null : el("div", { class: "field" }, el("span", { class: "field-label", text: "Expert: provider's own tools (Standard Mode)" }),
          actions(choice("Standard Mode: the provider's own tools", f.nativeTools !== undefined, () => { f.use = "own"; f.nativeTools = f.nativeTools === undefined ? [] : undefined; }))),
        !expert || f.nativeTools === undefined ? null : el("div", { class: "field" }, el("span", { class: "field-label", text: "Permission mode" }),
          actions(...modes.map((m) => choice(`Permission mode: ${m}`, (f.permissionMode ?? "dontAsk") === m, () => { f.use = "own"; f.permissionMode = m; }))),
          quiet("dontAsk: the provider denies whatever your rules do not allow. plan: it only plans. default: the provider asks you, here in NEXUS, before a step your rules do not already allow; you have 45 seconds for each request, and no answer is a refusal. The program must report exactly this mode when it starts.")),
        !expert || f.nativeTools === undefined ? null : el("div", { class: "field" },
          quiet(provider?.id === "codex" ? "Codex does the work with its own tools and asks nobody: none of its permission prompts is in force. Its own sandbox, which NEXUS selects at launch, decides what is refused. NEXUS does not confine it. The rules here say what NEXUS accepts that it did: ReadOnlyCommand (a command in the read-only sandbox), Command, Edit, WebSearch, Mcp."
            : "The provider's program does the work with its own tools, under its own permission prompts. NEXUS does not confine it, and a rule's scope, such as Bash(npm test:*), is enforced by the provider, not by NEXUS. You read the risks and accept them when you give your consent."),
          rules),
        provider && f.modelId ? quiet(`To be saved: ${provider.name}, model ${f.modelId}${model && model.efforts.length ? `, reasoning ${f.effort || (f.id ? "as saved" : "automatic")}` : ""}.`) : null,
        actions(button("Save the connection", save, "primary"),
          button("Clear", () => { draft.form = undefined; ui.redraw(); }, "quiet-button")),
        ...data.catalogue.providers.filter((p) => p.unavailable !== null).map((p) => quiet(`${p.name}: ${p.unavailable}`)));
    };

    /** @param {ProjectModel | null} p */
    const roles = (p) => {
      const example = button("Create the stand-in's example project", () => {
        void ui.post("/api/project-create", { name: data.example.name, requirements: data.example.requirements.join("\n"), workspace: "new" }, "Example project created.")
          .then((made) => {
            if (typeof made?.projectId === "string") draft.project = made.projectId;
            load();
          });
      });
      const about = quiet("The stand-in only knows its example, a greet() function. On any other project it writes that function and reports results it cannot know.");
      // Operational use: real connections only. A scripted stand-in is never a choice for a role there, whatever the server sends.
      const offered = data.operational ? data.connections.filter((c) => !c.synthetic) : data.connections;
      /** @param {ConnectionModel} c */
      const called = (c) => c.name;
      if (!p) return data.operational ? [quiet("No project is selected. Select a project to choose which connection each of its roles uses.")] : [quiet("No project is selected."), about, actions(example)];
      const unset = data.operational ? ROLES.filter((role) => p.roles[role] === null) : [];
      return [
        el("p", null, "Project: ", el("strong", { text: p.name })),
        p.workspace ? null : el("p", { class: "warn", text: "A provider run needs a workspace, and this project has none. Make the example project, or give this one a workspace in its settings." }),
        ...ROLES.map((role) => {
          const chosen = p.roles[role];
          /** @param {string | null} id @param {string} text @param {string} label */
          const choose = (id, text, label) => {
            const b = button(text, () => change("/api/provider-role", { projectId: p.id, role, connectionId: id }, `${ROLE[role]} updated.`), "quiet-button", id !== null && !p.workspace, label);
            b.setAttribute("aria-pressed", String(chosen === id));
            return b;
          };
          return el("div", { class: "field" }, el("span", { class: "field-label", text: ROLE[role] }),
            actions(choose(null, data.operational ? "Not configured" : "No connection", `${ROLE[role]}: use no connection`),
              ...offered.map((c) => choose(c.id, called(c), `${ROLE[role]}: use ${c.name}`))),
            p.lostRoles?.[role] ? el("p", { class: "warn", text: p.standInRoles?.includes(role) ? `The ${ROLE[role]} was set to a scripted stand-in, which NEXUS no longer runs. Choose a provider connection. Nothing runs for this role until you do.` : `The connection the ${ROLE[role]} used was removed. Choose another. Nothing runs for this role until you do.` })
              : data.operational && chosen === null ? el("p", { class: "warn", text: `Choose a connection for the ${ROLE[role]}. Nothing runs for this role until you do.` }) : null);
        }),
        ...(data.operational
          ? [quiet(unset.length ? "An assignment of this project does not start while a role has no connection: NEXUS asks you to choose one. A role with no connection runs nothing, and no script plays it." : "Every role has a connection. Each runs through the one chosen here, on the model that connection names.")]
          : [quiet("A role with a connection runs through it, whatever its team or execution adapter says. A role without one runs as before."), about, actions(example)]),
      ];
    };

    /** Direct role configuration: one role of one project. Nothing but the role's own is changed from here. */
    const roleView = () => {
      const project = data.project;
      if (!project) return { title, body: [quiet("No project is selected. Select a project, then open the role again."), actions(button("Cancel", () => ui.close()))] };
      const current = data.connections.find((c) => c.id === project.roles[role]) ?? null;
      // The stand-in is a choice in the test environment only.
      const providers = data.catalogue.providers.filter((p) => !data.operational || p.kind !== "standin");
      const currentProvider = current ? providers.find((p) => p.adapterId === current.values.adapterId) : undefined;
      const modelsOf = (/** @type {string} */ id) => data.catalogue.models.filter((m) => m.providerId === id);
      const first = (/** @type {string} */ id) => (modelsOf(id).find((m) => !m.chargeable) ?? modelsOf(id)[0]);

      /** @param {boolean} [now] redraw at once: not while this is being drawn */
      const look = (now = true) => {
        draft.looking = true;
        if (now) ui.redraw();
        void ui.post("/api/provider-discover", {}, "Looked for providers.").finally(() => { draft.looking = false; load(); });
      };
      // Not looked for since NEXUS first ran: it is done here, once, so that nothing has to be opened elsewhere first. No model is called.
      if (data.operational && !draft.lookedOnce && providers.every((p) => p.found === null)) { draft.lookedOnce = true; look(false); }

      if (!draft.choice) {
        const provider = currentProvider ?? providers.find((p) => p.state === "available" && p.unavailable === null) ?? providers.find((p) => p.unavailable === null) ?? providers[0];
        const model = current && currentProvider ? current.values.model : provider ? first(provider.id)?.id ?? "" : "";
        draft.choice = { providerId: provider?.id ?? "", modelId: model, effort: current && currentProvider ? current.values.effort ?? "" : "automatic", typed: false, accept: false };
      }
      const chosen = /** @type {{ providerId: string, modelId: string, effort: string, typed: boolean, accept: boolean }} */ (draft.choice);
      const provider = providers.find((p) => p.id === chosen.providerId);
      const listed = modelsOf(chosen.providerId).find((m) => m.id === chosen.modelId);
      const model = listed ?? (provider?.anyModel && chosen.modelId ? { id: chosen.modelId, name: chosen.modelId, efforts: provider.efforts, chargeable: provider.kind === "native", source: "manual" } : undefined);
      const named = (/** @type {{ id: string, name: string }} */ m) => (m.name === m.id || m.name.startsWith(`${m.id} `) ? m.name : `${m.name} \u00b7 ${m.id}`);
      const SOURCE = /** @type {Record<string, string>} */ ({ discovered: "found on this computer", documented: "suggested, not verified for your account", manual: "typed, unverified" });
      const effort = model && model.efforts.length ? chosen.effort || "automatic" : "";
      const unchanged = !!current && current.values.adapterId === provider?.adapterId && current.values.model === chosen.modelId && (current.values.effort ?? "") === effort;
      const pick = (/** @type {Partial<typeof chosen>} */ next) => { Object.assign(chosen, next); ui.redraw(); };
      /** @param {string} id */
      const effortFor = (id) => { const m = modelsOf(chosen.providerId).find((x) => x.id === id); return m && !m.efforts.includes(chosen.effort) ? "automatic" : chosen.effort || "automatic"; };

      const typed = /** @type {HTMLInputElement} */ (el("input", { type: "text", label: "Another model, by the provider's own name for it" }));
      typed.setAttribute("maxlength", "100");
      typed.setAttribute("autocomplete", "off");
      typed.value = chosen.typed ? chosen.modelId : "";
      typed.addEventListener("input", () => { if (typed.value.trim() !== "") { chosen.typed = true; chosen.modelId = typed.value.trim(); } });
      typed.addEventListener("change", () => ui.redraw());

      const save = () => void ui.post("/api/provider-role-configure", {
        projectId: project.id, role, providerId: chosen.providerId, modelId: chosen.modelId, ...(effort ? { effort } : {}),
        ...(chosen.typed ? { customModel: true } : {}), ...(chosen.accept ? { acceptCharges: true } : {}),
      }, `${ROLE[role]} saved.`).then((saved) => { if (saved) draft.choice = undefined; load(); });

      const options = modelsOf(chosen.providerId).map((m) => ({ value: m.id, label: named(m), note: provider?.kind === "standin" ? undefined : SOURCE[m.source] }));
      if (!listed && chosen.modelId) options.push({ value: chosen.modelId, label: chosen.modelId, note: SOURCE.manual });
      const lost = project.lostRoles?.[role];
      const was = current ? modelsOf(currentProvider?.id ?? "").find((m) => m.id === current.values.model) : undefined;
      const missing = current ? current.readiness.steps.filter((s) => !s.passed && s.gate !== "owner-approval" && s.gate !== "live-authorisation") : [];

      return { title, body: [
        ...(draft.failed ? [el("p", { class: "warn", text: "The record could not be read again: what is shown may be out of date." })] : []),
        el("p", null, "Project: ", el("strong", { text: project.name })),
        project.workspace ? null : el("p", { class: "warn", text: "This project has no workspace, so no provider can be given to a role. Give it one in its settings." }),
        lost ? el("p", { class: "warn", text: project.standInRoles?.includes(role) ? "This role was set to a scripted stand-in, which NEXUS no longer runs." : "The connection this role used was removed." }) : null,
        el("h4", { text: "Now" }),
        current ? facts([["Provider", currentProvider?.name ?? current.values.adapterId], ["Model", was ? named(was) : current.values.model], ["Reasoning effort", current.values.effort ?? "none"]])
          : el("p", { text: "Not configured: nothing runs for this role." }),
        el("h4", { text: "Choose" }),
        el("div", { class: "choice-grid" },
          el("div", { class: "field" }, el("span", { class: "field-label", text: "Provider" }), picker({
            label: "Provider", value: chosen.providerId,
            options: providers.map((p) => ({ value: p.id, label: p.name, note: p.unavailable === null && p.state === "available" ? undefined : p.state, disabled: p.unavailable !== null })),
            onPick: (v) => { const kept = v === currentProvider?.id ? current?.values.model : undefined; const id = kept ?? first(v)?.id ?? ""; pick({ providerId: v, modelId: id, effort: "automatic", typed: false, accept: false }); },
          })),
          el("div", { class: "field" }, el("span", { class: "field-label", text: "Model" }), picker({
            label: "Model", value: chosen.modelId, options, disabled: options.length === 0, placeholder: "None available",
            onPick: (v) => pick({ modelId: v, typed: false, accept: false, effort: effortFor(v) }),
          })),
          el("div", { class: "field" }, el("span", { class: "field-label", text: "Reasoning effort" }), picker({
            label: "Reasoning effort", value: effort, disabled: !model || model.efforts.length === 0, placeholder: "Not supported by this model",
            options: model && model.efforts.length ? [{ value: "automatic", label: "Automatic" }, ...model.efforts.map((e) => ({ value: e, label: e }))] : [],
            onPick: (v) => pick({ effort: v }),
          }))),
        provider && provider.stateDetail && provider.kind !== "standin" ? quiet(provider.stateDetail) : null,
        expert && provider?.anyModel ? el("div", { class: "field" }, quiet("Expert: a model typed by hand. NEXUS does not know it; the run says whether the provider does."), typed) : null,
        model && model.chargeable ? actions(choice(provider?.kind === "native" ? "I accept that it uses my subscription's allowance" : "I accept that it is charged to my account", chosen.accept, () => { chosen.accept = !chosen.accept; })) : null,
        unchanged || !model ? null : quiet(`To be saved: ${provider?.name}, model ${chosen.modelId}${effort ? `, reasoning ${effort}` : ""}. You give your consent to it next.`),
        footer(button("Save", save, "primary", unchanged || !project.workspace || !model || (model.chargeable && !chosen.accept) || provider?.unavailable !== null),
          button("Cancel", () => ui.close()),
          data.operational ? button(draft.looking ? "Looking\u2026" : "Look for providers", () => look(), "quiet-button", draft.looking === true) : null),
        ...(current ? [el("h4", { text: "Consent" }),
          ...missing.map((s) => el("p", { class: "warn", text: `${s.title}: ${s.detail} ${s.next ?? ""}` })),
          ...approval(current)] : []),
      ].filter((n) => n !== null) };
    };

    /** What the run's program said it did, and what NEXUS removed after it. @param {RunDetail} d */
    const reported = (d) => {
      const a = d.activity;
      if (!a) return [quiet("No commands or results were kept for this run; only the tool requests above.")];
      // A run through NEXUS's own tools has none of the program's: the table of tool requests is its record.
      if (a.calls.length === 0 && a.omitted === 0 && !a.artifacts) return [];
      const counts = (/** @type {{ pass?: number, fail?: number, skipped?: number } | undefined} */ t) => (t ? [[t.pass, "passed"], [t.fail, "failed"], [t.skipped, "skipped"]].filter(([n]) => n !== undefined).map(([n, w]) => `${n} ${w}`).join(", ") : "");
      const commands = a.calls.filter((c) => c.command !== undefined);
      const others = a.calls.filter((c) => c.command === undefined);
      const left = Object.entries(a.omittedByTool ?? {}).map(([tool, n]) => `${tool} ${n}`).join(", ");
      return [
        quiet("Commands and results below are what the provider's program reported about its own tools. NEXUS did not watch them run."),
        commands.length ? table(`Commands of ${d.run.runId}`, ["#", "Command", "Result", "Tests", "End of output"], commands.map((c) => [String(c.n), `${c.command}${c.commandCut ? " (cut)" : ""}`, c.exit === undefined ? c.result : `${c.result}, exit ${c.exit}`, counts(c.tests), c.output === undefined ? "" : `${c.outputCut ? "(cut) " : ""}${c.output}`])) : quiet("No command was reported."),
        others.length ? table(`Other tools of ${d.run.runId}`, ["#", "Tool", "On", "Result"], others.map((c) => [String(c.n), c.tool, c.path ?? c.pattern ?? "", c.result])) : null,
        a.omitted > 0 ? quiet(`${a.omitted} not kept (${left || "not recorded by tool"}).`) : null,
        a.artifacts ? table(`Generated files NEXUS deleted or kept after ${d.run.runId}, on the ${a.artifacts.authorisedBy}`, ["File", "What happened"], [...a.artifacts.removed.map((f) => [f.path, `deleted (sha256 ${f.sha256.slice(0, 12)})`]), ...a.artifacts.kept.map((f) => [f.path, `kept: ${f.why}`])]) : null,
      ];
    };

    /** @param {RunDetail} d */
    const did = (d) => el("div", null,
      d.unsettled.length ? table(`Files asked about in ${d.run.runId}: retrying the step keeps them as they are`, ["File"], d.unsettled.map((file) => [file])) : null,
      d.boundary ? quiet(`Run inside: ${d.boundary.detail}`) : null,
      d.effort ? quiet(`Reasoning effort: ${d.effort.applied ?? "none sent"} (${d.effort.mode === "auto" ? "chosen by NEXUS" : d.effort.mode === "fixed" ? "your fixed setting" : "local model, left as configured"}). ${d.effort.rationale.join("; ")}. No program reports the setting back.`) : null,
      toolRows(d.calls).length ? table(`Tool requests of ${d.run.runId}`, ["Tool", "On", "Outcome", "Refusal"], toolRows(d.calls))
        : quiet("No tool was asked for."),
      d.continued === null || d.continued === undefined ? null : quiet(d.continued ? "Continued this role's conversation with the provider." : "Began this role's conversation with the provider."),
      ...reported(d),
      contextRows(d.calls).length ? table(`What the program loaded of its own in ${d.run.runId}`, ["Hook or plug-in", "Times reported"], contextRows(d.calls)) : null,
      expert ? table(`Tokens of ${d.run.runId}`, ["At", "Token", "Why"], d.tokenEvents.map((e) => [stamp(e.at), e.type, e.reason])) : null,
      expert ? facts([["Run", d.run.runId], ["Session", d.run.sessionId], ["Configuration", d.run.configuration], ["Workspace after", d.run.workspaceDigest ?? "not recorded"]]) : null);

    /** @param {ProjectModel} p */
    const runs = (p) => {
      const detail = /** @type {RunDetail | undefined} */ (draft.detail);
      const u = p.usage;
      return [
        el("p", { text: `${count(u.runs, "run")}; ${tokensLine(u)}${u.costUsdEstimate === null ? "" : `; cost estimate USD ${u.costUsdEstimate}`}.` }),
        u.unreported ? el("p", { text: `${count(u.unreported, "run")} reported no usage, so these totals leave ${u.unreported === 1 ? "it" : "them"} out.` }) : null,
        quiet(usageNote(p.execution, data.operational === true)),
        ...p.runs.map((r) => el("div", { class: "blk" },
          el("p", null, chip(r.status, r.status === "completed" ? "ok" : r.status === "running" ? "info" : "bad"),
            el("strong", { text: `${ROLE[r.role] ?? r.role}: ${r.step.toLowerCase().replaceAll("_", " ")}` }), ` ${stamp(r.startedAt)}`,
            data.operational && originMark(r.origin) ? chip(/** @type {string} */ (originMark(r.origin)), "warn") : null),
          ...(r.status === "completed" ? [] : (() => { const w = runWords(r.code); return [el("p", { class: r.status === "cancelled" ? "" : "warn", text: w.what }), el("p", { text: `What to do: ${w.todo}` }), quiet(`${expert ? `${r.code}: ` : "In detail: "}${r.reason}`)]; })()),
          detail && detail.run.runId === r.runId ? did(detail) : actions(button("Show what it did", () => openRun(r.runId), "quiet-button")))),
        p.earlierRuns > 0 ? quiet(`${count(p.earlierRuns, "earlier run")} are not listed; an evidence package has them.`) : null,
      ];
    };

    const matrix = [
      el("div", { class: "state-legend" }, ...data.states.map((s) => el("p", null, support(s.state), ` ${s.meaning}`))),
      el("h4", { text: "NEXUS's own side, tested with the stand-in only" }),
      ...data.parts.map((part) => el("div", { class: "blk nexus-part" }, el("p", null, support(part.state), el("strong", { text: part.part }), ` ${part.note}`),
        expert ? quiet(part.sources.join(", ")) : null)),
      el("h4", { text: "Providers" }),
      quiet(`These entries say what was observed when this version was qualified, on the developer's computer.${realConnections.size ? " Your own runs do not change them: what they did is under the project's runs." : ""}`),
      ...data.matrix.map((row) => el("div", { class: "vendor" }, details(opened(draft), `vendor-${row.provider}`, `${row.provider}: ${row.program}`,
        ...Object.entries(row.capabilities).map(([name, entry]) => el("div", { class: "blk" },
          el("p", null, support(entry.state), el("strong", { text: CAPABILITY[name] ?? name }), ` ${entry.note}`),
          expert && entry.sources.length ? quiet(entry.sources.join(", ")) : null))))),
    ];

    if (view === "role") return roleView();
    const p = data.project;
    const head = [
      el("p", { class: "warn", text: data.note }),
      draft.failed ? el("p", { class: "warn", text: "The record could not be read again: what is shown may be out of date." }) : null,
      actions(button("Refresh", again, "quiet-button")),
    ];
    const costs = [
      ...(data.unsettledCosts.length ? [el("h3", { text: "Costs that were never reported" }),
        quiet("Work under a money limit waits for these. Recording an amount adds it to what counts against the limits; it takes no limit away and cannot be changed afterwards."),
        ...data.unsettledCosts.map((u) => costEntry(u, `its cost is not known${u.reportedUsd === null ? "" : `; it reported USD ${u.reportedUsd}`}`))] : []),
      ...(data.settledCosts.length ? [el("h3", { text: "Costs you have recorded" }), quiet("If an amount was too low, add the difference. Nothing recorded is changed."),
        ...data.settledCosts.map((u) => costEntry(u, `you have recorded USD ${u.settledUsd}`))] : []),
    ];
    const known = [el("h3", { text: "What is known about each provider" }), ...matrix, expert ? zoneLine() : null];
    // The Providers screen: what is on this computer, the connections and their consent, and what each role of the project uses.
    if (view === "providers") {
      const real = data.connections.filter((c) => !c.synthetic);
      return {
        title,
        body: [
          ...head,
          el("h3", { text: "Providers" }),
          found(),
          el("h3", { text: "Your connections" }),
          real.length ? null : quiet("You have no connection to a real provider yet. Make one below, give your consent on it, then choose it for a role."),
          ...real.map(connection),
          real.some((c) => c.id === /** @type {Form | undefined} */ (draft.form)?.id) ? null : editor(),
          el("h3", { text: "Which connection each role uses" }),
          quiet("To choose a role's provider, model and reasoning effort, press the button at the top of its panel. Here a saved connection can be assigned by hand."),
          details(opened(draft), "assign-saved", "Advanced: assign a saved connection", ...roles(p)),
          quiet("What ran, what it used and what you were asked is under Provider runs."),
        ].filter((n) => n !== null),
      };
    }
    // Provider runs: history, usage, what was asked and answered, costs, diagnostics. Nothing is set up here.
    if (view === "runs") {
      return {
        title,
        body: [
          ...head,
          quiet("Each role is configured from its own panel. Connections and consent are also under Providers."),
          actions(button("Open Providers", () => ui.show("providers"), "quiet-button")),
          el("h3", { text: p ? `Usage and runs of ${p.name}` : "Usage and runs" }),
          ...(p ? runs(p) : [quiet("No project is selected. Select a project to see its runs.")]),
          ...costs,
          ...known,
        ].filter((n) => n !== null),
      };
    }
    return {
      title,
      body: [
        ...head,
        el("h3", { text: "What each role uses" }),
        ...roles(p),
        el("h3", { text: "Connections" }),
        ...data.connections.map(connection),
        editor(),
        ...costs,
        ...(p ? [el("h3", { text: "Usage and runs" }), ...runs(p)] : []),
        ...known,
      ].filter((n) => n !== null),
    };
  }
}
