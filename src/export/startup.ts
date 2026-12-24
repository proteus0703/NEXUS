/**
 * What NEXUS does for evidence integrity as it starts (NEXUS-08, D12): seals the history it has and prints the two values
 * worth noting outside this computer. It never stops a start: what cannot be done is said.
 */
import type { Db } from "../db.ts";
import { sealRecord } from "./chain.ts";
import { keyFolderOf, signingKey } from "./signing.ts";

export function integrityStartupLines(db: Db): string[] {
  const lines: string[] = [];
  try {
    const sealed = sealRecord(db);
    lines.push(`Record head:     ${sealed.entries} entries, head ${sealed.head}`);
  } catch { lines.push("WARNING:         the record's history could not be sealed; no chain head is given."); }
  try {
    const folder = keyFolderOf(db);
    lines.push(folder === undefined ? "Signing key:     the record is not kept in a folder: there is no signing key." : `Signing key:     ${signingKey(folder).fingerprint}`);
  } catch { lines.push("WARNING:         the signing key in the data folder could not be used; exports will not be signed."); }
  lines.push("                 Note both somewhere this computer cannot write (docs/integrity.md).");
  return lines;
}
