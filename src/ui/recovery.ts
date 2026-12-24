/**
 * What to do when NEXUS does not start (NEXUS-07 §9). Advice only, for the errors it recognises: nothing here touches a
 * file, and nothing is ever deleted or replaced on the owner's behalf.
 */
import { join } from "node:path";

const AND_ITS_FILES = "(with the -wal and -shm files beside it, if there are any)";

export function startupAdvice(error: unknown, dir: string): string[] {
  const e = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; errcode?: unknown; message?: unknown };
  const records = join(dir, "nexus.db");
  if (e.code === "ALREADY_RUNNING") return ["Stop the other NEXUS (Ctrl+C in its terminal), then start this one."];
  if (e.code === "EADDRINUSE") return ["Something else is using the port. Stop it, or start NEXUS with --port and another number."];
  if (e.code === "AUTH_SCHEMA_UNSUPPORTED") {
    return ["The sign-in record was written by another version of NEXUS. Use that version, or",
      `move ${join(dir, "auth.db")} ${AND_ITS_FILES} elsewhere and choose a new password when NEXUS starts.`,
      "Your projects and records are kept: they are in another file."];
  }
  if (e.code === "DEMO_MARKER_MISSING") {
    return ["NEXUS has not used, changed or deleted that database.",
      `Move ${records} ${AND_ITS_FILES} elsewhere to start with an empty record.`];
  }
  // SQLite's "corrupt" (11) and "not a database" (26), in their basic or extended forms.
  if (e.code === "ERR_SQLITE_ERROR" && typeof e.errcode === "number" && [11, 26].includes(e.errcode & 0xff)) {
    return [`A database file in ${dir} is damaged or is not a database. NEXUS has deleted nothing.`,
      "Keep the files. Restore them from a copy of the folder if you have one; otherwise move them elsewhere to start empty."];
  }
  if (typeof e.message === "string" && e.message.startsWith("unsupported provider record version")) {
    return ["The provider record was written by another version of NEXUS, and there is no migration. Use that version.",
      `Keep ${join(dir, "providers.db")} ${AND_ITS_FILES}: it holds the approvals and run records of provider connections.`,
      "To work without providers meanwhile, start NEXUS without --providers: a role set to a connection does not run then."];
  }
  if (typeof e.message === "string" && e.message.startsWith("unsupported schema version")) {
    return ["The project record was written by another version of NEXUS, and there is no migration.",
      `Use that version, or move ${records} ${AND_ITS_FILES} elsewhere to start with an empty record.`];
  }
  return [];
}
