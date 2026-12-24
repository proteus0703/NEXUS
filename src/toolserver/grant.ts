/**
 * The authorisation of ONE provider run to ask NEXUS for tools: one random token, good until the run is over or its time
 * is up. NEXUS keeps only the token's hash. The token itself is handed out once, for the provider process, and is never
 * written to a record or a log.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NexusError } from "../errors.ts";

export type Denial = "missing" | "wrong" | "revoked" | "expired";

const LONGEST_MS = 24 * 60 * 60_000;
const hash = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

export class RunGrant {
  #token: string | null = randomBytes(32).toString("base64url");
  #hash = hash(this.#token!);
  #expiresAt: number;
  #now: () => number;
  #revoked: string | null = null;

  constructor(o: { lifetimeMs: number; now?: () => number }) {
    if (!(o.lifetimeMs > 0 && o.lifetimeMs <= LONGEST_MS)) throw new NexusError("INVALID_INPUT", "a run's authorisation needs a lifetime of at most a day");
    this.#now = o.now ?? Date.now;
    this.#expiresAt = this.#now() + o.lifetimeMs;
  }

  take(): string {
    const token = this.#token;
    if (token === null) throw new NexusError("INTERNAL", "the run's token has already been handed out");
    this.#token = null;
    return token;
  }

  /** Why a request with this Authorization header is not the run's, or null. */
  check(authorization: string | undefined): Denial | null {
    const given = /^Bearer ([A-Za-z0-9_-]{1,200})$/.exec(authorization ?? "")?.[1];
    if (given === undefined) return "missing";
    if (!timingSafeEqual(hash(given), this.#hash)) return "wrong";
    if (this.#revoked !== null) return "revoked";
    return this.#now() < this.#expiresAt ? null : "expired";
  }

  /** True when this call is the one that revoked it. The first reason stays. */
  revoke(reason: string): boolean {
    if (this.#revoked !== null) return false;
    this.#revoked = reason;
    return true;
  }

  get revokedBecause(): string | null { return this.#revoked; }
}
