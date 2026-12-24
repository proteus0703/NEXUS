/**
 * The demonstration provider catalogue. These are presentation and configuration candidates: no integration with any of
 * them exists or has been verified, and the model names, effort levels and billing categories are illustrative.
 * A real connector would replace a provider's entry; nothing else in the workspace depends on these particular values.
 */
import type { BillingSource } from "../providers/types.ts";
import type { Billing, FieldDef, MethodDef, MethodId, ModelDef, ProviderDef } from "./types.ts";

const endpoint = (placeholder: string): FieldDef => ({ id: "endpoint", label: "Endpoint address", placeholder, required: true });

const METHOD: Record<MethodId, Omit<MethodDef, "fields" | "verified">> = {
  "sign-in": { id: "sign-in", label: "Sign in with provider", explanation: "A future connector could open the provider's own sign-in. Nothing is opened here." },
  cli: { id: "cli", label: "Use an authenticated CLI", explanation: "A future connector could use a command-line tool you have already signed in to. No tool is run here." },
  "api-key": { id: "api-key", label: "API key", explanation: "A future connector would keep a key in the operating system's secure store. Here a demonstration value stands in, and real keys are not accepted." },
  local: { id: "local", label: "Local endpoint", explanation: "A future connector could talk to a model server on your own computer or network. No request is sent here." },
  custom: { id: "custom", label: "Compatible endpoint", explanation: "A future connector could use a service that speaks a compatible protocol. No request is sent here." },
};
const method = (id: MethodId, fields: FieldDef[] = []): MethodDef => ({ ...METHOD[id], fields, verified: false });

const FULL = ["low", "medium", "high", "max"];
type Entry = Omit<ModelDef, "identifier">;
const model = (id: string, name: string, billing: Billing, efforts: string[], capabilities: string[] = ["code"], note?: string): Entry => ({ id, name, billing, efforts, capabilities, ...(note ? { note } : {}) });

/** Whether using a model could cost something beyond what is already paid for. Unknown counts as chargeable. */
export const chargeable = (billing: Billing): boolean => billing === "usage" || billing === "credits" || billing === "unknown";

/** What a choice is billed as: what pays decides. An API key is paid by use, whatever plan covers the model otherwise. */
export const billedAs = (model: Billing, method: MethodId): Billing => (method === "api-key" && model === "subscription" ? "usage" : model);

/** What a provider program may report it is billed to, in the same terms: a subscription's allowance is not a charge. */
export const billedSource = (source: BillingSource): Billing =>
  source === "usage-credits" ? "credits" : source === "api-key" || source === "cloud-provider" ? "usage" : source;
/** Whether a run on a provider connection could cost money: by anything its program is allowed to be billed to. */
export const chargeableConnection = (connection: { billingAllowed: readonly BillingSource[] }): boolean =>
  connection.billingAllowed.some((source) => chargeable(billedSource(source)));

export const EFFORT_LABEL: Record<string, string> = { automatic: "Automatic", auto: "Provider's automatic", low: "Low", medium: "Medium", high: "High", max: "Maximum" };
export const PAID_CREDITS_NOTE = "This model is listed as drawing paid usage credits. The listing is illustrative, not a statement about a vendor's billing.";

const LISTED: Array<Omit<ProviderDef, "models"> & { models: Entry[] }> = [
  { id: "openai", name: "OpenAI", kind: "cloud", methods: [method("sign-in"), method("cli"), method("api-key")], models: [
    model("codex", "ChatGPT Codex", "subscription", ["auto", "low", "medium", "high"], ["code", "tools", "reasoning"]),
    model("gpt-general", "GPT reasoning, general work", "usage", ["low", "medium", "high"], ["code", "tools"]),
    model("gpt-mini", "GPT compact, quick edits", "usage", [], ["code"]),
  ] },
  { id: "anthropic", name: "Anthropic", kind: "cloud", methods: [method("cli"), method("sign-in"), method("api-key")], models: [
    model("claude-opus", "Claude Opus", "subscription", FULL, ["code", "tools", "reasoning"]),
    model("claude-sonnet", "Claude Sonnet", "subscription", FULL, ["code", "tools", "reasoning"]),
    model("claude-fable", "Claude Fable", "credits", FULL, ["code", "tools", "reasoning"], PAID_CREDITS_NOTE),
    model("claude-haiku", "Claude Haiku", "subscription", [], ["code", "tools"]),
  ] },
  { id: "google", name: "Google Gemini", kind: "cloud", methods: [method("sign-in"), method("cli"), method("api-key")], models: [
    model("gemini-pro", "Gemini Pro", "usage", ["auto", "low", "high"], ["code", "tools", "reasoning"]),
    model("gemini-flash", "Gemini Flash", "usage", ["auto"], ["code"]),
  ] },
  { id: "copilot", name: "GitHub Copilot", kind: "cloud", methods: [method("sign-in"), method("cli")], models: [
    model("copilot-agent", "Copilot coding agent", "subscription", [], ["code", "tools"]),
    model("copilot-sonnet", "Claude Sonnet via Copilot", "subscription", ["low", "medium", "high"], ["code", "tools"]),
  ] },
  { id: "azure", name: "Microsoft Azure OpenAI", kind: "cloud", methods: [method("api-key", [endpoint("https://your-resource.example"), { id: "deployment", label: "Deployment name", placeholder: "demo-deployment", required: true }])], models: [
    model("azure-gpt", "GPT deployment on Azure", "usage", ["low", "medium", "high"], ["code", "tools"]),
  ] },
  { id: "deepseek", name: "DeepSeek", kind: "cloud", methods: [method("api-key")], models: [
    model("deepseek-chat", "DeepSeek Chat", "usage", [], ["code"]),
    model("deepseek-reasoner", "DeepSeek Reasoner", "usage", ["auto"], ["code", "reasoning"]),
  ] },
  { id: "openrouter", name: "OpenRouter", kind: "gateway", methods: [method("sign-in"), method("api-key")], models: [
    model("router-auto", "Router picks the model", "usage", [], ["code"]),
    model("router-llama", "Llama 70B via router", "usage", [], ["code"]),
  ] },
  { id: "ollama", name: "Ollama", kind: "local", methods: [method("local", [endpoint("http://localhost:11434")])], models: [
    model("llama-3.1-8b", "Llama 3.1 8B", "local", [], ["code"]),
    model("qwen-coder", "Qwen Coder", "local", [], ["code", "tools"]),
    model("mistral-7b", "Mistral 7B", "local", [], ["code"]),
  ] },
  { id: "lmstudio", name: "LM Studio", kind: "local", methods: [method("local", [endpoint("http://localhost:1234/v1")])], models: [
    model("lm-qwen", "Qwen Coder 14B in LM Studio", "local", [], ["code"]),
    model("lm-llama", "Llama 3.1 8B in LM Studio", "local", [], ["code"]),
  ] },
  { id: "custom", name: "Custom compatible endpoint", kind: "custom", methods: [method("custom", [endpoint("https://models.example/v1"), { id: "modelName", label: "Model name", placeholder: "my-model", required: false }])], models: [
    model("custom-model", "Model at your endpoint", "unknown", [], ["code"]),
  ] },
];

/** A connector's discovery would supply the identifier. These are marked so none can be mistaken for a real one. */
export const PROVIDERS: readonly ProviderDef[] = LISTED.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m, identifier: `simulated/${p.id}/${m.id}` })) }));

export const providerById = (id: string): ProviderDef | undefined => PROVIDERS.find((p) => p.id === id);
export const modelById = (providerId: string, modelId: string): ModelDef | undefined => providerById(providerId)?.models.find((m) => m.id === modelId);
/** Simulated cost of one run, in abstract units. It is not a price. */
export const UNITS: Record<Billing, number> = { local: 0, subscription: 0, usage: 1, credits: 2, unknown: 1 };
