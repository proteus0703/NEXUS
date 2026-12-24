/**
 * The record of sandbox identities (NEXUS-07). A claim is written BEFORE an identity is made and deleted only after it is
 * gone, so that whatever interrupts NEXUS, the next one knows what to take back. A claim is refused while another run's
 * program may write something it asks for. Each NEXUS holds a lock of its own for as long as it lives (liveness.ts); what
 * a dead one claimed is stale.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NexusError } from "../errors.ts";
import { holdLock, isHeld } from "../execution/liveness.ts";
import { isWithin, samePath } from "../execution/paths.ts";
import type { Owner } from "../execution/types.ts";
import { conflicting, type Grant } from "./sandbox-plan.ts";

/** `live`: a program may be running under it. `removing`, `leftover`: its program has ended; it is being or to be removed. */
export type SandboxState = "live" | "removing" | "leftover";
export interface SandboxRow { name: string; instance: string; projectId: string; runId: string; grants: Grant[]; state: SandboxState }

export interface SandboxRegistry {
  claim(name: string, owner: Owner, grants: Grant[]): void;
  mark(name: string, state: SandboxState): void;
  forget(name: string): void;
  rows(): SandboxRow[];
  names(): Set<string>;
  /** This NEXUS's claims on any of the folders, or on something inside one. */
  holding(folders: string[]): SandboxRow[];
  /** Claims of a NEXUS that is gone, and identities that could not be removed. */
  stale(): SandboxRow[];
  close(): void;
}

export function openSandboxRegistry(dir: string): SandboxRegistry {
  const locks = join(dir, "hosts");
  mkdirSync(locks, { recursive: true });
  const instance = randomBytes(8).toString("hex");
  const lockOf = (id: string): string => join(locks, `${id}.lock`);
  const lock = holdLock(lockOf(instance));
  const db = new DatabaseSync(join(dir, "registry.db"));
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec("CREATE TABLE IF NOT EXISTS sandboxes(name TEXT PRIMARY KEY, instance TEXT NOT NULL, project_id TEXT NOT NULL, run_id TEXT NOT NULL, grants TEXT NOT NULL, state TEXT NOT NULL)");

  const rows = (): SandboxRow[] => (db.prepare("SELECT name, instance, project_id AS projectId, run_id AS runId, grants, state FROM sandboxes").all() as unknown as Array<Omit<SandboxRow, "grants"> & { grants: string }>)
    .map((row) => ({ ...row, grants: JSON.parse(row.grants) as Grant[] }));
  const alive = (id: string): boolean => id === instance || isHeld(lockOf(id));

  return {
    claim(name, owner, grants) {
      db.exec("BEGIN IMMEDIATE"); // one claim at a time, over every NEXUS that shares this record
      try {
        const other = rows().find((row) => row.state === "live" && (row.projectId !== owner.projectId || row.runId !== owner.runId)
          && alive(row.instance) && conflicting(row.grants, grants));
        if (other) throw new NexusError("ISOLATION_UNAVAILABLE", `a program of another run (${other.projectId}, ${other.runId}) may still use a folder this one asks for, so no sandbox is made for it now`);
        db.prepare("INSERT INTO sandboxes(name, instance, project_id, run_id, grants, state) VALUES(?, ?, ?, ?, ?, 'live')")
          .run(name, instance, owner.projectId, owner.runId, JSON.stringify(grants));
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    mark(name, state) { db.prepare("UPDATE sandboxes SET state = ? WHERE name = ?").run(state, name); },
    forget(name) { db.prepare("DELETE FROM sandboxes WHERE name = ?").run(name); },
    rows,
    names: () => new Set(rows().map((row) => row.name)),
    holding: (folders) => rows().filter((row) => row.instance === instance
      && row.grants.some((g) => folders.some((folder) => samePath(folder, g.path) || isWithin(folder, g.path)))),
    stale: () => rows().filter((row) => !alive(row.instance) || row.state === "leftover"),
    close() {
      db.close();
      lock.release();
    },
  };
}
