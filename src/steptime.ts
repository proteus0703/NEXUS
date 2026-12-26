/**
 * How long one agent step may run (NEXUS-08, D11): per project and role, never past the installation's maximum. Kept under
 * keys of the meta table, so existing records need no change: a project's stored runTimeoutMs keeps its meaning, as the
 * limit of every role that was not given one of its own.
 */
import type { Role } from "./agents.ts";
import { getRow, type Db } from "./db.ts";
import { NexusError } from "./errors.ts";
import { recorded, type StoredLimits } from "./policy.ts";

export const STEP_TIME_MIN_MS = 1_000;
/** No setting goes past a day: a step with no end is one that nothing bounds. */
export const STEP_TIME_CEILING_MS = 24 * 3_600_000;
/** The installation's maximum until the owner changes it. A step nobody set a time for gets this: a guard against a hung program, not a work limit. */
export const STEP_TIME_DEFAULT_MAX_MS = 4 * 3_600_000;
export const STEP_TIME_ROLES: readonly Role[] = ["architect", "implementer", "reviewer"];

export const STEP_TIME_MAX_KEY = "step_time_max";
export const stepTimeKey = (projectId: string): string => `step_time:${projectId}`;

/** What the owner has set for a project: for all its roles, and for one role. */
export type StepTimes = Partial<Record<"project" | Role, number>>;
export type StepTimeChange = Partial<Record<"project" | Role, number | null>>;
/** The limit a run is given, where it comes from, and what was asked for before the installation's maximum applied. */
export interface StepTime { ms: number; setBy: "role" | "project" | "installation"; requestedMs: number }
/** The limit of one run: a step's, or what is left of the assignment's run time where that is less. */
export type RunTime = Omit<StepTime, "setBy"> & { setBy: StepTime["setBy"] | "assignment" }

const read = <T>(db: Db, key: string): T | null => {
  const row = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", key);
  return row ? (JSON.parse(row.value) as T) : null; // written only by the engine
};

export const maxStepMs = (db: Db): number => read<number>(db, STEP_TIME_MAX_KEY) ?? STEP_TIME_DEFAULT_MAX_MS;
export const stepTimes = (db: Db, projectId: string): StepTimes => read<StepTimes>(db, stepTimeKey(projectId)) ?? {};

export function stepTime(db: Db, project: { id: string; config: StoredLimits }, role: Role): StepTime {
  const set = stepTimes(db, project.id);
  const own = set[role];
  const max = maxStepMs(db);
  const asked = own ?? set.project ?? recorded(project.config, "runTimeoutMs");
  if (asked === null) return { ms: max, setBy: "installation", requestedMs: max };
  const requestedMs = asked;
  return requestedMs > max
    ? { ms: max, setBy: "installation", requestedMs }
    : { ms: requestedMs, setBy: own === undefined ? "project" : "role", requestedMs };
}

export function stepTimeValue(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < STEP_TIME_MIN_MS || value > STEP_TIME_CEILING_MS) {
    throw new NexusError("INVALID_INPUT", `${what} must be a whole number of milliseconds from ${STEP_TIME_MIN_MS} to ${STEP_TIME_CEILING_MS}`);
  }
  return value;
}

/** A change from outside: only the four names, each a limit or null to take it away. */
export function parseStepTimeChange(input: unknown): StepTimeChange {
  const bad = () => new NexusError("INVALID_INPUT", "give a limit for the project or for one of its roles");
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw bad();
  const out: StepTimeChange = {};
  for (const [key, value] of Object.entries(input)) {
    if (key !== "project" && !(STEP_TIME_ROLES as readonly string[]).includes(key)) throw bad();
    out[key as keyof StepTimeChange] = value === null ? null : stepTimeValue(value, `the ${key} limit`);
  }
  if (Object.keys(out).length === 0) throw bad();
  return out;
}

export function formatDuration(ms: number): string {
  if (ms % 1000 !== 0) return `${ms} ms`;
  const units: Array<[string, number]> = [["h", 3600], ["min", 60], ["s", 1]];
  let seconds = ms / 1000;
  const said: string[] = [];
  for (const [name, size] of units) {
    const n = Math.floor(seconds / size);
    if (n > 0) said.push(`${n} ${name}`);
    seconds -= n * size;
  }
  return said.join(" ");
}

/** "the implementer's time limit of 10 min, set for the project" */
export function describeStepTime(role: Role, time: { ms: number; setBy: RunTime["setBy"] }): string {
  if (time.setBy === "assignment") return `what was left of the assignment's run time limit, ${formatDuration(time.ms)},`;
  const where = time.setBy === "role" ? "set for this role in this project" : time.setBy === "project" ? "set for this project" : "the installation's maximum";
  return `the ${role}'s time limit of ${formatDuration(time.ms)}, ${where},`;
}
