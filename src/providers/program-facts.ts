/**
 * What NEXUS reads of a provider's program without running a task, and what it tells the owner about it: the version and sign-in Codex prints,
 * Ollama's address on this computer and its list of models, and the note shown beside a Codex consent. Pure: nothing here starts, sends or
 * reads anything. The catalogue and the look for providers use it, and so do the adapters; only the provider service builds an adapter.
 */
import type { BillingSource } from "./types.ts";

/**
 * What the shared Standard Mode text does not say of Codex, shown beside it wherever the owner consents to a Codex connection. The shared text is
 * left as it is (it is what the accepted Claude Code connections were made against).
 */
export const CODEX_STANDARD_NOTE: readonly string[] = [
  "Codex is started so that it asks nobody (its approval policy is \"never\"). None of its permission prompts is in force in a NEXUS run, and no prompt reaches you.",
  "What holds it is Codex's own sandbox, which NEXUS selects when it starts Codex: read-only for an Architect or a Reviewer, the project folder for an Implementer that may run commands or edit. NEXUS does not see or test that sandbox.",
  "Codex reads files by running commands. NEXUS records that a command ran, not which command or what it did.",
  "Codex does not report which model answered, which tools it has, or what a run cost. NEXUS records the model it asked for, and token counts.",
];
/** The version in what `codex --version` prints. UNVERIFIED: the vendor documents the flag and not its output, so any dotted number in it is taken. */
export const codexVersion = (printed: string): string | null => printed.match(/(\d{1,6}\.\d{1,6}(?:\.\d{1,6}){0,2})/)?.[1] ?? null;
/**
 * What pays, from what `codex login status` prints. UNVERIFIED: the vendor documents that the command shows "the active authentication method"
 * and exits 0 when credentials are present, and not its words. Anything not recognised is unknown, and an unknown source runs nothing.
 */
export function codexBilling(status: { code: number | null; out: string }): BillingSource {
  if (status.code !== 0) return "unknown";
  if (/api[ -]?key/i.test(status.out)) return "api-key";
  return /chatgpt/i.test(status.out) ? "subscription" : "unknown";
}

export const OLLAMA_ENDPOINT = "http://127.0.0.1:11434";
export interface HttpReply { status: number; json: unknown }
/** One request to Ollama. `body` absent: GET. Rejects when nothing answers. The adapter is GIVEN this: it has no way to reach a network itself (runner/ollama-http.ts). */
export type OllamaHttp = (path: string, body: unknown | undefined, signal: AbortSignal) => Promise<HttpReply>;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown, max = 300): string => (typeof v === "string" ? v : "").slice(0, max);
const whole = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export interface OllamaModel { name: string; remote: boolean; size: number; family: string; parameters: string }
/** The models Ollama says it has. One that is served elsewhere (Ollama's cloud) is marked, and is never called local. */
export function ollamaModels(tags: unknown): OllamaModel[] {
  const list = obj(tags).models;
  if (!Array.isArray(list)) return [];
  return list.map(obj).filter((m) => typeof m.name === "string" && m.name !== "").map((m) => {
    const name = m.name as string;
    const details = obj(m.details);
    return { name, remote: str(m.remote_host) !== "" || str(m.remote_model) !== "" || /(^|[:-])cloud$/i.test(name), size: whole(m.size), family: str(details.family, 60), parameters: str(details.parameter_size, 20) };
  });
}

