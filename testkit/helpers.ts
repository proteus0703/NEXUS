// Test-kit only: typed helpers that replace ad-hoc `any` in the tests.
import { allRows, getRow, type Db } from "../src/db.ts";
import type { SQLInputValue } from "node:sqlite";

/** The `code` of a thrown NexusError, or undefined for anything else. */
export const codeOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined;

/** A predicate for `assert.throws` / `assert.rejects`: the thrown value carries exactly this error code. */
export const hasCode = (expected: string) => (e: unknown): boolean => codeOf(e) === expected;

/** Reads one number from a `SELECT count(*) c ...` style query. */
export function count(db: Db, sql: string, ...params: SQLInputValue[]): number {
  return getRow<{ c: number }>(db, sql, ...params)?.c ?? Number.NaN;
}

/** Reads one row, failing the test loudly if it is missing. */
export function oneRow<T>(db: Db, sql: string, ...params: SQLInputValue[]): T {
  const r = getRow<T>(db, sql, ...params);
  if (r === undefined) throw new Error(`expected a row from: ${sql}`);
  return r;
}
export const rows = <T>(db: Db, sql: string, ...params: SQLInputValue[]): T[] => allRows<T>(db, sql, ...params);

/**
 * Hands a deliberately invalid value to an API whose type forbids it, to test run-time validation.
 * The name is the point: every use is a test of hostile or broken input.
 */
export const hostile = <T>(value: unknown): T => value as T;
