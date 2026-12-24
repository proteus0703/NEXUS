// @ts-check
// The four choices that configure one role: provider, connection, model and effort. Each narrows the next. It edits a
// draft only; nothing is stored until the owner applies or saves it, and the server checks it again then.

import { el } from "./dom.js";
import { picker } from "./picker.js";
import { choiceProblem, connectionsFor, effortsFor, modelsFor, withConnection, withModel, withProvider } from "./workspace.js";

/** @typedef {import("../../src/ui/model.js").ConfigPayload} ConfigPayload */
/** @typedef {import("../../src/ui/model.js").AgentChoice} AgentChoice */

/** @param {string} label @param {Node} control */
/** What could cost something (D9). The server decides; these words only tell the owner before they choose. */
const CHARGEABLE = ["usage", "credits", "unknown"];
/** @type {Record<string, string>} */
const BILLING_NOTE = { local: "local", usage: "usage billed", credits: "paid credits", unknown: "billing unknown" };

/** @param {string} label @param {Node} control */
export const field = (label, control) => el("div", { class: "field" }, el("span", { class: "field-label", text: label }), control);

/**
 * Said above a role's choices when they are not what will run: the server marks a role that uses a provider connection.
 * @param {{ note: string | null, connectionName: string } | undefined} shown
 */
export const connectionNotice = (shown) => (shown?.note?.startsWith("SYNTHETIC")
  ? el("p", { class: "warn", text: `${shown.note} The connection is "${shown.connectionName}": the choice below is kept for the team and is not what runs.` })
  : null);

/**
 * A text box bound to one field of a dialog's draft, so a redraw loses nothing typed.
 * @param {Record<string, unknown>} draft @param {string} key @param {string} label
 * @param {{ placeholder?: string, multiline?: boolean, rows?: number, number?: boolean, changed?: () => void }} [opts]
 */
export function input(draft, key, label, opts = {}) {
  const box = /** @type {HTMLInputElement} */ (el(opts.multiline ? "textarea" : "input", { label }));
  if (!opts.multiline) box.setAttribute("type", opts.number ? "number" : "text");
  if (opts.multiline) box.setAttribute("rows", String(opts.rows ?? 4));
  if (opts.number) box.setAttribute("min", "0");
  if (opts.placeholder) box.setAttribute("placeholder", opts.placeholder);
  box.setAttribute("autocomplete", "off");
  box.value = String(draft[key] ?? "");
  box.addEventListener("input", () => { draft[key] = box.value; opts.changed?.(); });
  return field(label, box);
}

/**
 * @param {ConfigPayload} config @param {AgentChoice} choice @param {string} who
 * @param {(next: AgentChoice) => void} onChange
 * @returns {Node[]}
 */
export function choiceEditor(config, choice, who, onChange) {
  const models = modelsFor(config, choice.connectionId);
  const model = config.providers.find((p) => p.id === choice.providerId)?.models.find((m) => m.id === choice.modelId);
  // What pays decides (the server says what each model is billed as on a connection).
  const paid = config.connections.find((c) => c.id === choice.connectionId)?.billing;
  /** @param {{ id: string, billing: string }} m */
  const billed = (m) => paid?.[m.id] ?? m.billing;
  const efforts = effortsFor(config, choice.providerId, choice.modelId);
  const problem = choiceProblem(config, choice);
  const connections = connectionsFor(config, choice.providerId);
  return [
    field("Provider", picker({
      label: `${who} provider`, value: choice.providerId,
      options: config.providers.map((p) => ({ value: p.id, label: p.name, note: connectionsFor(config, p.id).length ? undefined : "not connected" })),
      onPick: (v) => onChange(withProvider(config, choice, v)),
    })),
    field("Connection", picker({
      label: `${who} connection`, value: choice.connectionId, disabled: connections.length === 0, placeholder: "None configured",
      options: connections.map((c) => ({ value: c.id, label: c.name, note: c.status === "connected" ? undefined : "unavailable", disabled: c.status !== "connected" })),
      onPick: (v) => onChange(withConnection(config, choice, v)),
    })),
    field("Model", picker({
      label: `${who} model`, value: choice.modelId, disabled: models.length === 0, placeholder: "None available",
      options: models.map((m) => ({ value: m.id, label: m.name, note: BILLING_NOTE[billed(m)] })),
      onPick: (v) => onChange(withModel(config, choice, v)),
    })),
    field("Reasoning effort", picker({
      label: `${who} reasoning effort`, value: choice.effort ?? "", disabled: efforts.length === 0, placeholder: "Not supported by this model",
      options: efforts.map((e) => ({ value: e.id, label: e.label })),
      onPick: (v) => onChange({ ...choice, effort: v }),
    })),
    model?.note ? el("p", { class: "warn", text: `${model.name}: ${model.note} Nothing is billed in this demonstration.` }) : null,
    model && CHARGEABLE.includes(billed(model)) ? el("p", { class: "warn", text: `${model.name} is chargeable (${BILLING_NOTE[billed(model)]}). Choosing it is recorded as your decision; live execution stays refused.` }) : null,
    problem ? el("p", { class: "warn", text: problem }) : null,
  ].filter((n) => n !== null);
}
