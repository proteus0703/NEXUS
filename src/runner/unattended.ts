/**
 * Whether the owner left an assignment unattended (NXR-1): while they have, a provider's permission request is refused at once
 * instead of being put to them. It can only narrow what runs: what was approved beforehand runs as it did, and nothing else is allowed.
 */
import { getRow, type Db } from "../db.ts";

const key = (projectId: string, assignmentId: string): string => `unattended:${projectId}/${assignmentId}`;

export const isUnattended = (db: Db, projectId: string, assignmentId: string): boolean =>
  getRow(db, "SELECT 1 AS x FROM meta WHERE key=?", key(projectId, assignmentId)) !== undefined;

export function saveUnattended(db: Db, projectId: string, assignmentId: string, on: boolean): void {
  if (on) db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?, 'true')").run(key(projectId, assignmentId));
  else db.prepare("DELETE FROM meta WHERE key=?").run(key(projectId, assignmentId));
}
