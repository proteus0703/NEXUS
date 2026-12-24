/**
 * One NEXUS per data folder. Starting a second one would run recovery over the first one's work in progress and mark it
 * interrupted, and `--fresh` would delete the record it is using. The lock is released by Windows when the process ends.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { NexusError } from "../errors.ts";
import { holdLock, isHeld } from "../execution/liveness.ts";

export function claimDataFolder(dir: string): { release(): void } {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "instance.lock");
  const taken = (): never => { throw new NexusError("ALREADY_RUNNING", `another NEXUS is already using ${dir}; stop it first`); };
  if (isHeld(path)) taken();
  try { return holdLock(path); }
  catch { return taken(); } // it was claimed between the look and the take
}
