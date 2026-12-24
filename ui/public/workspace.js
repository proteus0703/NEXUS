// @ts-check
// Pure derivations for the project list and the model selectors: no DOM, network or clock. They only describe or arrange
// what the server sent; the server validates every choice again before storing it.

/** @typedef {import("../../src/ui/model.js").ConfigPayload} ConfigPayload */
/** @typedef {import("../../src/ui/model.js").AgentChoice} AgentChoice */

/** @type {Record<string, string>} */
const STATUS = { running: "Running", waiting: "Waiting for you", reviewing: "Reviewing", paused: "Paused", halted: "Halted", completed: "Completed", idle: "Idle" };
/** @param {string} status */
export const statusLabel = (status) => STATUS[status] ?? status;

/** How long something has been waiting. @param {number} ms */
export function ageText(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

/** @template {{ name: string, archived: boolean }} T @param {T[]} projects @param {string} query @param {boolean} showArchived @returns {T[]} */
export function filterProjects(projects, query, showArchived) {
  const wanted = query.trim().toLowerCase();
  return projects.filter((p) => (showArchived || !p.archived) && p.name.toLowerCase().includes(wanted));
}

/** Two letters for the narrow project rail. @param {string} name */
export function initials(name) {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const text = words.length > 1 ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}` : (words[0] ?? "").slice(0, 2);
  return text.toUpperCase() || "?";
}

/** @param {ConfigPayload} config @param {string} providerId */
export const connectionsFor = (config, providerId) => config.connections.filter((c) => c.providerId === providerId);

/** The models a connection offers. @param {ConfigPayload} config @param {string} connectionId */
export function modelsFor(config, connectionId) {
  const connection = config.connections.find((c) => c.id === connectionId);
  if (!connection) return [];
  const provider = config.providers.find((p) => p.id === connection.providerId);
  return (provider?.models ?? []).filter((m) => connection.models.includes(m.id));
}

/** @param {ConfigPayload} config @param {string} providerId @param {string} modelId */
export const effortsFor = (config, providerId, modelId) => config.providers.find((p) => p.id === providerId)?.models.find((m) => m.id === modelId)?.efforts ?? [];

/** Keeps the effort if the model offers it; otherwise automatic, a middle one, or none. @param {Array<{ id: string }>} efforts @param {string | null} wanted */
function effortFrom(efforts, wanted) {
  const has = (/** @type {string | null} */ id) => efforts.some((e) => e.id === id);
  if (has(wanted)) return wanted;
  if (has("automatic")) return "automatic";
  if (has("auto")) return "auto";
  if (has("medium")) return "medium";
  return efforts[0]?.id ?? null;
}

/** @param {ConfigPayload} config @param {AgentChoice} choice @param {string} modelId @returns {AgentChoice} */
export function withModel(config, choice, modelId) {
  return { ...choice, modelId, effort: effortFrom(effortsFor(config, choice.providerId, modelId), choice.effort) };
}

/** @param {ConfigPayload} config @param {AgentChoice} choice @param {string} connectionId @returns {AgentChoice} */
export function withConnection(config, choice, connectionId) {
  const models = modelsFor(config, connectionId);
  const model = models.find((m) => m.id === choice.modelId) ?? models[0];
  return withModel(config, { ...choice, connectionId }, model?.id ?? (connectionId === "" ? "" : choice.modelId));
}

/** @param {ConfigPayload} config @param {AgentChoice} choice @param {string} providerId @returns {AgentChoice} */
export function withProvider(config, choice, providerId) {
  const all = connectionsFor(config, providerId);
  const connection = all.find((c) => c.status === "connected") ?? all[0];
  return withConnection(config, { ...choice, providerId, modelId: "" }, connection?.id ?? "");
}

/** Why the choice cannot be applied, or null. @param {ConfigPayload} config @param {AgentChoice} choice */
export function choiceProblem(config, choice) {
  const connection = config.connections.find((c) => c.id === choice.connectionId);
  if (!connection) return "This provider has no connection yet. Add one under Providers.";
  if (connection.status !== "connected") return `${connection.name} is not connected.`;
  if (!modelsFor(config, connection.id).some((m) => m.id === choice.modelId)) return "Choose a model this connection offers.";
  return null;
}

/** @typedef {import("../../src/ui/model.js").ProviderView} ProviderView */
/** @typedef {import("../../src/ui/model.js").MethodView} MethodView */
/** @typedef {import("../../src/ui/model.js").ConnectionView} ConnectionView */

/** @type {Record<string, string>} */
export const BILLING_LABEL = { local: "Local, no charge", subscription: "Subscription", usage: "Usage billed", credits: "Paid credits", unknown: "Billing unknown" };

/** @param {string} label @param {"ok" | "idle" | "waiting" | "working" | "bad"} tone */
const state = (label, tone) => ({ label, tone });

/**
 * One of the six statuses a connection can show.
 * @param {{ provider: ProviderView | undefined, connection: ConnectionView | undefined, testing: boolean, missing: string[] }} s
 */
export function connectionState({ provider, connection, testing, missing }) {
  if (testing) return state("Testing.", "working");
  if (missing.length) return state("Configuration required.", "waiting");
  if (!provider) return state("Unavailable.", "bad");
  if (!connection) return state("Disconnected.", "idle");
  if (!provider.methods.some((m) => m.id === connection.method)) return state("Unavailable.", "bad");
  if (connection.status === "failed") return state("Failed.", "bad");
  if (connection.status !== "connected") return state("Disconnected.", "idle");
  if (connection.standIn) return state("Simulated stand-in, no account.", "idle");
  return connection.models.length ? state("Connected (simulated).", "ok") : state("Unavailable.", "bad");
}

/** What still has to be typed before a test can run. @param {MethodView} method @param {Record<string, unknown>} draft */
export function missingFields(method, draft) {
  const blank = (/** @type {string} */ key) => String(draft[key] ?? "").trim() === "";
  return [...(blank("name") ? ["Connection name"] : []), ...method.fields.filter((f) => f.required && blank(f.id)).map((f) => f.label)];
}

/**
 * The models a connection reports, with each kind of information kept in its own field. A real connector would fill the
 * same shape from the provider's own catalogue.
 * @param {ProviderView} provider @param {ConnectionView} connection
 */
export function catalogueRows(provider, connection) {
  return connection.models.map((id) => {
    const m = provider.models.find((x) => x.id === id);
    return {
      provider: provider.name,
      connection: connection.name,
      model: m?.name ?? id,
      identifier: m?.identifier ?? "not in the catalogue",
      reasoning: !m ? "Unknown" : m.efforts.length ? m.efforts.map((e) => e.label).join(", ") : "Not adjustable",
      billing: BILLING_LABEL[connection.billing?.[id] ?? m?.billing ?? "unknown"] ?? BILLING_LABEL.unknown,
    };
  });
}
