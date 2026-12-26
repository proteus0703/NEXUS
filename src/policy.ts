/**
 * Engineering limits the owner may set for a project. Each value is a whole number or null for none, and none is the default: the provider's
 * program then runs as it does by itself. Correction cycles alone have a default of their own, five, which the owner may raise or remove:
 * each one is another implementation, review and assessment, and nothing else ends a run of them. A project's stored config is not rewritten; what the owner changes is kept beside it, under a key
 * of the meta table. A provider's own limits, the money limits, stream and resource safeguards and every consent are not here.
 */
import { getRow, type Db } from "./db.ts";
import { NexusError } from "./errors.ts";

export interface ExecutionPolicy {
  /** Turns one run of a provider's program is started with. Reaching it continues the step; it does not end the assignment. */
  maxTurnsPerRun: number | null;
  /** Agent runs one assignment may take before it waits. */
  maxAgentRuns: number | null;
  /** Attempts at one step before each further one needs the owner's approval to count. */
  maxStepAttempts: number | null;
  /** Review and correction rounds before the owner is asked. */
  maxCorrectionCycles: number | null;
}
export type PolicyKey = keyof ExecutionPolicy;
export const POLICY_KEYS: readonly PolicyKey[] = ["maxTurnsPerRun", "maxAgentRuns", "maxStepAttempts", "maxCorrectionCycles"];
/** Where neither the owner nor the project's record sets a number. None at all is the owner's explicit choice. */
export const DEFAULT_CORRECTION_CYCLES = 5;
const LEAST: Record<PolicyKey, number> = { maxTurnsPerRun: 1, maxAgentRuns: 1, maxStepAttempts: 1, maxCorrectionCycles: 0 };
/** A change: a number, null for no limit, or "default" for no setting of the owner's: the project record's value, where it has one. */
export type PolicyChange = Partial<Record<PolicyKey, number | null | "default">>;

export const policyKey = (projectId: string): string => `exec_policy:${projectId}`;
export const policySet = (db: Db, projectId: string): Partial<ExecutionPolicy> => {
  const row = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", policyKey(projectId));
  return row ? (JSON.parse(row.value) as Partial<ExecutionPolicy>) : {}; // written only by the engine
};

/** What earlier versions wrote into every project by themselves. No page or command changed them, so they are nobody's decision. */
const LEGACY: Record<PolicyKey | "runTimeoutMs", readonly number[]> = {
  maxTurnsPerRun: [20, 40], maxAgentRuns: [20], maxStepAttempts: [2], maxCorrectionCycles: [2], runTimeoutMs: [30_000, 600_000],
};
export type StoredLimits = Partial<Record<PolicyKey | "runTimeoutMs", number | null>> & { limitsFormat?: number };
/** The value a project's record sets, or null. A record without `limitsFormat` is an earlier version's, whose own defaults count as none. */
export function recorded(config: StoredLimits, key: PolicyKey | "runTimeoutMs"): number | null {
  const value = config[key] ?? null;
  return value !== null && config.limitsFormat === undefined && LEGACY[key].includes(value) ? null : value;
}

/** Whether the correction limit in force is the default, which nobody chose. */
export const defaultedCorrections = (db: Db, project: { id: string; config: StoredLimits }): boolean =>
  !Object.hasOwn(policySet(db, project.id), "maxCorrectionCycles") && recorded(project.config, "maxCorrectionCycles") === null;

export function effectivePolicy(db: Db, project: { id: string; config: StoredLimits }): ExecutionPolicy {
  const set = policySet(db, project.id);
  const of = (key: PolicyKey): number | null => (Object.hasOwn(set, key) ? set[key]! : recorded(project.config, key));
  return { maxTurnsPerRun: of("maxTurnsPerRun"), maxAgentRuns: of("maxAgentRuns"), maxStepAttempts: of("maxStepAttempts"),
    maxCorrectionCycles: defaultedCorrections(db, project) ? DEFAULT_CORRECTION_CYCLES : of("maxCorrectionCycles") };
}
/** For comparing a count against a limit: with none, nothing reaches it. */
export const bounded = (value: number | null): number => value ?? Number.POSITIVE_INFINITY;

export function parsePolicyChange(input: unknown): PolicyChange {
  const bad = (why: string) => new NexusError("INVALID_INPUT", why);
  if (typeof input !== "object" || input === null || Array.isArray(input) || Object.keys(input).length === 0) throw bad("name at least one limit to change");
  const out: PolicyChange = {};
  for (const [key, value] of Object.entries(input)) {
    if (!(POLICY_KEYS as readonly string[]).includes(key)) throw bad(`there is no limit called ${key.slice(0, 40)}`);
    const least = LEAST[key as PolicyKey];
    if (value !== null && value !== "default" && (typeof value !== "number" || !Number.isInteger(value) || value < least || !Number.isSafeInteger(value))) {
      throw bad(`${key} must be a whole number of at least ${least}, "no limit" or "default"`);
    }
    out[key as PolicyKey] = value as number | null | "default";
  }
  return out;
}
