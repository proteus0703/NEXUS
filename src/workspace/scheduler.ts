/**
 * Runs assignments up to their next decision, several at once, within the limits (NEXUS-04A).
 *
 * It is not a background service. Work starts only when the owner asks. An assignment that must wait for a slot is held
 * in a list and tried again when another run ends or a setting changes, never on a timer. Each assignment is held at most
 * once and every run is bounded by the engine. What a configuration or a consent refused is offered again when the owner changes one. An entry remembers where the assignment's history stood: a pause, halt or
 * any other change since then drops it, so resuming never launches anything by itself.
 *
 * What was asked to run is marked on the record until it has (requirement B5): to the next decision or one step only, the
 * transition it was asked after and the engine's stop generation. So work NEXUS was carrying on when it ended, or whose
 * provider program could not be started, can be taken up again as it was asked for, and never after the owner stopped it.
 */
import type { Engine } from "../engine.ts";
import { NexusError } from "../errors.ts";
import { isAgentStep } from "../workflow.ts";

export interface DriveResult { state: string; ran: boolean; discarded: boolean; waiting?: string }
export interface Queued { projectId: string; assignmentId: string; reason: string }
/** What was asked for, and the last transition at the time: the request stands only while that is still the last. */
interface Held extends Queued { single: boolean; at: number; intent: Intent }
/** A request to run: `single` for one step, and where the record stood when it was made. */
export interface Intent { single: boolean; at: number; gen: string }
export interface DriveMarks { set(projectId: string, assignmentId: string, intent: Intent): void; get(projectId: string, assignmentId: string): Intent | null; off(projectId: string, assignmentId: string): void }

export const intentNow = (engine: Engine, projectId: string, assignmentId: string, single: boolean): Intent =>
  ({ single, at: engine.history(projectId, assignmentId)?.transitions.at(-1)?.seq ?? 0, gen: engine.stopGeneration(projectId) });
/** Whether a request still stands: the owner has stopped nothing since, and every change to the assignment since is NEXUS's own. */
export const standing = (engine: Engine, projectId: string, assignmentId: string, intent: Intent): boolean =>
  intent.gen === engine.stopGeneration(projectId) && !(engine.history(projectId, assignmentId)?.transitions ?? []).some((t) => t.seq > intent.at && !t.actor.startsWith("engine:"));

const MAX_STEPS = 25;
export const keyOf = (projectId: string, assignmentId: string): string => `${projectId}/${assignmentId}`;

export class Scheduler {
  /** Keys "project/assignment" being driven by this process. */
  readonly inFlight = new Set<string>();
  #queue = new Map<string, Held>();
  #refused = new Map<string, Held>();
  #work = new Set<Promise<unknown>>();
  #engine: Engine;
  #closed = false;
  #marks: DriveMarks | undefined;

  constructor(engine: Engine, marks?: DriveMarks) {
    this.#engine = engine;
    this.#marks = marks;
    engine.whenStoppedRunEnds(() => this.#pump());
  }

  /** The project is put away, or taken out again: nothing asked for before runs without being asked for anew. */
  forget(projectId: string): void {
    for (const entries of [this.#queue, this.#refused]) for (const [key, e] of entries) if (e.projectId === projectId) entries.delete(key);
    for (const a of this.#engine.listAssignments(projectId)) this.#marks?.off(projectId, a.id);
  }

  queued(): Queued[] { return this.#current(this.#queue); }
  /** Everything a limit or configuration is holding back: what is waiting, then what was refused. */
  held(): Queued[] { return [...this.#current(this.#queue), ...this.#current(this.#refused)]; }

  /**
   * A limit, team, connection or consent changed: what was refused is offered again, as what waits is. Only what still stands: a pause, a halt, a
   * withdrawn consent or a changed connection since it was asked for has already taken it out.
   */
  reconsider(): void {
    this.#current(this.#refused); // forgets what no longer stands
    for (const [key, entry] of this.#refused) this.#queue.set(key, entry);
    this.#refused.clear();
    this.#pump();
  }

  /**
   * For shutdown. Steps under way end as they will and are the last: nothing kicked or waiting is started, so the runs that
   * end while NEXUS closes do not hand their slots to new ones.
   */
  close(): void { this.#closed = true; }

  /** Runs steps until a human is needed or the run has to wait. `single` stops after one step. */
  async drive(projectId: string, assignmentId: string, single = false): Promise<DriveResult> {
    const key = keyOf(projectId, assignmentId);
    if (this.inFlight.has(key)) throw new NexusError("RUN_IN_FLIGHT", "a run is already in flight for this assignment");
    this.inFlight.add(key);
    this.#queue.delete(key);
    this.#refused.delete(key);
    let ran = false;
    let intent: Intent | null = null;
    try {
      const state = this.#engine.get(projectId, assignmentId)?.state;
      if (state !== undefined && isAgentStep(state)) {
        intent = intentNow(this.#engine, projectId, assignmentId, single);
        this.#marks?.set(projectId, assignmentId, intent);
      }
      for (let i = 0; ; i++) {
        const r = await this.#engine.step(projectId, assignmentId);
        ran ||= r.ran;
        if (r.ran) this.#pump();
        const out: DriveResult = { state: r.assignment.state, ran, discarded: r.discarded === true };
        if (r.deferred) {
          (r.deferred.retryable ? this.#queue : this.#refused).set(key, { projectId, assignmentId, reason: r.deferred.reason, single, at: this.#position(projectId, assignmentId), intent: intent ?? intentNow(this.#engine, projectId, assignmentId, single) });
          return { ...out, waiting: r.deferred.reason };
        }
        if (!r.ran || r.discarded || single || this.#closed) return out;
        if (intent && !standing(this.#engine, projectId, assignmentId, intent)) return out;
        // A batch ends here so that others get a turn. The work is not done: it goes back in line.
        if (i >= MAX_STEPS - 1) {
          if (intent) this.#queue.set(key, { projectId, assignmentId, reason: "waiting for its next turn", single, at: this.#position(projectId, assignmentId), intent });
          return out;
        }
      }
    } finally {
      this.inFlight.delete(key);
      // A run NEXUS ended because it is stopping, and one that is waiting for room, are still to be carried on.
      // So is a step that ran and stopped short, which recovery may take up again, unless the owner has stopped it.
      if (!this.#closed && !this.#engine.stopping && !this.#queue.has(key) && !this.#refused.has(key)) {
        const state = ran ? this.#engine.get(projectId, assignmentId)?.state : undefined;
        const short = (state === "BLOCKED" || state === "INTERRUPTED") && intent !== null && standing(this.#engine, projectId, assignmentId, intent);
        if (!short) this.#marks?.off(projectId, assignmentId);
      }
      // Only a run that ended can have freed capacity. Offering it after a refusal would spin.
      if (ran) this.#pump();
    }
  }

  /** Starts driving without waiting. A refusal (halted, paused, gate) simply means nothing runs. */
  kick(projectId: string, assignmentId: string, single = false): void {
    if (this.#closed || this.inFlight.has(keyOf(projectId, assignmentId))) return;
    const work: Promise<unknown> = this.drive(projectId, assignmentId, single).catch(() => undefined).finally(() => this.#work.delete(work));
    this.#work.add(work);
  }

  /** Resolves when nothing started by kick() or by the queue is still running. */
  async idle(): Promise<void> {
    while (this.#work.size > 0) await Promise.all([...this.#work]);
  }

  #position(projectId: string, assignmentId: string): number {
    return this.#engine.history(projectId, assignmentId)?.transitions.at(-1)?.seq ?? 0;
  }

  /** The entries that still stand. The others are forgotten. */
  #current(entries: Map<string, Held>): Queued[] {
    for (const [key, e] of entries) {
      if (this.#position(e.projectId, e.assignmentId) === e.at && standing(this.#engine, e.projectId, e.assignmentId, e.intent)) continue;
      entries.delete(key);
      if (!this.inFlight.has(key)) this.#marks?.off(e.projectId, e.assignmentId);
    }
    return [...entries.values()].map(({ projectId, assignmentId, reason }) => ({ projectId, assignmentId, reason }));
  }

  /** Offers the free capacity to whatever is waiting, oldest first. An entry that is still refused goes back in line. */
  #pump(): void {
    if (this.#closed) return; // what waits is left as it is
    this.#current(this.#queue);
    for (const [key, entry] of [...this.#queue]) {
      if (this.inFlight.has(key)) continue;
      this.#queue.delete(key);
      this.kick(entry.projectId, entry.assignmentId, entry.single);
    }
  }
}
