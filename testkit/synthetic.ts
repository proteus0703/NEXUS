// SYNTHETIC FIXTURE. NOT AUTHENTICATION.
// These credentials exist only so tests and the demo can stand in for an owner. They prove nothing about a
// real person. Decisions made with them are recorded with assurance "synthetic".
import type { OwnerAuthenticator, Principal } from "../src/approvals.ts";

export const SYNTHETIC_OWNER = "synthetic-owner-credential";
export const SYNTHETIC_OWNER_2 = "synthetic-owner-2-credential";
export const SYNTHETIC_AGENT = "synthetic-agent-credential";

export class SyntheticAuthenticator implements OwnerAuthenticator {
  #known = new Map<string, Principal>([
    [SYNTHETIC_OWNER, { kind: "owner", id: "synthetic-owner", assurance: "synthetic" }],
    [SYNTHETIC_OWNER_2, { kind: "owner", id: "synthetic-owner-2", assurance: "synthetic" }],
    [SYNTHETIC_AGENT, { kind: "agent", id: "impl-sim", assurance: "synthetic" }],
  ]);
  authenticate(credential: unknown): Principal | null {
    return typeof credential === "string" ? (this.#known.get(credential) ?? null) : null;
  }
}
