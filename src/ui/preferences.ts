/**
 * Presentation preferences of the workspace: the interface mode, the panel layout and whether the project list is shown.
 * Presentation data only: it holds no credential and no decision, and nothing in the
 * engine reads it. It lives under one key in the existing database's meta table, so there is still exactly one store.
 */
import { getRow, type Db } from "../db.ts";
import { NexusError } from "../errors.ts";
import type { Preferences } from "./model.ts";

const KEY = "ui_preferences";
export const SPLIT_MIN = 25;
export const SPLIT_MAX = 75;

export function defaultPreferences(): Preferences {
  return {
    mode: "normal", col: 50, row: 50, max: null, sidebar: "open",
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string) => new NexusError("INVALID_INPUT", message);

/** Each field's validator returns the accepted value, or undefined when the value is not acceptable. */
const FIELDS: { [K in keyof Required<Preferences>]: (v: unknown) => Preferences[K] | undefined } = {
  sidebar: (v) => (v === "open" || v === "closed" ? v : undefined),
  mode: (v) => (v === "normal" || v === "expert" ? v : undefined),
  col: (v) => split(v),
  row: (v) => split(v),
  max: (v) => (v === null || v === "architect" || v === "implementer" || v === "reviewer" || v === "control" ? v : undefined),
  timeZone: (v) => (v === "local" || v === "UTC" || isZone(v) ? v as string : undefined),
  setupDismissed: (v) => (typeof v === "boolean" ? v : undefined),
  onboarding: (v) => {
    if (!isRecord(v)) return undefined;
    const { status, stage, skipped } = v;
    const within = (n: unknown, max: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= max;
    if ((status !== "open" && status !== "later" && status !== "done") || !within(stage, 3) || !Array.isArray(skipped) || skipped.length > 3 || !skipped.every((n) => within(n, 2))) return undefined;
    return { status, stage, skipped: [...new Set(skipped as number[])] };
  },
  defaultTeam: (v) => (isRecord(v) && Object.entries(v).every(([role, id]) => ["architect", "implementer", "reviewer"].includes(role) && typeof id === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(id))
    ? { ...v } : undefined),
  windows: (v) => {
    if (!isRecord(v) || Object.keys(v).length > 60) return undefined;
    const px = (n: unknown): boolean => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 20_000;
    const layout = (l: unknown): boolean => isRecord(l) && Object.keys(l).every((k) => ["x", "y", "w", "h", "max"].includes(k)) && (l.max === undefined || typeof l.max === "boolean")
      // A place is all four numbers or none.
      && ([l.x, l.y, l.w, l.h].every((n) => n === undefined) || [l.x, l.y, l.w, l.h].every(px));
    return Object.entries(v).every(([type, l]) => /^[a-z][a-z-]{0,39}$/.test(type) && layout(l)) ? structuredClone(v) as Preferences["windows"] : undefined;
  },
};
function isZone(v: unknown): boolean {
  if (typeof v !== "string" || v.length > 64 || !/^[A-Za-z0-9_+/-]+$/.test(v)) return false;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: v }); return true; } catch { return false; }
}
function split(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= SPLIT_MIN && v <= SPLIT_MAX ? v : undefined;
}
/** Applies a patch to a copy of `base`. Throws on anything unknown or out of range, so a patch is all or nothing. */
function apply(base: Preferences, patch: unknown): Preferences {
  if (!isRecord(patch)) throw bad("preferences must be a JSON object");
  const next: Preferences = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(FIELDS, key)) throw bad(`${key} is not a presentation preference`);
    const accepted = FIELDS[key as keyof Preferences](value);
    if (accepted === undefined) throw bad(`${key} has an unsupported value`);
    Object.assign(next, { [key]: accepted });
  }
  return next;
}

/** The stored preferences over the defaults. A damaged or outdated stored value is ignored field by field. */
export function readPreferences(db: Db): Preferences {
  let out = defaultPreferences();
  const row = getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", KEY);
  if (!row) return out;
  let stored: unknown;
  try { stored = JSON.parse(row.value); } catch { return out; }
  if (!isRecord(stored)) return out;
  for (const [key, value] of Object.entries(stored)) {
    try { out = apply(out, { [key]: value }); } catch { /* keep the default for this field */ }
  }
  return out;
}

/** A new installation is taken into the setup wizard, once: what the owner has since said of it is not overridden. */
export function startOnboarding(db: Db): void {
  if (readPreferences(db).onboarding === undefined) writePreferences(db, { onboarding: { status: "open", stage: 0, skipped: [] } });
}

export function writePreferences(db: Db, patch: unknown): Preferences {
  const next = apply(readPreferences(db), patch);
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(KEY, JSON.stringify(next));
  return next;
}
