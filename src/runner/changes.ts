/**
 * What a provider Implementer's run really changed in the workspace, by content hash before and after: programs the run
 * starts can write where no tool request says. A change outside the plan's allowed paths stays reported, by that run and
 * the ones after it, until the file is as it was: a failed run followed by one that reports nothing must not make it part
 * of the candidate.
 */
export interface ChangeRecord {
  /** Files changed outside the plan and not yet put back, each with the hash it had before (null: there was none). */
  outside: Record<string, string | null>;
  /** The hashes a run started from, kept until its changes are worked out, in case NEXUS does not live to do it. */
  since: Record<string, string> | null;
  /** Which running NEXUS last went on from `since`; "": nobody, the read after its run failed. */
  by?: string;
  /** The run that was answered with the question, until the engine is seen to have recorded it. */
  asked?: string;
}
export interface ChangeStore { load(key: string): ChangeRecord | null; save(key: string, record: ChangeRecord): void }

export function memoryChanges(): ChangeStore {
  const kept = new Map<string, ChangeRecord>();
  return { load: (key) => kept.get(key) ?? null, save: (key, record) => { kept.set(key, record); } };
}

/**
 * A baseline that was never settled: left by a NEXUS that is gone, or by a run after which the workspace could not be
 * read. What differs outside the plan may be that run's or anyone's since, so it is held against nobody. The files are
 * returned for the owner to be asked about. The baseline is kept until the engine has recorded the run that asked: an
 * answer it discards, because the project was paused or halted meanwhile, is asked again. The run after a recorded one
 * starts from the workspace as it is then.
 */
export function unsettled(
  store: ChangeStore, key: string, now: ReadonlyMap<string, string>, allowed: (path: string) => boolean, by: string,
  runId: string, recorded: (runId: string) => boolean,
): string[] {
  const kept = store.load(key);
  if (!kept?.since || kept.by === by) return [];
  if (kept.asked !== undefined && recorded(kept.asked)) {
    store.save(key, { outside: kept.outside, since: null });
    return [];
  }
  const was = new Map(Object.entries(kept.since));
  const differ = [...new Set([...was.keys(), ...now.keys()])]
    .filter((path) => was.get(path) !== now.get(path) && !allowed(path) && !Object.hasOwn(kept.outside, path)).sort();
  if (differ.length > 0) store.save(key, { ...kept, asked: runId });
  return differ;
}

/** The read after a run failed: whose the changes are can no longer be told, so the next run asks. */
export function abandon(store: ChangeStore, key: string): void {
  const kept = store.load(key);
  if (kept?.since) store.save(key, { outside: kept.outside, since: kept.since, by: "" });
}

/**
 * Called before a run with the workspace as it is. The function returned is given the workspace once nothing of the run can
 * write any more, and answers with what the run changed and what is still changed outside the plan.
 */
export function watchChanges(store: ChangeStore, key: string, before: ReadonlyMap<string, string>, allowed: (path: string) => boolean, by = "") {
  const kept = store.load(key) ?? { outside: {}, since: null };
  const since = kept.since ?? Object.fromEntries(before);
  store.save(key, { outside: kept.outside, since, by });
  return (after: ReadonlyMap<string, string>): string[] => {
    const was = new Map(Object.entries(since));
    const outside = new Map(Object.entries(kept.outside));
    const changed = new Set([...was.keys(), ...after.keys()].filter((path) => was.get(path) !== after.get(path)));
    for (const [path, hash] of outside) {
      if ((after.get(path) ?? null) !== hash) continue;
      outside.delete(path);
      changed.delete(path); // putting a file back is no change to hold against anyone
    }
    for (const path of changed) if (!allowed(path) && !outside.has(path)) outside.set(path, was.get(path) ?? null);
    store.save(key, { outside: Object.fromEntries(outside), since: null });
    return [...new Set([...changed, ...outside.keys()])].sort();
  };
}
