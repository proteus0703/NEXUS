/**
 * Whether the version a provider's program reports may run under a connection that was saved, approved and checked with another one.
 * For every provider, not one: the rule reads version numbers and knows no vendor.
 *
 * A vendor's program updates itself. The exact number alone is therefore not what is held: an update within the same major version is taken up
 * without anything from the owner and is recorded. What decides whether the updated program is compatible is everything else the same start
 * report is judged on, at every check and every run (its tools, its permission mode, its model, how it is paid for, NEXUS's own tools): a program
 * that differs in any of those is still ended. What is still refused on the number alone: an older program than the one checked, another major
 * version, and a version that cannot be read. A version that is not a number (a stand-in's) must be the same.
 */
export type RuntimeVerdict = { ok: true; updated: boolean } | { ok: false; why: string };

const parts = (v: string): number[] | null => (/^\d{1,6}(\.\d{1,6}){1,3}$/.test(v) ? v.split(".").map(Number) : null);

export function runtimeVerdict(checked: string, reported: string): RuntimeVerdict {
  if (reported === checked) return { ok: true, updated: false };
  const a = parts(checked);
  const b = parts(reported);
  if (reported === "") return { ok: false, why: "the provider's program did not say which version it is" };
  if (a === null || b === null) return { ok: false, why: `the provider's program is version ${reported}, not ${checked}` };
  if (a[0] !== b[0]) return { ok: false, why: `the provider's program is version ${reported}, a different major version from the ${checked} this connection was set up with. Save the connection again and run its check` };
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (b[i] ?? 0) - (a[i] ?? 0);
    if (d > 0) return { ok: true, updated: true };
    if (d < 0) return { ok: false, why: `the provider's program is version ${reported}, older than the ${checked} this connection was set up with. Update the program, or save the connection again and run its check` };
  }
  return { ok: true, updated: false };
}

/** How a version a connection carries is said to the owner. */
export const runtimeWords = (checked: string): string => (parts(checked) === null ? checked : `${checked}, or a later update of the same major version that passes the same checks`);
/** The record of a run that ran on an updated program. */
export const RUNTIME_ROW = "program-version:";
