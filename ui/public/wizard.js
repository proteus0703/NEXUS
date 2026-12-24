// @ts-check
// The first-run setup: find the AI programs on this computer, set them up, choose a default team, and start. It holds no
// rights of its own: a connection, a consent and a role are made through the same requests as on the Providers screen, and
// NEXUS installs nothing, signs in nowhere and calls no model here. Where it was is kept with the presentation preferences.

import { el } from "./dom.js";
import { picker } from "./picker.js";

/** @typedef {import("./sheets.js").Ui} Ui */
/** @typedef {import("./sheets.js").Sheet} Sheet */
/** @typedef {import("../../src/runner/model.js").ProvidersModel} ProvidersModel */
/** @typedef {import("../../src/runner/model.js").ConnectionModel} ConnectionModel */
/** @typedef {"architect" | "implementer" | "reviewer"} Role */
/** @typedef {{ id: string, name: string, supported: boolean, at: string | null }} Installed */
/** @typedef {{ providerId: string, modelId: string, effort: string, accept: boolean, changed: boolean }} Choice */
/** @typedef {ProvidersModel["catalogue"]["providers"][number]} Provider */
/** @typedef {ProvidersModel["catalogue"]["models"][number]} Model */

/** @type {Role[]} */
const ROLES = ["architect", "implementer", "reviewer"];
/** @type {Record<Role, string>} */
const ROLE = { architect: "Architect", implementer: "Implementer", reviewer: "Reviewer" };
const STAGES = ["Find providers", "Set them up", "Default engineering team", "Ready"];
/** The provider picker's value for a saved default whose connection is gone. */
const REMOVED = "removed";

/** The makers' own instructions, and what NEXUS needs of them. It shows where they are; it downloads and runs nothing. @type {Record<string, { needs?: string, install: string, signIn: string }>} */
const GUIDE = {
  "claude-code": {
    needs: "Choose the native Windows installer, which provides claude.exe. NEXUS does not run a script shim such as the claude.cmd an npm installation leaves.",
    install: "Install Claude Code by Anthropic's instructions: code.claude.com/docs/en/setup",
    signIn: "Sign in yourself: run claude in a terminal, type /login and choose your Claude subscription account. An API key is refused. NEXUS cannot tell whether you are signed in; the first run shows it.",
  },
  codex: {
    needs: "NEXUS needs the native Windows program, codex.exe. It does not run a script shim such as the codex.cmd an npm installation leaves.",
    install: "Install Codex by OpenAI's instructions: developers.openai.com/codex/cli",
    signIn: "Sign in yourself: run codex login and choose Sign in with ChatGPT. NEXUS does not run Codex on an API key.",
  },
  ollama: {
    install: "Install Ollama from ollama.com/download and start it.",
    signIn: "No sign-in. Get a model yourself with ollama pull and the model's name: that is a download you start.",
  },
};

/** What opens by itself once the page has its record. @param {import("../../src/ui/model.js").Preferences} p @returns {"wizard" | "guide" | null} */
export function opensByItself(p) {
  if (p.onboarding) return p.onboarding.status === "open" ? "wizard" : null;
  return p.setupDismissed === true ? null : "guide";
}

/** @param {string} text @param {() => void} onclick @param {string} [kind] @param {boolean} [disabled] @param {string} [name] */
const button = (text, onclick, kind = "", disabled = false, name = undefined) => el("button", { type: "button", class: kind, text, onclick, disabled, label: name });
/** @param {string} text */
const quiet = (text) => el("p", { class: "quiet", text });
/** @param {...(Node | null)} nodes */
const actions = (...nodes) => el("div", { class: "actions" }, ...nodes);
/** The dialog's own way on or out, held in view while the dialog scrolls. Never a section's action. @param {...(Node | null)} nodes */
const footer = (...nodes) => el("div", { class: "actions dialog-footer" }, ...nodes);
/** @param {string} text @param {string} kind */
const chip = (text, kind) => el("span", { class: `tag ${kind}`.trim(), text });

/** Connected: a connection of this provider that is consented to and ready. @param {ProvidersModel} data @param {Provider} p */
const connected = (data, p) => data.connections.some((c) => !c.synthetic && c.values.adapterId === p.adapterId && c.consent?.holds === true && c.readiness.ready);
/** @param {ProvidersModel} data */
const real = (data) => data.catalogue.providers.filter((p) => p.kind !== "standin");
/** @param {ProvidersModel} data */
const usable = (data) => real(data).filter((p) => p.state === "available" && p.unavailable === null);

/** Who pays for a run of this model. @param {Provider} provider @param {Model} model */
export function billing(provider, model) {
  if (!model.chargeable) return "Runs on this computer: no charge.";
  if (provider.id === "claude-code") return "Claude subscription: a run uses your plan's allowance. This connection is for a subscription only: NEXUS refuses API-key authentication and stops a run that reports it. Claude Code reports it once started, so a request already sent by then could be charged to that account.";
  if (provider.id === "codex") return "ChatGPT subscription: a run uses your plan's allowance. NEXUS does not run Codex on an API key.";
  return "Separately chargeable: this model does not run on this computer, and its use is charged to your account with the provider.";
}

/**
 * Where a saved default stands now. Nothing is dropped for standing badly: the owner changes or clears it.
 * @param {ProvidersModel} data @param {string} id
 * @returns {{ state: "ready" | "removed" | "unavailable" | "consent" | "unready", name: string, text: string }}
 */
export function defaultStanding(data, id) {
  const c = data.connections.find((x) => x.id === id);
  if (!c) return { state: "removed", name: "a removed connection", text: "The saved connection has been removed." };
  const p = real(data).find((x) => x.adapterId === c.values.adapterId);
  const is = (/** @type {"ready" | "unavailable" | "consent" | "unready"} */ state, /** @type {string} */ text) => ({ state, name: c.name, text });
  if (!p || p.state !== "available" || p.unavailable !== null) return is("unavailable", `${c.name} is unavailable: ${p?.stateDetail ?? "its provider is not offered."}`);
  if (c.consent?.holds !== true) return is("consent", `${c.name} waits for your consent.`);
  return c.readiness.ready ? is("ready", `${c.name}.`) : is("unready", `${c.name} is not ready yet: the Providers screen says why.`);
}

/** @param {ProvidersModel} data @param {string | undefined} id */
function standingLine(data, id) {
  if (!id) return "not chosen";
  const s = defaultStanding(data, id);
  return s.state === "ready" ? s.name : `${s.name} (${{ removed: "removed", unavailable: "unavailable", consent: "waits for consent", unready: "not ready" }[s.state]})`;
}

/** The rights a connection has, in one string, to tell whether two are alike. @param {{ tools?: readonly string[], nativeTools?: readonly string[], permissionMode?: string }} r */
const rights = (r) => JSON.stringify([[...(r.tools ?? [])].sort(), [...(r.nativeTools ?? [])].sort(), r.nativeTools ? r.permissionMode ?? "dontAsk" : ""]);

/**
 * @param {(path: string) => Promise<unknown>} get
 * @param {(ui: Ui) => Sheet} consent the Providers screen's own consent, for one connection (providers-runs.js, view "consent")
 * @returns {(ui: Ui) => Sheet}
 */
export function wizardSheet(get, consent) {
  return (ui) => {
    const draft = ui.draft;
    const kept = ui.preferences?.onboarding;
    const stage = Number(draft.stage ?? (draft.stage = kept && kept.status !== "done" ? kept.stage : 0));
    const skipped = /** @type {number[]} */ (draft.skipped ?? (draft.skipped = [...(kept?.skipped ?? [])]));
    const title = `Set up NEXUS: ${STAGES[stage]}`;

    const load = () => {
      draft.loading = true;
      void get("/api/providers").catch(() => null).then((data) => {
        draft.loading = false;
        if (data) draft.data = data; else draft.failed = true;
        ui.redraw();
      });
    };
    const data = /** @type {ProvidersModel | undefined} */ (draft.data);
    if (!data) {
      if (!draft.loading && !draft.failed) load();
      return { title, body: draft.failed ? [quiet("The provider record could not be read."), actions(button("Try again", () => { draft.failed = false; load(); ui.redraw(); }), button("Add later", () => ui.close()))] : [quiet("Reading the provider record...")] };
    }

    /** Keeps where the setup is. @param {"open" | "later" | "done"} [status] */
    const remember = (status = ui.preferences?.onboarding?.status ?? "later") => ui.save({ onboarding: { status, stage: Number(draft.stage), skipped: [...skipped].sort() } });
    const go = (/** @type {number} */ to) => { draft.stage = to; remember(); ui.redraw(); };
    const later = () => { remember(ui.preferences?.onboarding?.status === "done" ? "done" : "later"); ui.close(); };
    const onward = (/** @type {boolean} */ skip) => {
      const at = skipped.indexOf(stage);
      if (skip && at < 0) skipped.push(stage);
      if (!skip && at >= 0) skipped.splice(at, 1);
      go(stage + 1);
    };
    const navigation = () => footer(
      stage > 0 ? button("Back", () => go(stage - 1)) : null,
      button("Continue", () => onward(false), "primary"),
      button("Skip for now", () => onward(true), "quiet-button"),
      button("Add later", later, "quiet-button"));
    const progress = el("ol", { class: "wizard-steps", label: "Setup steps" }, ...STAGES.map((name, i) => {
      const li = el("li", { text: `${i + 1}. ${name}` });
      if (i === stage) li.setAttribute("aria-current", "step");
      return li;
    }));

    const installed = /** @type {Installed[] | undefined} */ (draft.installed);
    const scan = () => {
      draft.scanning = true;
      ui.redraw();
      const folder = String(draft.folder ?? "").trim();
      void ui.post("/api/onboarding-scan", folder ? { folder } : {}, "Scan finished.").then((r) => {
        draft.scanning = false;
        if (r) draft.installed = r.installed;
        load();
        ui.redraw();
      });
    };
    /** @param {string} label @param {string} key @param {string} placeholder */
    const box = (label, key, placeholder) => {
      const field = /** @type {HTMLInputElement} */ (el("input", { type: "text", label }));
      field.setAttribute("autocomplete", "off");
      field.setAttribute("placeholder", placeholder);
      field.value = String(draft[key] ?? "");
      field.addEventListener("input", () => { draft[key] = field.value; });
      return field;
    };
    /** Where one supported provider stands. @param {Provider} p @returns {[string, string, string]} */
    const standing = (p) => {
      if (connected(data, p)) return ["Connected", "ok", "A connection of it has your consent and is ready."];
      if (p.state === "available" && p.unavailable === null) return ["Supported", "info", `Found and usable; not connected yet. ${p.stateDetail}`];
      if (p.found === null) return ["Not scanned yet", "", "Press Scan this computer."];
      const file = installed?.find((i) => i.id === p.id)?.at;
      return ["Unavailable", "warn", `${file ? `Its program is at ${file}, and it cannot be used as it is. ` : ""}${p.stateDetail}`];
    };
    /** @param {string} state @param {string} kind @param {string} name @param {string} detail */
    const row = (state, kind, name, detail) => el("li", { class: "wizard-provider" }, chip(state, kind), el("strong", { text: ` ${name}` }), ` ${detail}`);

    const discovery = () => {
      const others = (installed ?? []).filter((i) => !i.supported);
      return [
        el("p", { text: "Scan this computer for AI programs. NEXUS looks for their files where their installers put them and on the PATH, and asks Claude Code for its version, Codex for its version and how it is signed in, and Ollama, on this computer, for its version and models. It does not check whether Claude Code is signed in, or which models Claude Code or Codex offer you. It calls no model, installs nothing and signs in nowhere. Network shares and mapped drives are not looked in." }),
        el("div", { class: "field" }, el("span", { class: "field-label", text: "Also look in this folder (optional)" }), box("Also look in this folder", "folder", "The full path of one folder. It is not searched into.")),
        actions(button(draft.scanning ? "Scanning\u2026" : "Scan this computer", scan, installed ? "" : "primary", draft.scanning === true)),
        el("ul", { class: "plain" },
          ...real(data).map((p) => { const [state, kind, detail] = standing(p); return row(state, kind, p.name, detail); }),
          ...others.map((i) => i.at ? row("Discovered, unsupported", "warn", i.name, `Found at ${i.at}. NEXUS cannot connect it yet.`) : row("Unsupported", "", i.name, "Not found. NEXUS cannot connect it yet."))),
        // What the list above already names is not said again.
        quiet(`Also not supported: ${data.catalogue.notImplemented.filter((name) => !others.some((i) => i.name.startsWith(name))).join(", ")}.`),
      ];
    };

    const setup = () => [
      quiet("NEXUS installs nothing and signs in nowhere: do these yourself, then press Check again."),
      ...real(data).map((p) => {
        const [state, kind, detail] = standing(p);
        const guide = GUIDE[p.id];
        const missing = state === "Unavailable" || p.found === null;
        return el("section", { class: "wizard-card" },
          el("header", null, el("strong", { text: p.name }), " ", chip(state, kind)),
          el("p", { text: detail }),
          missing && guide?.needs ? el("p", { text: guide.needs }) : null,
          missing && guide ? el("p", { text: guide.install }) : null,
          guide ? quiet(guide.signIn) : null,
          p.program ? el("div", { class: "field" }, el("span", { class: "field-label", text: "Program location (optional)" }), box(`Program file of ${p.name}`, `path-${p.id}`, p.program.location || "Leave empty and NEXUS looks for it"),
            actions(button("Save the location", () => void ui.post("/api/provider-program-location", { providerId: p.id, path: String(draft[`path-${p.id}`] ?? "").trim() }, "Program location saved.").then((r) => { if (r) scan(); }), "quiet-button", false, `Save the program location of ${p.name}`))) : null);
      }),
      ...(installed ?? []).filter((i) => !i.supported && i.at).map((i) => quiet(`${i.name} was found, and NEXUS cannot connect it yet. It cannot be chosen for a role.`)),
      actions(button(draft.scanning ? "Checking\u2026" : "Check again", scan, "", draft.scanning === true)),
    ];

    const team = () => /** @type {Partial<Record<Role, string>>} */ (ui.preferences?.defaultTeam ?? {});
    const modelsOf = (/** @type {string} */ id) => data.catalogue.models.filter((m) => m.providerId === id);
    const none = () => ({ providerId: "", modelId: "", effort: "automatic", accept: false, changed: false });
    /** What the pickers hold. A saved choice is shown as it is, and counts as changed only once the owner picks in that role. */
    const choices = /** @type {Record<Role, Choice>} */ (draft.choices ?? (draft.choices = Object.fromEntries(ROLES.map((role) => {
      const id = team()[role];
      const c = data.connections.find((x) => x.id === id);
      const p = c ? real(data).find((x) => x.adapterId === c.values.adapterId) : undefined;
      if (c && p) return [role, { ...none(), providerId: p.id, modelId: c.values.model, effort: c.values.effort ?? "" }];
      return [role, { ...none(), providerId: id ? REMOVED : "" }];
    }))));
    /** @param {Role} role */
    const chosen = (role) => {
      const c = choices[role];
      const provider = usable(data).find((p) => p.id === c.providerId);
      const model = provider ? modelsOf(provider.id).find((m) => m.id === c.modelId) : undefined;
      return provider && model ? { c, provider, model, effort: model.efforts.length ? c.effort || "automatic" : "" } : null;
    };

    /** A connection for each chosen role: one that already is what was chosen, or a new one. None that exists is edited. */
    const saveTeam = async () => {
      /** @type {Partial<Record<Role, string>>} */
      const next = { ...team() };
      /** @type {Map<string, string>} */
      const made = new Map();
      const names = new Set(data.connections.map((c) => c.name));
      for (const role of ROLES) {
        // A role not touched keeps what was saved, whether or not it can be used at the moment.
        if (!choices[role].changed) continue;
        if (choices[role].providerId === "") { delete next[role]; continue; }
        const at = chosen(role);
        if (!at) continue;
        const use = data.catalogue.uses[at.provider.id]?.[role === "implementer" ? "builds" : "reads"];
        if (!use) continue;
        const key = JSON.stringify([at.provider.id, at.model.id, at.effort, rights(use)]);
        let id = made.get(key) ?? data.connections.find((c) => !c.synthetic && c.values.adapterId === at.provider.adapterId && c.values.model === at.model.id && (c.values.effort ?? "") === at.effort && rights(c.values) === rights(use))?.id;
        if (id === undefined) {
          const base = `Default ${role === "implementer" ? "builder" : "reader"}: ${at.model.id}`.slice(0, 55);
          let name = base;
          for (let n = 2; names.has(name); n++) name = `${base} ${n}`;
          names.add(name);
          const saved = await ui.post("/api/provider-connection-save", {
            name, providerId: at.provider.id, modelId: at.model.id, ...(at.effort ? { effort: at.effort } : {}), tools: [...use.tools],
            ...(use.nativeTools ? { nativeTools: [...use.nativeTools], permissionMode: use.permissionMode ?? "dontAsk" } : {}),
            ...(at.model.chargeable ? { acceptCharges: true } : {}),
          });
          if (typeof saved?.id !== "string") return;
          id = saved.id;
        }
        made.set(key, id);
        next[role] = id;
      }
      ui.save({ defaultTeam: next });
      for (const role of ROLES) choices[role].changed = false;
      load();
    };

    const teamStage = () => {
      const roles = ROLES.map((role) => {
        const c = choices[role];
        const at = chosen(role);
        const pick = (/** @type {Partial<Choice>} */ change) => { Object.assign(c, { changed: true }, change); ui.redraw(); };
        const accept = () => { c.accept = !c.accept; ui.redraw(); };
        const savedId = team()[role];
        const standingOf = savedId && !c.changed ? defaultStanding(data, savedId) : null;
        const offered = usable(data);
        const away = c.providerId === REMOVED ? [{ value: REMOVED, label: "Removed connection" }]
          : real(data).filter((p) => p.id === c.providerId && !offered.includes(p)).map((p) => ({ value: p.id, label: `${p.name} (unavailable)` }));
        return el("fieldset", { class: "wizard-card" }, el("legend", { text: ROLE[role] }),
          el("div", { class: "choice-grid" },
            picker({ label: `${ROLE[role]} provider`, value: c.providerId, options: [{ value: "", label: "Not chosen" }, ...away, ...offered.map((p) => ({ value: p.id, label: p.name }))],
              onPick: (v) => pick({ providerId: v, modelId: (modelsOf(v).find((m) => !m.chargeable) ?? modelsOf(v)[0])?.id ?? "", effort: "automatic", accept: false }) }),
            picker({ label: `${ROLE[role]} model`, value: c.modelId, disabled: !c.providerId || c.providerId === REMOVED, placeholder: "No model", options: modelsOf(c.providerId).map((m) => ({ value: m.id, label: m.name })),
              onPick: (v) => pick({ modelId: v, effort: "automatic", accept: false }) }),
            picker({ label: `${ROLE[role]} reasoning effort`, value: at?.effort ?? "", disabled: !at || at.model.efforts.length === 0, placeholder: "Not supported",
              options: at && at.model.efforts.length ? [{ value: "automatic", label: "Automatic" }, ...at.model.efforts.map((e) => ({ value: e, label: e }))] : [],
              onPick: (v) => pick({ effort: v }) })),
          standingOf && standingOf.state !== "ready" && standingOf.state !== "consent" ? el("p", { class: "warn", text: `Saved and kept: ${standingOf.text}` }) : null,
          at ? quiet(billing(at.provider, at.model)) : null,
          at?.model.chargeable && c.changed ? actions((() => {
            const b = button("I accept that it may be charged or use my allowance", accept, "quiet-button", false, `${ROLE[role]}: I accept that it may be charged or use my allowance`);
            b.setAttribute("aria-pressed", String(c.accept));
            return b;
          })()) : null);
      });
      const changes = ROLES.filter((role) => choices[role].changed && (choices[role].providerId === "" ? team()[role] !== undefined : chosen(role) !== null));
      const blocked = changes.length === 0 || changes.some((role) => chosen(role)?.model.chargeable === true && !choices[role].accept);
      const clear = () => { ui.save({ defaultTeam: {} }); draft.choices = Object.fromEntries(ROLES.map((role) => [role, none()])); ui.redraw(); };
      const connections = [...new Set(Object.values(team()))].map((id) => data.connections.find((c) => c.id === id)).filter((c) => c !== undefined);
      const after = { ...ui, post: (/** @type {string} */ path, /** @type {Record<string, unknown>} */ body, /** @type {string | undefined} */ done) => ui.post(path, body, done).then((r) => { load(); return r; }) };
      const consents = /** @type {Record<string, Record<string, unknown>>} */ (draft.consents ?? (draft.consents = {}));
      return [
        el("p", { text: "Optional. Choose what each role of a new project is offered. Each project keeps its own roles, which you can change on its panels; projects you already have are not touched." }),
        usable(data).length === 0 ? el("p", { class: "warn", text: "No provider is usable yet. Skip for now, or go back and set one up." }) : null,
        ...roles,
        actions(button("Save as my default team", () => void saveTeam(), "primary", blocked), Object.keys(team()).length ? button("Clear the default team", clear, "quiet-button") : null),
        connections.length ? el("h3", { text: "Consent" }) : null,
        connections.length ? quiet("Nothing runs on a connection until you consent to it. A consent holds until you take it back or change the connection.") : null,
        ...connections.map((c) => el("section", { class: "wizard-card" }, el("header", null, el("strong", { text: c.name })),
          ...consent({ ...after, draft: (consents[c.id] ??= { connection: c.id }) }).body)),
      ];
    };

    const ready = () => {
      const on = real(data).filter((p) => connected(data, p));
      const outstanding = [
        skipped.includes(0) ? "The scan was skipped." : null,
        skipped.includes(1) ? "Provider setup was skipped." : null,
        skipped.includes(2) ? "The default team was skipped." : null,
        on.length === 0 ? "No provider is connected yet: a role runs nothing until it has a connection you consented to." : null,
        ...real(data).filter((p) => !connected(data, p) && !(p.state === "available" && p.unavailable === null)).map((p) => `${p.name}: ${p.stateDetail}`),
        ...[...new Set(Object.values(team()))].map((id) => defaultStanding(data, id)).filter((s) => s.state !== "ready").map((s) => `Default team: ${s.text}`),
        ...(installed ?? []).filter((i) => !i.supported && i.at).map((i) => `${i.name}: found, not supported.`),
      ].filter((line) => line !== null);
      const projects = ui.overview.projects.length > 0;
      return [
        el("h3", { text: "Connected providers" }),
        on.length ? el("ul", null, ...on.map((p) => el("li", { text: p.name }))) : quiet("None yet."),
        el("h3", { text: "Default team" }),
        el("ul", null, ...ROLES.map((role) => el("li", { text: `${ROLE[role]}: ${standingLine(data, team()[role])}` }))),
        el("h3", { text: "Still outstanding" }),
        outstanding.length ? el("ul", null, ...outstanding.map((line) => el("li", { text: line }))) : quiet("Nothing."),
        quiet("You can open this setup again from Settings."),
        footer(
          button("Back", () => go(stage - 1)),
          button(projects ? "Create a project" : "Create your first project", () => { remember("done"); ui.show("new-project", { name: "", requirements: "", presetId: "" }); }, "primary"),
          button("Finish", () => { remember("done"); ui.close(); })),
      ];
    };

    const body = stage === 0 ? discovery() : stage === 1 ? setup() : stage === 2 ? teamStage() : ready();
    return { title, body: [progress, ...body.filter((n) => n !== null), ...(stage < 3 ? [navigation()] : [])] };
  };
}
