/**
 * Resource limits (NEXUS-06) at three levels: the whole installation, one project, one assignment. The stricter value
 * always wins; the installation's own settings replace the defaults and are the only way to raise one.
 *
 * Kept in the engine database's meta table, so there is one store and no schema change.
 */
import type { Db } from "../db.ts";
import { NexusError } from "../errors.ts";
import { readJson, writeJson } from "../workspace/config.ts";
import type { ResourcePolicy } from "./types.ts";

export const DEFAULT_LIMITS: Readonly<ResourcePolicy> = Object.freeze({
  memoryMb: 1024, cpuPercent: 80, processes: 16, durationMs: 10 * 60_000, outputBytes: 16 * 1024 * 1024, diskMb: 256,
  concurrentProjects: 8, concurrentAgents: 16, browserInstances: 4,
  // Engineering limits on an assignment: none unless the owner sets one. What a program may use of the computer is limited above.
  agentTurns: Number.POSITIVE_INFINITY, assignmentMinutes: Number.POSITIVE_INFINITY, correctionCycles: Number.POSITIVE_INFINITY,
});

/** What each limit may be set to. The lower bounds keep a Node program able to start at all. */
export const LIMIT_RANGES: Readonly<Record<keyof ResourcePolicy, readonly [number, number]>> = Object.freeze({
  memoryMb: [64, 65_536], cpuPercent: [1, 100], processes: [1, 512], durationMs: [100, 24 * 3_600_000], outputBytes: [1024, 1024 * 1024 * 1024],
  diskMb: [1, 102_400], concurrentProjects: [1, 100], concurrentAgents: [1, 300], browserInstances: [0, 64], agentTurns: [1, 100_000], assignmentMinutes: [1, 100_000], correctionCycles: [0, 100],
});

const KEYS = Object.keys(LIMIT_RANGES) as Array<keyof ResourcePolicy>;

/** A requested setting: only known limits, whole numbers inside their range. */
export function checkLimits(input: unknown): Partial<ResourcePolicy> {
  const invalid = (why: string): never => { throw new NexusError("INVALID_INPUT", why); };
  if (typeof input !== "object" || input === null || Array.isArray(input)) return invalid("limits must be an object");
  const out: Partial<ResourcePolicy> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!KEYS.includes(key as keyof ResourcePolicy)) return invalid(`there is no limit called ${key.slice(0, 40)}`);
    const [low, high] = LIMIT_RANGES[key as keyof ResourcePolicy];
    if (typeof value !== "number" || !Number.isInteger(value) || value < low || value > high) return invalid(`${key} must be a whole number from ${low} to ${high}`);
    out[key as keyof ResourcePolicy] = value;
  }
  return out;
}

/** The installation's limits, lowered by whatever each narrower level lowers. */
export function combineLimits(installation: Partial<ResourcePolicy>, ...narrower: Array<Partial<ResourcePolicy>>): ResourcePolicy {
  const out: ResourcePolicy = { ...DEFAULT_LIMITS, ...installation };
  for (const level of narrower) {
    for (const key of KEYS) {
      const value = level[key];
      if (value !== undefined && value < out[key]) out[key] = value;
    }
  }
  return out;
}

/** Which level: none of the ids is the installation, a project id is a project, both an assignment. */
export interface LimitLevel { projectId?: string; assignmentId?: string }

const keyOf = ({ projectId, assignmentId }: LimitLevel): string =>
  projectId === undefined ? "resource_limits" : assignmentId === undefined ? `resource_limits:${projectId}` : `resource_limits:${projectId}:${assignmentId}`;

export const readLimitSetting = (db: Db, level: LimitLevel = {}): Partial<ResourcePolicy> => readJson<Partial<ResourcePolicy>>(db, keyOf(level)) ?? {};

/** Replaces the settings of one level. */
export function writeLimitSetting(db: Db, level: LimitLevel, input: unknown): Partial<ResourcePolicy> {
  if (level.assignmentId !== undefined && level.projectId === undefined) throw new NexusError("INVALID_INPUT", "an assignment belongs to a project");
  const checked = checkLimits(input);
  writeJson(db, keyOf(level), checked);
  return checked;
}

/** The limits in force for a project or assignment. */
export function effectiveLimits(db: Db, level: LimitLevel = {}): ResourcePolicy {
  const narrower: Array<Partial<ResourcePolicy>> = [];
  if (level.projectId !== undefined) narrower.push(readLimitSetting(db, { projectId: level.projectId }));
  if (level.projectId !== undefined && level.assignmentId !== undefined) narrower.push(readLimitSetting(db, level));
  return combineLimits(readLimitSetting(db), ...narrower);
}
