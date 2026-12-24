/**
 * Requirement B5: unattended work is taken up again after an interruption, where that is known to be safe.
 *
 * The engine decides what may be taken up (Engine.autoRecover): finished work that is kept, a run that is known not to have
 * been carried out, and nothing the owner stopped. This looks at every assignment at start-up and while NEXUS runs, spaces
 * the retries of a provider that cannot be started, carries on what was being carried on when NEXUS ended, and keeps, for
 * the owner, why something was left.
 */
import type { Db } from "../db.ts";
import type { Engine } from "../engine.ts";
import { isAgentStep } from "../workflow.ts";
import { readJson, writeJson } from "./config.ts";
import type { DriveMarks, Intent, Scheduler } from "./scheduler.ts";
import { keyOf, standing } from "./scheduler.ts";

/** How long NEXUS waits before each new try at starting a provider program that could not be started. Then it stops. */
export const RETRY_DELAYS_MS: readonly number[] = Object.freeze([1, 2, 5, 10, 30, 60].map((m) => m * 60_000));
const SWEEP_EVERY_MS = 30_000;

const driveKey = (p: string, a: string): string => `drive:${p}/${a}`;
const noteKey = (p: string, a: string): string => `recovery:${p}/${a}`;
const retryKey = (p: string, a: string): string => `autoretry:${p}/${a}`;
/** The last run there was when this record first met a NEXUS that takes work up by itself. Those runs stay the owner's to decide. */
const SINCE_KEY = "recovery_since_run";

/** What NEXUS was asked to run and has not finished running. */
export function driveMarks(db: Db): DriveMarks {
  // Noted when the scheduler is made, before it can start a run.
  if (readJson<number>(db, SINCE_KEY) === undefined || readJson<number>(db, SINCE_KEY) === null) {
    writeJson(db, SINCE_KEY, (db.prepare("SELECT COALESCE(MAX(rowid),0) n FROM agent_runs").get() as { n: number }).n);
  }
  return {
    set: (p, a, intent) => writeJson(db, driveKey(p, a), intent),
    get: (p, a) => {
      const kept = readJson<Partial<Intent>>(db, driveKey(p, a));
      return kept && typeof kept.single === "boolean" && typeof kept.at === "number" && typeof kept.gen === "string" ? kept as Intent : null;
    },
    off: (p, a) => { db.prepare("DELETE FROM meta WHERE key=?").run(driveKey(p, a)); },
  };
}

export interface RecoveryNote { at: string; why: string }
/** Why the assignment was not taken up by itself, in words for the owner, or null. */
export const recoveryNote = (db: Db, projectId: string, assignmentId: string): RecoveryNote | null => readJson<RecoveryNote>(db, noteKey(projectId, assignmentId)) ?? null;

export class AutoRecovery {
  #engine: Engine;
  #db: Db;
  #scheduler: Scheduler;
  #marks: DriveMarks;
  #now: () => number;
  #timer: NodeJS.Timeout | undefined;

  constructor(opts: { engine: Engine; db: Db; scheduler: Scheduler; now?: () => number }) {
    this.#engine = opts.engine;
    this.#db = opts.db;
    this.#scheduler = opts.scheduler;
    this.#marks = driveMarks(opts.db);
    this.#now = opts.now ?? Date.now;
  }

  start(everyMs = SWEEP_EVERY_MS): void {
    if (this.#timer) return;
    this.sweep();
    this.#timer = setInterval(() => this.sweep(), everyMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  sweep(): void {
    if (this.#engine.stopping) return;
    for (const project of this.#engine.registry.listProjects()) {
      for (const a of this.#engine.listAssignments(project.id)) {
        // One assignment that cannot be looked at does not stop the others from being looked at.
        try { this.#look(project.id, a.id); }
        catch (e) { this.#note(project.id, a.id, `NEXUS could not take this up by itself: ${(e as Error).message}`); }
      }
    }
  }

  #look(projectId: string, id: string): void {
    if (this.#scheduler.inFlight.has(keyOf(projectId, id))) return;
    const before = this.#engine.get(projectId, id)!;
    let intent = this.#marks.get(projectId, id);
    // A request the owner has since stopped or changed is forgotten, not kept for when the stop is removed.
    if (intent && !standing(this.#engine, projectId, id, intent)) { this.#marks.off(projectId, id); intent = null; }
    const retry = readJson<{ step: string; tries: number; nextAt: number }>(this.#db, retryKey(projectId, id));
    const step = before.retryState ?? before.state;
    // Once the work is past the step that was being retried, its count is finished with.
    if (retry && before.state !== "BLOCKED" && step !== retry.step) this.#db.prepare("DELETE FROM meta WHERE key=?").run(retryKey(projectId, id));
    const tried = retry && retry.step === step ? retry : null;
    const due = tried !== null && tried.tries < RETRY_DELAYS_MS.length && this.#now() >= tried.nextAt;
    const result = this.#engine.autoRecover(projectId, id, { retryBlocked: due, afterRun: readJson<number>(this.#db, SINCE_KEY) ?? 0, authorised: intent !== null });
    switch (result.outcome) {
      case "waiting": this.#note(projectId, id, result.why); return;
      case "retry-later": {
        const next = tried ?? { step, tries: 0, nextAt: this.#now() + RETRY_DELAYS_MS[0]! };
        if (tried === null) writeJson(this.#db, retryKey(projectId, id), next);
        this.#note(projectId, id, next.tries >= RETRY_DELAYS_MS.length
          ? `NEXUS gave up after ${next.tries} tries: ${result.why} Put that right, then approve the retry.`
          : `${result.why} NEXUS will try again by itself at ${new Date(next.nextAt).toISOString()}; nothing was sent to the provider.`);
        return;
      }
      case "resumed": case "used":
        this.#clear(projectId, id);
        if (result.retried) {
          const tries = (tried?.tries ?? 0) + 1;
          writeJson(this.#db, retryKey(projectId, id), { step, tries, nextAt: this.#now() + (RETRY_DELAYS_MS[tries] ?? 0) });
        }
        // As it was asked for: on to the next decision, or that one step. Finished work of a single step needs no run at all.
        if (intent && !intent.single) this.#scheduler.kick(projectId, id);
        else if (result.outcome === "resumed") this.#scheduler.kick(projectId, id, true);
        else this.#marks.off(projectId, id);
        return;
      case "idle": {
        this.#clear(projectId, id);
        const now = this.#engine.get(projectId, id)!;
        if (!intent || !isAgentStep(now.state) || this.#engine.approvals.openRequest(projectId, id)) return;
        if (intent.single) this.#marks.off(projectId, id);
        else this.#scheduler.kick(projectId, id);
      }
    }
  }

  #note(projectId: string, id: string, why: string): void {
    if (recoveryNote(this.#db, projectId, id)?.why === why) return;
    writeJson(this.#db, noteKey(projectId, id), { at: new Date(this.#now()).toISOString(), why });
  }

  #clear(projectId: string, id: string): void {
    this.#db.prepare("DELETE FROM meta WHERE key=?").run(noteKey(projectId, id));
  }
}
