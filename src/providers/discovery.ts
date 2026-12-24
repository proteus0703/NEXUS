/**
 * Looking for providers (NEXUS-15): one interface for every provider. For each, NEXUS asks the provider itself, on this computer, whether it is
 * there, which version it is, how it is signed in where it can say, and which models it has where it can say. Nothing here calls a model, and
 * nothing is sent anywhere but to the owner's own programs: a vendor's program is asked for its version, and Ollama is asked on its local address.
 *
 * What is found is laid over the built-in list (catalogue.ts): a new version or a new model needs no change to NEXUS. Where a provider has no
 * documented way to list its models (Claude Code, Codex), the built-in names stay and any other name can be typed in Expert mode.
 */
import { codexBilling, codexVersion, ollamaModels, type OllamaHttp } from "./program-facts.ts";
import type { FoundProvider, ModelDefinition } from "./catalogue.ts";

export interface Probes {
  /** Runs a vendor's program with these arguments and says what it printed. Rejects when the program is not there or cannot be run. */
  ask(program: "claude" | "codex", args: string[]): Promise<{ code: number | null; out: string }>;
  http: OllamaHttp;
  now(): string;
}

const why = (e: unknown): string => String((e as { message?: unknown })?.message ?? e).slice(0, 300);
const versionIn = (printed: string): string | null => /(\d{1,6}\.\d{1,6}(?:\.\d{1,6}){0,2})/.exec(printed)?.[1] ?? null;
const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

async function claude(p: Probes): Promise<FoundProvider> {
  const base = { providerId: "claude-code", at: p.now(), models: [] };
  try {
    const version = versionIn((await p.ask("claude", ["--version"])).out);
    return version === null ? { ...base, installed: true, version: null, note: "Claude Code is installed, but did not say which version it is." }
      : { ...base, installed: true, version, note: `Claude Code ${version} is installed. Whether you are signed in is seen when a run starts.` };
  } catch (e) { return { ...base, installed: false, version: null, note: `Claude Code was not found: ${why(e)}` }; }
}

async function codex(p: Probes): Promise<FoundProvider> {
  const base = { providerId: "codex", at: p.now(), models: [] };
  try {
    const version = codexVersion((await p.ask("codex", ["--version"])).out);
    if (version === null) return { ...base, installed: true, version: null, note: "Codex is installed, but did not say which version it is." };
    const billing = codexBilling(await p.ask("codex", ["login", "status"]));
    const signedIn = billing === "subscription" ? "signed in with ChatGPT (your plan's allowance)" : billing === "api-key" ? "signed in with an API key. NEXUS runs Codex only on a ChatGPT sign-in (your plan's allowance) and refuses a run that would be charged to a key, so Codex cannot be used as it is. In a terminal run: codex logout, then codex login, and choose Sign in with ChatGPT. Then press Look for providers" : "not signed in, as far as NEXUS can tell: open Codex and sign in";
    return { ...base, installed: true, version, signIn: billing === "subscription" ? "ok" : billing === "api-key" ? "incompatible" : "none", note: `Codex ${version} is installed, ${signedIn}.` };
  } catch (e) { return { ...base, installed: false, version: null, note: `Codex was not found: ${why(e)}` }; }
}

/** At most this many models are asked about one by one. */
const MAX_SHOWN = 60;
async function ollama(p: Probes): Promise<FoundProvider> {
  const base = { providerId: "ollama", at: p.now() };
  const signal = AbortSignal.timeout(8_000);
  try {
    const version = versionIn(String(obj((await p.http("/api/version", undefined, signal)).json).version ?? ""));
    if (version === null) return { ...base, installed: false, version: null, models: [], note: "Something answered on Ollama's address, but did not say which version of Ollama it is." };
    const listed = ollamaModels((await p.http("/api/tags", undefined, signal)).json).slice(0, MAX_SHOWN);
    const models: ModelDefinition[] = [];
    for (const m of listed) {
      // The reasoning settings a model takes, in its own words, where it says (POST /api/show: thinking.values).
      let efforts: string[] = [];
      try {
        const values = obj(obj((await p.http("/api/show", { model: m.name }, signal)).json).thinking).values;
        if (Array.isArray(values)) efforts = values.filter((v): v is string => typeof v === "string" && /^[a-z]{1,20}$/.test(v));
      } catch { /* a model that cannot be described is listed without settings */ }
      const about = [m.parameters, m.family].filter(Boolean).join(", ");
      models.push(m.remote
        ? { providerId: "ollama", id: m.name, name: `${m.name} (runs on Ollama's cloud, not on this computer)`, efforts, billing: "usage-credits", chargeable: true, reportsUsage: true }
        : { providerId: "ollama", id: m.name, name: about ? `${m.name} (${about})` : m.name, efforts, inference: "local", billing: "local", chargeable: false, reportsUsage: true });
    }
    return { ...base, installed: true, version, models, note: models.length ? `Ollama ${version} is running with ${models.length} model${models.length === 1 ? "" : "s"}.` : `Ollama ${version} is running, but has no models yet. Get one with: ollama pull <model>` };
  } catch { return { ...base, installed: false, version: null, models: [], note: "Ollama did not answer on this computer. Install and start Ollama, then look again." }; }
}

/** Every provider, asked at once. One that cannot be asked is reported as not found, with why; it never stops the others. */
export async function lookForProviders(p: Probes): Promise<FoundProvider[]> {
  return Promise.all([claude(p), codex(p), ollama(p)]);
}
