/**
 * Stored workspace configuration (NEXUS-04A): simulated connections, per-project teams, team presets and limits. It lives
 * under keys in the existing database's meta table, so there is still one store and no schema change.
 *
 * No connection is ever opened. No field can hold a credential: inputs are allow-listed, there is no key field, and text
 * that looks like a secret is refused rather than stored.
 */
import { randomBytes } from "node:crypto";
import type { Role } from "../agents.ts";
import { allRows, getRow, type Db } from "../db.ts";
import { canonicalJson } from "../digest.ts";
import { NexusError } from "../errors.ts";
import { billedAs, chargeable, modelById, providerById } from "./catalogue.ts";
import { inferenceAt } from "../effort/exempt.ts";
import { AUTOMATIC, isLevel } from "../effort/policy.ts";
import type { Billing, AgentConfig, Connection, ConnectionStatus, FieldId, Limits, MethodId, Preset, ProjectSettings, ProjectTeam, Team } from "./types.ts";

export const ROLES: readonly Role[] = ["architect", "implementer", "reviewer"];
const invalid = (message: string) => new NexusError("INVALID_INPUT", message);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const newId = (prefix: string) => `${prefix}-${randomBytes(4).toString("hex")}`;

export function readJson<T>(db: Db, key: string): T | null {
  const row = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", key);
  return row ? (JSON.parse(row.value) as T) : null; // only this module and limits.ts write these keys
}
export function writeJson(db: Db, key: string, value: unknown): void {
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
}

// ---- text that may be stored ------------------------------------------------------------------------------------------

/** Shapes of common secrets. A match is refused; this is a guard against mistakes, not a detector of every secret. */
const SECRET = /\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAIza[0-9A-Za-z_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.|-----BEGIN|\b[A-Za-z0-9+/_-]{40,}\b/;

/** Refuses text shaped like a secret, wherever the owner can type something that will be stored. */
export function refuseSecret(value: string, what: string): string {
  if (SECRET.test(value)) throw invalid(`${what} looks like a credential; this demonstration accepts none`);
  return value;
}
/** For a halt, which must never be refused: the reason as given, or the fallback if it cannot be kept. */
export function safeReason(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" && !SECRET.test(value) ? value.trim().slice(0, 200) : fallback;
}

function plain(value: unknown, what: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max || /[\u0000-\u001f]/.test(value)) throw invalid(`${what} must be 1 to ${max} characters of plain text`);
  if (SECRET.test(value)) throw invalid(`${what} looks like a credential; this demonstration accepts none`);
  return value.trim();
}

function endpointOf(value: unknown): string {
  const text = plain(value, "the endpoint address", 200);
  let url: URL;
  try { url = new URL(text); } catch { throw invalid("the endpoint address is not a web address"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw invalid("the endpoint address must start with http or https");
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") throw invalid("the endpoint address must not carry a user, password, query or fragment");
  return text;
}

// ---- connections ------------------------------------------------------------------------------------------------------

const CONNECTIONS = "ws_connections";

function demo(id: string, providerId: string, name: string, method: MethodId, status: ConnectionStatus = "connected", fields: Connection["fields"] = {}): Connection {
  const ok = status === "connected";
  return { id, providerId, name, method, fields, status, statusDetail: ok ? "Simulated test passed" : "Simulated: server not reachable", models: ok ? providerById(providerId)!.models.map((m) => m.id) : [] };
}
/** The synthetic connections offered until the owner changes them. They belong to no real account. */
const DEMO_CONNECTIONS: Connection[] = [
  demo("openai-personal", "openai", "OpenAI - Personal account", "sign-in"),
  demo("openai-company", "openai", "OpenAI - Company account", "api-key"),
  demo("anthropic-personal", "anthropic", "Anthropic - Personal subscription", "cli"),
  demo("anthropic-dev", "anthropic", "Anthropic - Development API", "api-key"),
  demo("ollama-local", "ollama", "Ollama - Local workstation", "local", "connected", { endpoint: "http://localhost:11434" }),
  demo("ollama-home", "ollama", "Ollama - Home server", "local", "failed", { endpoint: "http://home-server.test:11434" }),
];

const standIn = (id: string, providerId: string, name: string, method: MethodId): Connection =>
  ({ ...demo(id, providerId, `${name} (simulated, no account)`, method), statusDetail: "Simulated: no account is connected and no request is made", standIn: true });

/**
 * For an operational installation: nothing offered there may pass for an account that is signed in, and there are no
 * demonstration presets. Only what the default team needs, named for what it is. What the owner has saved is kept.
 */
export function useStandInConnections(db: Db): void {
  if (readJson(db, CONNECTIONS) === null) writeJson(db, CONNECTIONS, [standIn("openai-personal", "openai", "OpenAI", "sign-in"), standIn("anthropic-personal", "anthropic", "Anthropic", "cli")]);
  if (readJson(db, "ws_presets") === null) writeJson(db, "ws_presets", []);
  retireDemoEntries(db);
}

/**
 * An operational database that saved a connection or a preset before it had stand-ins kept the demonstration's whole lists
 * with it (R12). What is still exactly as the demonstration made it is taken out; a connection that a team or a preset
 * refers to becomes a stand-in under the same id, so that what was configured still works. What the owner changed stays.
 */
function retireDemoEntries(db: Db): void {
  const presets = listPresets(db);
  const kept = presets.filter((p) => !DEMO_PRESETS.some((d) => canonicalJson(d) === canonicalJson(p)));
  if (kept.length !== presets.length) writeJson(db, PRESETS, kept);

  // The model list comes from the catalogue, which may since have changed; everything the owner could choose is compared.
  const chosen = ({ models: _models, ...rest }: Connection): string => canonicalJson(rest);
  const demonstration = new Set(DEMO_CONNECTIONS.map(chosen));
  const connections = listConnections(db);
  if (!connections.some((c) => demonstration.has(chosen(c)))) return;
  const projectTeams = allRows<{ value: string }>(db, "SELECT value FROM meta WHERE key LIKE 'ws\\_team:%' ESCAPE '\\'").map((r) => (JSON.parse(r.value) as ProjectTeam).team);
  const used = new Set([DEFAULT_TEAM, ...kept.map((p) => p.team), ...projectTeams].flatMap((team) => ROLES.map((role) => team[role].connectionId)));
  const counted = new Map<string, number>();
  writeJson(db, CONNECTIONS, connections.flatMap((c) => {
    if (!demonstration.has(chosen(c))) return [c];
    if (!used.has(c.id)) return [];
    const nth = (counted.get(c.providerId) ?? 0) + 1;
    counted.set(c.providerId, nth);
    const provider = providerById(c.providerId)?.name ?? c.providerId;
    return [standIn(c.id, c.providerId, nth === 1 ? provider : `${provider} ${nth}`, c.method)];
  }));
}

export const listConnections = (db: Db): Connection[] => readJson<Connection[]>(db, CONNECTIONS) ?? DEMO_CONNECTIONS.map((c) => structuredClone(c));
export const connectionById = (db: Db, id: string): Connection | undefined => listConnections(db).find((c) => c.id === id);

const INPUT_KEYS = ["id", "providerId", "name", "method", "fields", "outcome"];

/** Validates a connection request and performs the deterministic simulated test. Stores nothing. */
export function testConnection(input: unknown): Omit<Connection, "id"> {
  if (!isRecord(input) || Object.keys(input).some((k) => !INPUT_KEYS.includes(k))) throw invalid("only the connection fields shown in the dialog are accepted");
  const provider = providerById(String(input.providerId));
  if (!provider) throw invalid("unknown provider");
  const method = provider.methods.find((m) => m.id === input.method);
  if (!method) throw invalid(`${provider.name} has no such connection method in this demonstration`);
  const name = plain(input.name, "the connection name", 80);
  const given = input.fields ?? {};
  if (!isRecord(given) || Object.keys(given).some((k) => !method.fields.some((f) => f.id === k))) throw invalid("unknown connection field");
  const fields: Partial<Record<FieldId, string>> = {};
  for (const f of method.fields) {
    const v = given[f.id];
    if (v === undefined || v === "") {
      if (f.required) throw invalid(`${f.label} is required`);
      continue;
    }
    fields[f.id] = f.id === "endpoint" ? endpointOf(v) : plain(v, f.label, 80);
  }
  const outcome = input.outcome ?? "success";
  if (outcome !== "success" && outcome !== "failure") throw invalid("outcome must be success or failure");
  const ok = outcome === "success";
  return {
    providerId: provider.id, name, method: method.id, fields,
    status: ok ? "connected" : "failed", statusDetail: ok ? "Simulated test passed" : "Simulated failure, as requested",
    models: ok ? provider.models.map((m) => m.id) : [],
  };
}

export function saveConnection(db: Db, input: unknown): Connection {
  const tested = testConnection(input);
  const id = isRecord(input) && typeof input.id === "string" ? input.id : null;
  const all = listConnections(db);
  if (id !== null && !all.some((c) => c.id === id)) throw new NexusError("CONNECTION_NOT_FOUND", "that connection no longer exists");
  if (all.some((c) => c.id !== id && c.name.toLowerCase() === tested.name.toLowerCase())) throw invalid("another connection already has that name");
  if (id === null && all.length >= 50) throw invalid("there are too many connections");
  const saved: Connection = { id: id ?? newId("conn"), ...tested };
  const before = all.find((c) => c.id === id);
  // A decision was made for what paid then. Forgotten first: a stop between the two writes only asks the owner again.
  if (before && (before.method !== saved.method || before.providerId !== saved.providerId || before.fields.endpoint !== saved.fields.endpoint)) forgetChargeable(db, saved.id);
  writeJson(db, CONNECTIONS, id === null ? [...all, saved] : all.map((c) => (c.id === id ? saved : c)));
  return saved;
}

export function removeConnection(db: Db, id: string): void {
  const all = listConnections(db);
  if (!all.some((c) => c.id === id)) throw new NexusError("CONNECTION_NOT_FOUND", "that connection no longer exists");
  writeJson(db, CONNECTIONS, all.filter((c) => c.id !== id));
}

// ---- agent configuration and teams ------------------------------------------------------------------------------------

/** Why this choice cannot be used, or null when it can. */
export function configProblem(connections: Connection[], c: AgentConfig): string | null {
  const connection = connections.find((x) => x.id === c.connectionId);
  if (!connection) return "the connection no longer exists";
  if (connection.providerId !== c.providerId) return "the connection belongs to another provider";
  if (connection.status !== "connected") return `${connection.name} is not connected`;
  const model = modelById(c.providerId, c.modelId);
  if (!model || !connection.models.includes(c.modelId)) return "the model is not offered by this connection";
  if (model.efforts.length === 0) return c.effort === null ? null : `${model.name} has no effort setting`;
  // NEXUS chooses per task, among the levels the model takes (NEXUS-10). A provider's own "auto" is one of its settings.
  if (c.effort === AUTOMATIC && model.efforts.some(isLevel)) return null;
  return c.effort !== null && model.efforts.includes(c.effort) ? null : `${model.name} does not offer that effort level`;
}

export function teamProblems(db: Db, team: Team): Partial<Record<Role, string>> {
  const connections = listConnections(db);
  const out: Partial<Record<Role, string>> = {};
  for (const role of ROLES) {
    const problem = configProblem(connections, team[role]);
    if (problem) out[role] = problem;
  }
  return out;
}

/** One role's configuration from untrusted input, validated against the current connections. */
export function parseChoice(connections: Connection[], role: Role, v: unknown): AgentConfig {
  if (!isRecord(v) || Object.keys(v).some((k) => !["providerId", "connectionId", "modelId", "effort"].includes(k))) throw invalid(`the ${role} configuration is incomplete`);
  const { providerId, connectionId, modelId, effort } = v;
  if (typeof providerId !== "string" || typeof connectionId !== "string" || typeof modelId !== "string" || !(effort === null || typeof effort === "string")) throw invalid(`the ${role} configuration is incomplete`);
  const config = { providerId, connectionId, modelId, effort };
  const problem = configProblem(connections, config);
  if (problem) throw invalid(`${role}: ${problem}`);
  return config;
}

/** A team from untrusted input, fully validated against the current connections. */
export function parseTeam(db: Db, value: unknown): Team {
  if (!isRecord(value) || Object.keys(value).length !== 3) throw invalid("a team needs exactly an architect, an implementer and a reviewer");
  const connections = listConnections(db);
  const one = (role: Role): AgentConfig => parseChoice(connections, role, value[role]);
  return { architect: one("architect"), implementer: one("implementer"), reviewer: one("reviewer") };
}

const c = (providerId: string, connectionId: string, modelId: string, effort: string | null): AgentConfig => ({ providerId, connectionId, modelId, effort });
const CODEX = c("openai", "openai-personal", "codex", "medium");
const SONNET = c("anthropic", "anthropic-personal", "claude-sonnet", "medium");
const AUTO = (chosen: AgentConfig): AgentConfig => ({ ...chosen, effort: AUTOMATIC });
const FABLE = c("anthropic", "anthropic-personal", "claude-fable", "high");
const OPUS = c("anthropic", "anthropic-personal", "claude-opus", "high");
const QWEN = c("ollama", "ollama-local", "qwen-coder", null);

/**
 * What a new project is given (`giveDefaultTeam`). Nothing chargeable is selected by default (NEXUS-08, D9): a model that
 * could cost something is the owner's own, recorded choice. Until NEXUS-08 the reviewer was a paid-credit model.
 */
export const DEFAULT_TEAM: Team = { architect: AUTO(CODEX), implementer: AUTO(SONNET), reviewer: AUTO(OPUS) };
/**
 * What a project that never had a team saved has always used. It stays so: a change of the default is not a change of a
 * project that exists.
 */
const UNSAVED_TEAM: Team = { architect: CODEX, implementer: SONNET, reviewer: OPUS };

const DEMO_PRESETS: Preset[] = [
  { id: "preset-mixed", name: "Mixed Provider Team", team: { architect: CODEX, implementer: SONNET, reviewer: c("ollama", "ollama-local", "llama-3.1-8b", null) } },
  { id: "preset-anthropic", name: "Anthropic Team", team: { architect: OPUS, implementer: SONNET, reviewer: OPUS } },
  { id: "preset-openai", name: "OpenAI Team", team: { architect: CODEX, implementer: CODEX, reviewer: c("openai", "openai-company", "gpt-general", "high") } },
  { id: "preset-local", name: "Local AI Team", team: { architect: c("ollama", "ollama-local", "llama-3.1-8b", null), implementer: QWEN, reviewer: c("ollama", "ollama-local", "mistral-7b", null) } },
  { id: "preset-hybrid", name: "Hybrid Local and Cloud Team", team: { architect: CODEX, implementer: QWEN, reviewer: SONNET } },
];

const TEAM_KEY = (projectId: string) => `ws_team:${projectId}`;
export const readTeam = (db: Db, projectId: string): ProjectTeam => readJson<ProjectTeam>(db, TEAM_KEY(projectId)) ?? { team: structuredClone(UNSAVED_TEAM), presetName: null };
/** Puts the default on record for a project that is being made. */
export const giveDefaultTeam = (db: Db, projectId: string): void => writeJson(db, TEAM_KEY(projectId), { team: DEFAULT_TEAM, presetName: null } satisfies ProjectTeam);
export function saveTeam(db: Db, projectId: string, team: unknown, presetName: string | null = null): ProjectTeam {
  const saved: ProjectTeam = { team: parseTeam(db, team), presetName };
  writeJson(db, TEAM_KEY(projectId), saved);
  return saved;
}

/** Changes one role only, so that a broken role can be repaired while another still is. */
export function saveRole(db: Db, projectId: string, role: unknown, config: unknown): ProjectTeam {
  const target = ROLES.find((r) => r === role);
  if (!target) throw invalid("role must be architect, implementer or reviewer");
  const saved: ProjectTeam = { team: { ...readTeam(db, projectId).team, [target]: parseChoice(listConnections(db), target, config) }, presetName: null };
  writeJson(db, TEAM_KEY(projectId), saved);
  return saved;
}

// ---- chargeable models (NEXUS-08, D9) -------------------------------------------------------------------------------

export interface ChargeableDecision { at: string; by: string; assurance: string }
/** A role whose model could cost something, and the owner's decision to select it, if one is on record. */
export interface ChargeableChoice { role: Role; providerName: string; modelName: string; billing: string; decided: ChargeableDecision | null }
type Recorded = Partial<Record<Role, AgentConfig & ChargeableDecision>>;
const CHARGEABLE_KEY = (projectId: string) => `ws_chargeable:${projectId}`;

/** How one choice is billed: by its model, and by what its connection pays with. */
export function billingOf(connections: readonly Connection[], config: AgentConfig): Billing {
  const model = modelById(config.providerId, config.modelId);
  if (!model) return "unknown";
  const connection = connections.find((c) => c.id === config.connectionId);
  if (!connection) return model.billing;
  // A "local" entry pointed somewhere else is somebody's service: who bills it is not known (NEXUS-10).
  const kind = providerById(connection.providerId)?.kind;
  if (kind === "local" && inferenceAt(kind, connection.fields.endpoint) === "hosted") return "unknown";
  return billedAs(model.billing, connection.method);
}
export const isChargeable = (connections: readonly Connection[], config: AgentConfig): boolean => chargeable(billingOf(connections, config));

/** Written only where the owner was told what the choice means and made it. It permits nothing by itself. */
export function recordChargeable(db: Db, projectId: string, roles: readonly Role[], decision: ChargeableDecision): void {
  const team = readTeam(db, projectId).team;
  const connections = listConnections(db);
  const recorded = readJson<Recorded>(db, CHARGEABLE_KEY(projectId)) ?? {};
  for (const role of roles) if (isChargeable(connections, team[role])) recorded[role] = { ...team[role], ...decision };
  writeJson(db, CHARGEABLE_KEY(projectId), recorded);
}

/** Every recorded decision about a choice on this connection, in every project, is taken away. */
function forgetChargeable(db: Db, connectionId: string): void {
  for (const row of allRows<{ key: string; value: string }>(db, "SELECT key, value FROM meta WHERE key LIKE 'ws\\_chargeable:%' ESCAPE '\\'")) {
    const recorded = JSON.parse(row.value) as Recorded;
    const kept = Object.fromEntries(Object.entries(recorded).filter(([, held]) => held.connectionId !== connectionId));
    if (Object.keys(kept).length !== Object.keys(recorded).length) writeJson(db, row.key, kept);
  }
}

export function chargeableChoices(db: Db, projectId: string): ChargeableChoice[] {
  const team = readTeam(db, projectId).team;
  const recorded = readJson<Recorded>(db, CHARGEABLE_KEY(projectId)) ?? {};
  const connections = listConnections(db);
  return ROLES.filter((role) => isChargeable(connections, team[role])).map((role) => {
    const now = team[role];
    const held = recorded[role];
    const same = held !== undefined && held.providerId === now.providerId && held.connectionId === now.connectionId && held.modelId === now.modelId;
    const model = modelById(now.providerId, now.modelId);
    return {
      role, providerName: providerById(now.providerId)?.name ?? now.providerId, modelName: model?.name ?? now.modelId, billing: billingOf(connections, now),
      decided: same ? { at: held.at, by: held.by, assurance: held.assurance } : null,
    };
  });
}

const PRESETS = "ws_presets";
export const listPresets = (db: Db): Preset[] => readJson<Preset[]>(db, PRESETS) ?? structuredClone(DEMO_PRESETS);
export function savePreset(db: Db, input: { id?: unknown; name?: unknown; team?: unknown }): Preset {
  const name = plain(input.name, "the preset name", 60);
  const team = parseTeam(db, input.team);
  const all = listPresets(db);
  const id = typeof input.id === "string" ? input.id : null;
  if (id !== null && !all.some((p) => p.id === id)) throw new NexusError("PRESET_NOT_FOUND", "that preset no longer exists");
  if (all.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) throw invalid("another preset already has that name");
  if (id === null && all.length >= 50) throw invalid("there are too many presets");
  const saved: Preset = { id: id ?? newId("preset"), name, team };
  writeJson(db, PRESETS, id === null ? [...all, saved] : all.map((p) => (p.id === id ? saved : p)));
  return saved;
}
export function removePreset(db: Db, id: string): void {
  writeJson(db, PRESETS, listPresets(db).filter((p) => p.id !== id));
}
/** Copies the preset's team into the project. Later changes to the preset do not follow. */
export function applyPreset(db: Db, projectId: string, presetId: string): ProjectTeam {
  const preset = listPresets(db).find((p) => p.id === presetId);
  if (!preset) throw new NexusError("PRESET_NOT_FOUND", "that preset no longer exists");
  return saveTeam(db, projectId, preset.team, preset.name);
}

// ---- limits -----------------------------------------------------------------------------------------------------------

export const DEFAULT_LIMITS: Limits = { maxActiveProjects: 4, maxAgentSlots: 4, providerSlots: 3, maxRunsTotal: null, budgetUnits: 100 };
export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = { archived: false, agentSlots: 2, maxRuns: null, budgetUnits: 25 };
const LEAST: Limits = { maxActiveProjects: 1, maxAgentSlots: 1, providerSlots: 1, maxRunsTotal: 0, budgetUnits: 0 };

function numbers<T extends object>(base: T, patch: unknown, least: Partial<Record<string, number>>): T {
  if (!isRecord(patch)) throw invalid("limits must be an object");
  const out = new Map<string, unknown>(Object.entries(base));
  for (const [k, v] of Object.entries(patch)) {
    const min = Object.hasOwn(least, k) ? least[k] : undefined;
    if (min === undefined) throw invalid(`${k} is not a limit`);
    // A count of runs can be taken away again.
    if (v === null && (k === "maxRunsTotal" || k === "maxRuns")) { out.set(k, null); continue; }
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > 100_000) throw invalid(`${k} must be a whole number of at least ${min}`);
    out.set(k, v);
  }
  return Object.fromEntries(out) as T; // every key was taken from `base` or checked against `least`, which names only numeric fields of T
}

/**
 * What is stored, less a run count nobody chose: before RUN_COUNTS a saved record carried the built-in 100 or 500 beside whatever was
 * changed. A record written since carries the mark, and every number in it is the owner's.
 */
function stored<T>(db: Db, key: string, field: string, old: number): Partial<T> {
  const { [RUN_COUNTS]: marked, ...kept } = (readJson<Record<string, unknown>>(db, key) ?? {}) as Record<string, unknown>;
  if (marked !== true && kept[field] === old) delete kept[field];
  return kept as Partial<T>;
}
const RUN_COUNTS = "runCountsChosen";
export const readLimits = (db: Db): Limits => ({ ...DEFAULT_LIMITS, ...stored<Limits>(db, "ws_limits", "maxRunsTotal", 500) });
export function saveLimits(db: Db, patch: unknown): Limits {
  const next = numbers<Limits>(readLimits(db), patch, { ...LEAST } as Partial<Record<string, number>>);
  writeJson(db, "ws_limits", { ...next, [RUN_COUNTS]: true });
  return next;
}
const SETTINGS_KEY = (projectId: string) => `ws_settings:${projectId}`;
export const readProjectSettings = (db: Db, projectId: string): ProjectSettings => ({ ...DEFAULT_PROJECT_SETTINGS, ...stored<ProjectSettings>(db, SETTINGS_KEY(projectId), "maxRuns", 100) });
export function saveProjectSettings(db: Db, projectId: string, patch: unknown): ProjectSettings {
  if (!isRecord(patch)) throw invalid("limits must be an object");
  const { budgetUsd: money, ...counts } = patch;
  const { budgetUsd: before, ...current } = readProjectSettings(db, projectId);
  // The money limit is an amount, not a count, and can be taken away again (null).
  if (money !== undefined && money !== null && (typeof money !== "number" || !Number.isFinite(money) || money < 0 || money > 1_000_000)) throw invalid("the money limit must be an amount in US dollars from 0 to 1000000, or empty for none");
  const budgetUsd = money === undefined ? before : money ?? undefined;
  const next: ProjectSettings = { ...numbers<Omit<ProjectSettings, "budgetUsd">>(current, counts, { agentSlots: 1, maxRuns: 0, budgetUnits: 0 }), ...(budgetUsd === undefined ? {} : { budgetUsd }) };
  writeJson(db, SETTINGS_KEY(projectId), { ...next, [RUN_COUNTS]: true });
  return next;
}
export function setArchived(db: Db, projectId: string, archived: boolean): void {
  writeJson(db, SETTINGS_KEY(projectId), { ...readProjectSettings(db, projectId), archived, [RUN_COUNTS]: true });
}
