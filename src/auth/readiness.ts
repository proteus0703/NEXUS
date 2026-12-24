/**
 * Whether provider credentials may be kept on this computer (NEXUS-07 §9). A credential kept for the current Windows user
 * can be read by any program running as that user, programs written by agents included. So one may be kept only where the
 * operating system confines those programs, that has been verified here, and a hostile program on that same isolation has
 * been shown to be refused the stored credentials.
 *
 * Nothing in NEXUS shows that refusal yet, so this is never ready today. It is also necessary, not sufficient: it says
 * nothing about which isolation a particular run is given.
 */
import type { BackendId, BackendReport } from "../isolation/types.ts";

export interface CredentialIsolation {
  backends: readonly BackendReport[];
  /** The backend on which a hostile program was refused the credential files and the system's means to open them. */
  credentialDenial: BackendId | null;
}
export interface CredentialReadiness { ready: boolean; missing: string[] }

const confines = (b: BackendReport): boolean =>
  b.state === "ready" && b.verified === true && b.enforces.filesystem === "os" && b.enforces.network === "os" && b.enforces.privileges === "os";

export function credentialReadiness(isolation: CredentialIsolation | undefined): CredentialReadiness {
  const sound = (isolation?.backends ?? []).filter(confines);
  const missing: string[] = [];
  if (sound.length === 0) missing.push("no verified isolation on which the operating system confines files, network and privileges");
  if (!sound.some((b) => b.id === isolation?.credentialDenial)) missing.push("it has not been shown that a program confined there is refused the stored credentials");
  return { ready: missing.length === 0, missing };
}
