/** The branch switches of a project that never finished, as the record has them. */
import type { ExecutionRecord, Ledger } from "./ledger.ts";
import { SWITCH_WRITING } from "./recovery.ts";

export interface OpenSwitch {
  record: ExecutionRecord;
  from: string;
  to: string;
  /** Its files were being written, so the workspace has to be compared before anything is concluded. */
  writing: boolean;
  /** The branch the owner chose to keep the workspace on, once they have. */
  keep: string | null;
}

/**
 * The switch that left the project's workspace holding files of both branches, while the owner has not chosen. Its record
 * says "mixed" from the moment that is known; until the choice nothing is run or changed there.
 */
export function mixedSwitch(ledger: Ledger, projectId: string): OpenSwitch | null {
  return openSwitches(ledger, projectId).find((s) => s.keep === null && s.record.outcome === "mixed") ?? null;
}

export function openSwitches(ledger: Ledger, projectId: string): OpenSwitch[] {
  return ledger.records({ projectId, kind: "branch-switch" }).flatMap((record) => {
    const keep = record.outcome.startsWith("keep:") ? record.outcome.slice("keep:".length) : null;
    if (keep === null && record.outcome !== "interrupted" && record.outcome !== "mixed") return [];
    const [, from, to] = /^branch switch from (\S+) to (\S+?)(?:, files being written)?$/.exec(record.summary) ?? [];
    if (from === undefined || to === undefined) return [];
    return [{ record, from, to, writing: record.outcome === "mixed" || record.summary.endsWith(SWITCH_WRITING), keep }];
  });
}
