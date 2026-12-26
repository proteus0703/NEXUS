/**
 * The throwaway profile of one launch: where it may be, what it starts with and how it is removed. It is never a personal
 * profile: it must be a new or empty directory inside the execution root.
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { removeFolderAsync } from "../cleanup.ts";
import { NexusError } from "../errors.ts";
import { holdLock } from "../execution/liveness.ts";
import { PROFILE_PREFERENCES } from "./policy.ts";

/** The path with every existing part resolved through links and junctions. */
function real(path: string): string {
  const full = resolve(path);
  if (existsSync(full)) return realpathSync.native(full);
  const parent = dirname(full);
  return parent === full ? full : join(real(parent), full.slice(parent.length).replace(/^[\\/]+/, ""));
}

export function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export interface Places { root: string; profile: string; home: string; evidence: string }

/** Checks the directories of a launch. Nothing is created or changed when one is refused. */
export function checkPlaces(executionRoot: string, profileDir: string, evidenceDir: string, profileRoot = executionRoot): Places {
  const refuse = (why: string): never => { throw new NexusError("BROWSER_FAILED", why); };
  if (!existsSync(executionRoot)) refuse("the execution root does not exist");
  const root = real(executionRoot);
  const profile = real(profileDir);
  const evidence = real(evidenceDir);
  if (!existsSync(profileRoot) || !inside(real(profileRoot), profile)) refuse("the browser profile must be a directory inside the execution root, or the project's storage folder");
  if (!inside(root, evidence)) refuse("the evidence directory must be inside the execution root");
  if (evidence === profile || inside(profile, evidence) || inside(evidence, profile)) refuse("the evidence directory and the browser profile must be separate");
  if (existsSync(profile) && readdirSync(profile).length > 0) refuse("the browser profile directory is not empty; every launch needs a new one");
  return { root, profile, home: join(profile, "nexus-home"), evidence };
}

/**
 * Held by the NEXUS that made a profile, for as long as that NEXUS lives: the operating system releases it however the
 * process ends. A profile whose lock is free, or gone, has no owner (orphans.ts).
 */
export const ownerLock = (profile: string): string => join(profile, "nexus-home", "owner.lock");

export function createProfile(places: Places): { release(): void } {
  mkdirSync(places.home, { recursive: true });
  const held = holdLock(ownerLock(places.profile));
  try {
    mkdirSync(join(places.profile, "Default"));
    writeFileSync(join(places.profile, "Default", "Preferences"), JSON.stringify(PROFILE_PREFERENCES));
  } catch (e) {
    held.release(); // or the folder could not be removed for as long as NEXUS runs
    throw e;
  }
  let released = false;
  return {
    release: () => {
      if (!released) { released = true; held.release(); }
    },
  };
}

/** Removes the profile, off the event loop. Windows releases file locks a moment after a process is gone, hence the retries. */
export async function removeProfile(profile: string): Promise<void> {
  try { await removeFolderAsync(profile, 21, 250); }
  catch (e) { throw new NexusError("BROWSER_FAILED", `the browser profile could not be removed: ${(e as Error).message}`); }
}
