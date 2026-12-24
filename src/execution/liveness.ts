/**
 * Is the host that wrote a record still running? Each host holds an exclusive SQLite lock on its own file for as long as
 * it lives; the operating system releases it when the process ends, however it ends. A process id could be reused.
 */
import { existsSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function holdLock(path: string): { release(): void } {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA locking_mode = EXCLUSIVE");
  db.exec("CREATE TABLE IF NOT EXISTS held(x)");
  db.exec("BEGIN EXCLUSIVE; INSERT INTO held VALUES(1); COMMIT"); // in exclusive mode the lock stays after COMMIT
  return {
    release: () => {
      db.close();
      try { rmSync(path, { force: true }); } catch { /* another host is just looking at it */ }
    },
  };
}

export function isHeld(path: string): boolean {
  if (!existsSync(path)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path);
    db.exec("BEGIN EXCLUSIVE; ROLLBACK");
    return false;
  } catch { return true; } // unknown counts as held: recovery then leaves its work alone
  finally { db?.close(); }
}
