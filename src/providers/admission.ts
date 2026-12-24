/**
 * Live admission (NEXUS-14): the owner's own authorisation for a real provider run, given for ONE configuration of ONE connection. It is kept
 * across restarts and holds until it is taken back or the configuration changes; one given with an end or a number of runs keeps both. It is not
 * an approval of the connection (that is a different act) and it does not replace any gate; it is what the live-authorisation gate reads. What a
 * run may consume is bounded elsewhere: the connection's cost limits and the project's and assignment's run limits.
 *
 * The qualification trials were fixed at Low reasoning effort (E1). That restriction ended with NEXUS-15 (owner decision 3): a connection runs at
 * the setting the owner chose for it, or the one the adaptive policy decides (effort/policy.ts), within the owner's ceilings.
 */
import type { Connection } from "../capabilities/connection.ts";
import { configurationDigest, stillRuns, UNTIL_REVOKED } from "../capabilities/connection.ts";
import { standardDisclosureDigest } from "../standard/disclosure.ts";

/**
 * Why a Standard Mode connection may not be acted on now because of the disclosure it carries, or null. The same test as the isolation gate
 * (capabilities/connection.ts): a connection made against an earlier disclosure has no acknowledgement of the current risks, whatever approval of
 * its configuration is still on record. Asked by the live authorisation and by the connection check, which do not pass through that gate.
 */
export const DISCLOSURE_OUT_OF_DATE = "this connection was made against an earlier Standard Mode disclosure: save it again, then read and accept the current one";
export function disclosureProblem(c: Connection): string | null {
  return c.execution === "native" && c.riskDisclosure !== standardDisclosureDigest() ? DISCLOSURE_OUT_OF_DATE : null;
}

/** The most a consent that is given a limit can be for. */
export const MAX_ADMITTED_RUNS = 500;
export const MAX_ADMISSION_MS = 31 * 24 * 60 * 60_000;

/** `assurance`: how the owner who gave it was known (NEXUS-15C, F2). Absent on one kept by an earlier version: its origin is then read from the approval made with it. */
export interface Admission { connectionId: string; configuration: string; expiresAt: string; runsLeft: number | null; by: string; assurance?: string }
const hasRuns = (a: Admission): boolean => a.runsLeft === null || a.runsLeft > 0;

/** Why this configuration may not be started live now, or null. Pure: used when the grant is made, when readiness is read and when a run starts. */
export function admissionProblem(c: Connection, a: Admission | null | undefined, now: string): string | null {
  if (c.transport !== "live") return null;
  // Live runs are of two kinds: the vendor's own program as a Standard Mode connection, or a model that has only NEXUS's tools and runs no programs.
  if (c.execution !== "native" && c.programs !== "none") return "only a Standard Mode connection can run the provider's own program";
  if (disclosureProblem(c) !== null) return DISCLOSURE_OUT_OF_DATE;
  if (!a) return "the owner has not authorised a live run of this connection";
  if (a.connectionId !== c.id || a.configuration !== configurationDigest(c)) return "the live authorisation was given for another configuration";
  if (!stillRuns(a.expiresAt, now)) return "the live authorisation has ended";
  if (!hasRuns(a)) return "the live authorisation has no runs left";
  return null;
}

/**
 * Where consents are kept between starts of NEXUS. Without one they last as long as the process. `usable` says whether a kept one may be held
 * again: one that was not given by an owner who may authorise a real run is not restored, and is taken out of what is kept.
 */
export interface AdmissionKeep { load(): Admission[]; save(all: Admission[]): void; usable?(a: Admission): boolean }

export class LiveAdmissions {
  #held = new Map<string, Admission>();
  #now: () => string;
  #keep: AdmissionKeep | undefined;
  constructor(now: () => string, keep?: AdmissionKeep) {
    this.#now = now;
    this.#keep = keep;
    // What cannot be read back is not a consent: nothing is held.
    let dropped: string[] = [];
    try {
      for (const a of keep?.load() ?? []) {
        if (!isAdmission(a)) continue;
        if (keep?.usable && !keep.usable(a)) { dropped.push(a.connectionId); continue; }
        this.#held.set(a.connectionId, { ...a });
      }
    } catch { this.#held.clear(); dropped = []; }
    this.dropped = dropped;
    // Taken out of what is kept too. If that cannot be written it is still not held, and the next start drops it again.
    if (dropped.length > 0) try { this.#save(); } catch { /* not held either way */ }
  }
  /** The connections whose kept consent was not restored at this start because of where it came from. */
  readonly dropped: readonly string[];
  /** Written before it counts: a consent, a use of it or its withdrawal that cannot be kept fails, and the caller refuses. */
  #save(): void { this.#keep?.save([...this.#held.values()].map((a) => ({ ...a }))); }
  /** What is held for a connection, whatever its configuration is now: what the owner sees and can take back. */
  held(connectionId: string): Admission | null { const a = this.#held.get(connectionId); return a ? { ...a } : null; }

  /** Throws the problem as a string; the caller makes it an error and records the decision. */
  grant(c: Connection, runs: number | null, expiresAt: string, by: string, assurance?: string): Admission {
    if (runs !== null && (!Number.isInteger(runs) || runs < 1 || runs > MAX_ADMITTED_RUNS)) throw new RangeError(`a consent is for 1 to ${MAX_ADMITTED_RUNS} runs`);
    const until = Date.parse(expiresAt);
    const now = Date.parse(this.#now());
    if (expiresAt !== UNTIL_REVOKED && !(until > now && until <= now + MAX_ADMISSION_MS)) throw new RangeError("a consent with an end ends within 31 days");
    const a: Admission = { connectionId: c.id, configuration: configurationDigest(c), expiresAt: expiresAt === UNTIL_REVOKED ? expiresAt : new Date(until).toISOString(), runsLeft: runs, by, ...(assurance === undefined ? {} : { assurance }) };
    const problem = admissionProblem(c, a, this.#now());
    if (problem !== null) throw new RangeError(problem);
    const before = this.#held.get(c.id);
    this.#held.set(c.id, a);
    try { this.#save(); } catch (e) { if (before) this.#held.set(c.id, before); else this.#held.delete(c.id); throw e; }
    return a;
  }
  /** What is held for this connection, if it holds for exactly this configuration now. */
  current(c: Connection): Admission | null {
    const a = this.#held.get(c.id);
    return a && admissionProblem(c, a, this.#now()) === null ? { ...a } : null;
  }
  /** Uses one run of it and returns what held just before. Null: there is none to use. */
  consume(c: Connection): Admission | null {
    const a = this.#held.get(c.id);
    if (!a || admissionProblem(c, a, this.#now()) !== null) return null;
    const before = { ...a };
    if (a.runsLeft === null) return before;
    a.runsLeft -= 1;
    // A use that cannot be written down is not made: after a restart it would be there to use again.
    try { this.#save(); } catch { a.runsLeft = before.runsLeft; return null; }
    return before;
  }
  revoke(connectionId: string): void { if (this.#held.delete(connectionId)) this.#save(); }
  clear(): void { this.#held.clear(); this.#save(); }
}

const isAdmission = (a: unknown): a is Admission => {
  const v = a as Partial<Admission> | null;
  return typeof v === "object" && v !== null && typeof v.connectionId === "string" && typeof v.configuration === "string" && typeof v.expiresAt === "string" && v.expiresAt !== ""
    && (v.runsLeft === null || Number.isInteger(v.runsLeft)) && typeof v.by === "string" && (v.assurance === undefined || typeof v.assurance === "string");
};
