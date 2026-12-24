/**
 * The credential store for this computer (NEXUS-06). The contract and its guards are in ./guarded.ts.
 */
import { NexusError } from "../errors.ts";
import { DpapiCredentialStore } from "./dpapi.ts";
import type { CredentialStore } from "./guarded.ts";
import { credentialReadiness, type CredentialIsolation } from "./readiness.ts";

export { MemoryCredentialStore, VALUE_MAX, VALUE_MIN, type CredentialStore } from "./guarded.ts";
export { credentialReadiness, type CredentialIsolation } from "./readiness.ts";

/**
 * The store for this computer, only where ./readiness.ts says a credential may be kept: the evidence is the caller's to
 * give, and without it none is made. Linux is designed but not built; it refuses rather
 * than fall back to a plain file.
 */
export function createCredentialStore(opts: { dir: string; isolation: CredentialIsolation }): CredentialStore {
  if (process.platform !== "win32") throw new NexusError("CREDENTIAL_STORE_UNAVAILABLE", "no credential store is built for this operating system yet; credentials cannot be saved");
  const { ready, missing } = credentialReadiness(opts.isolation);
  if (!ready) throw new NexusError("CREDENTIAL_STORE_BLOCKED", `credentials cannot be saved: ${missing.join("; ")}`);
  return new DpapiCredentialStore({ dir: opts.dir });
}
