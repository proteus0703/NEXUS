// @ts-check
// Providers and connections: the list, and the flow that adds one (provider, method, configuration, test, models, save).
// Everything is simulated: nothing is contacted or signed in to, and there is no box that could take a key.

import { el } from "./dom.js";
import { picker } from "./picker.js";
import { field, input } from "./config-editor.js";
import { catalogueRows, connectionsFor, connectionState, missingFields } from "./workspace.js";

/** @typedef {import("../../src/ui/model.js").ProviderView} ProviderView */
/** @typedef {import("../../src/ui/model.js").ConnectionView} ConnectionView */
/** @typedef {import("./sheets.js").Ui} Ui */
/** @typedef {import("./sheets.js").Sheet} Sheet */

/** @type {Record<string, string>} */
const KIND = { cloud: "Cloud", local: "Runs locally", gateway: "Gateway", custom: "Your endpoint" };

/** @param {string} text */
const quiet = (text) => el("p", { class: "quiet", text });
/** @param {string} text @param {() => void} onclick @param {string} [kind] @param {string} [name] */
const button = (text, onclick, kind = "", name = undefined) => el("button", { type: "button", class: kind, text, onclick, label: name });

/** A folded section that stays as the owner left it across redraws. @param {Record<string, unknown>} draft @param {string} id @param {string} summary @param {...(Node | null)} body */
function more(draft, id, summary, ...body) {
  const open = /** @type {Set<string>} */ (draft.open ?? (draft.open = new Set()));
  return el("details", { open: open.has(id), ontoggle: (e) => {
    if (/** @type {HTMLDetailsElement} */ (e.currentTarget).open) open.add(id); else open.delete(id);
  } }, el("summary", { text: summary }), ...body);
}

/** The models a connection reports, each kind of information in its own column. @param {ProviderView} provider @param {ConnectionView} connection */
function models(provider, connection) {
  const head = ["Model", "Identifier", "Reasoning", "Billing"];
  // Each cell names its column: a phone hides the headings and shows the name beside the value.
  const cell = (/** @type {number} */ column, /** @type {string | undefined} */ text, /** @type {string} */ kind = "") => {
    const td = el("td", { class: kind, text });
    td.setAttribute("data-label", head[column] ?? "");
    return td;
  };
  return el("table", { class: "model-table", label: `Models of ${connection.name} (simulated)` },
    el("thead", null, el("tr", null, ...head.map((h) => el("th", { text: h })))),
    el("tbody", null, ...catalogueRows(provider, connection).map((r) => el("tr", null,
      cell(0, r.model), cell(1, r.identifier, "mono"), cell(2, r.reasoning), cell(3, r.billing)))));
}

/** @param {Ui} ui @returns {Sheet} */
export function providersSheet(ui) {
  const { config, draft } = ui;
  // Signed in as the owner, with provider connections switched off in this start: the demonstration's catalogue is not shown as if it could
  // be managed. (With them on, this dialog is the real one: providers-runs.js.)
  if (ui.operational) {
    return {
      title: "Providers",
      body: [
        el("p", { class: "warn", text: "Provider connections are switched off in this start of NEXUS, so no role can be given a provider and no AI model is called." }),
        quiet("Close NEXUS and start it with: npm start. This screen then shows the providers on this computer (Claude Code, OpenAI Codex, Ollama), your connections, their models and your consent."),
      ],
    };
  }
  /** @param {ProviderView} p @param {ConnectionView} c */
  const row = (p, c) => {
    const state = connectionState({ provider: p, connection: c, testing: false, missing: [] });
    return el("li", { class: "connection" },
      el("span", { class: "conn-name", text: c.name }),
      el("span", { class: `conn-state tone-${state.tone}`, text: state.label }),
      el("span", { class: "quiet", text: p.methods.find((m) => m.id === c.method)?.label ?? c.method }),
      el("span", { class: "conn-actions" },
        button("Edit", () => ui.show("connection", { id: c.id, providerId: p.id, name: c.name, method: c.method, fail: false, ...c.fields }), "quiet-button", `Edit ${c.name}`),
        draft.removing === c.id
          ? button("Confirm removal", () => { draft.removing = null; void ui.post("/api/connection-remove", { id: c.id }, "Connection removed."); }, "danger", `Confirm removing ${c.name}`)
          : button("Remove", () => { draft.removing = c.id; ui.redraw(); }, "quiet-button", `Remove ${c.name}`)),
      c.models.length ? more(draft, c.id, `Models (${c.models.length})`, models(p, c)) : null);
  };
  return {
    title: "Providers (demonstration catalogue)",
    body: [
      el("p", { class: "warn", text: "Demonstration. These providers, accounts and models are simulated. No provider is contacted, no sign-in happens and no credential is accepted or stored. Real providers are connected in the application itself (npm start)." }),
      actions(button("Add connection", () => ui.show("connection", { providerId: config.providers[0]?.id ?? "", name: "", method: config.providers[0]?.methods[0]?.id ?? "", fail: false }), "primary")),
      ...config.providers.map((p) => {
        const mine = connectionsFor(config, p.id);
        return el("section", { class: "provider" },
          el("header", null,
            el("strong", { text: p.name }), el("span", { class: "quiet", text: KIND[p.kind] ?? p.kind }),
            mine.length ? null : el("span", { class: "conn-state tone-idle", text: connectionState({ provider: p, connection: undefined, testing: false, missing: [] }).label }),
            button(mine.length ? "Add another" : "Connect", () => ui.show("connection", { providerId: p.id, name: "", method: p.methods[0]?.id ?? "", fail: false }), "quiet-button", `Add a connection to ${p.name}`)),
          mine.length === 0 ? null : el("ul", { class: "plain" }, ...mine.map((c) => row(p, c))));
      }),
    ],
  };
}

/** @param {...Node} nodes */
function actions(...nodes) {
  return el("div", { class: "actions" }, ...nodes);
}

/** @param {number} n @param {string} title @param {...(Node | null)} body */
const stage = (n, title, ...body) => el("section", { class: "flow-step" }, el("h3", { text: `${n}. ${title}` }), ...body);

/** @param {Ui} ui @returns {Sheet} */
export function connectionSheet(ui) {
  const { config, draft } = ui;
  const provider = config.providers.find((p) => p.id === draft.providerId);
  const method = provider?.methods.find((m) => m.id === draft.method) ?? provider?.methods[0];
  if (!provider || !method) return { title: "Connection", body: [quiet("That provider is not in the catalogue.")] };

  const stored = draft.id ? config.connections.find((c) => c.id === draft.id) : undefined;
  const request = () => ({
    ...(draft.id ? { id: draft.id } : {}), providerId: provider.id, name: String(draft.name ?? ""), method: method.id,
    fields: Object.fromEntries(method.fields.map((f) => [f.id, String(draft[f.id] ?? "")])), outcome: draft.fail ? "failure" : "success",
  });
  const tested = () => /** @type {ConnectionView | undefined} */ (draft.tested);
  /** Everything a test depends on: what has been entered, not what is merely unfolded on screen. */
  const entered = () => JSON.stringify(Object.entries(draft).filter(([k]) => !["tested", "testing", "about", "advanced"].includes(k)).sort());

  const status = el("p", { class: "conn-state", label: "Connection status" });
  status.setAttribute("role", "status");
  const test = /** @type {HTMLButtonElement} */ (button("Test connection", () => {
    draft.testing = true;
    const asked = entered();
    update();
    ui.redraw();
    void ui.post("/api/connection-test", request()).then((r) => {
      draft.testing = false;
      // An answer about values that have since been edited says nothing about the ones now on screen.
      draft.tested = entered() === asked ? r?.connection : undefined;
      ui.redraw();
    });
  }));
  const save = /** @type {HTMLButtonElement} */ (button("Save connection", () => {
    void ui.post("/api/connection-save", request(), "Connection saved.").then((r) => { if (r) ui.show("providers"); });
  }, "primary"));
  const found = el("div", null);

  /** Status, buttons and the model list, brought up to date without rebuilding the boxes being typed in. */
  function update() {
    const missing = missingFields(/** @type {ProviderView["methods"][number]} */ (method), draft);
    const state = connectionState({ provider, connection: tested() ?? (stored && draft.method === stored.method ? stored : undefined), testing: draft.testing === true, missing });
    status.textContent = state.label;
    status.className = `conn-state tone-${state.tone}`;
    test.disabled = missing.length > 0 || draft.testing === true;
    save.disabled = missing.length > 0 || draft.testing === true || tested() === undefined;
    const result = tested();
    found.replaceChildren(!result ? quiet("Run a test to list the models this connection offers.")
      : result.status === "connected" ? models(/** @type {ProviderView} */ (provider), { ...result, name: String(draft.name ?? "") })
        : quiet("No models: the simulated connection failed. It can still be saved, and will show as failed."));
  }
  const changed = () => { draft.tested = undefined; update(); };
  update();

  const required = method.fields.filter((f) => f.required);
  const optional = method.fields.filter((f) => !f.required);
  const fail = button(draft.fail ? "The next test will fail" : "Make the next test fail", () => { draft.fail = !draft.fail; draft.tested = undefined; ui.redraw(); }, "quiet-button");
  fail.setAttribute("aria-pressed", String(draft.fail === true));

  return {
    title: draft.id ? `Edit ${String(stored?.name ?? "connection")}` : "Add a connection",
    body: [
      el("p", { class: "warn", text: "Simulation. Nothing is sent anywhere. Do not enter a real key or password." }),
      stage(1, "Provider", draft.id ? el("p", { text: provider.name }) : picker({
        label: "Provider", value: provider.id, options: config.providers.map((p) => ({ value: p.id, label: p.name })),
        onPick: (v) => {
          draft.providerId = v;
          draft.method = config.providers.find((p) => p.id === v)?.methods[0]?.id ?? "";
          draft.tested = undefined;
          for (const key of ["endpoint", "deployment", "modelName"]) delete draft[key];
          ui.redraw();
        },
      })),
      stage(2, "Connection method",
        picker({ label: "Connection method", value: method.id, options: provider.methods.map((m) => ({ value: m.id, label: m.label })), onPick: (v) => { draft.method = v; draft.tested = undefined; ui.redraw(); } }),
        more(draft, "about", "About this method", quiet(`${method.explanation} This is a proposed method: it has not been verified with ${provider.name}.`))),
      stage(3, "Configure",
        input(draft, "name", "Connection name", { placeholder: `${provider.name} - demo account`, changed }),
        ...required.map((f) => input(draft, f.id, f.label, { placeholder: f.placeholder, changed })),
        method.id === "api-key" ? field("Key", el("code", { class: "demo-key", text: "demo-key-not-a-secret" })) : null,
        method.id === "api-key" ? quiet("A demonstration value. There is deliberately no box to type a key into.") : null,
        more(draft, "advanced", "Advanced", ...optional.map((f) => input(draft, f.id, f.label, { placeholder: f.placeholder, changed })), actions(fail))),
      stage(4, "Test", actions(test), status),
      stage(5, "Available models", found),
      el("div", { class: "actions dialog-footer" }, save, button("Cancel", () => ui.show("providers"))),
    ],
  };
}
