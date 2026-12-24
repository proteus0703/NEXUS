/**
 * The fail-closed gate for the operational UI. Every control action is allowed only while ALL of:
 *  - the database carries the disposable-demonstration marker and lies inside var/ui-demo, or carries the operational
 *    marker and lies inside var/operational (never both);
 *  - every adapter registered with the engine reports kind "simulated";
 *  - (when an assignment is named) every recorded session of that assignment used a simulated adapter.
 * It is evaluated at start-up and again on every mutating request, so a changed condition closes the gate immediately.
 */
import type { Db } from "../db.ts";
import { allRows, getRow } from "../db.ts";
import type { Engine } from "../engine.ts";
import { DEMO_MARKER_KEY, isInsideDemoRoot, isInsideOperationalRoot, OPERATIONAL_MARKER_KEY } from "./confine.ts";

export interface GateStatus { ok: boolean; reasons: string[] }

export function databaseFile(db: Db): string {
  const rows = allRows<{ name: string; file: string }>(db, "PRAGMA database_list");
  return rows.find((r) => r.name === "main")?.file ?? "";
}

/** Which kind of record this is. Operational records are never treated as a demonstration, or the reverse. */
export function isOperational(db: Db): boolean {
  return getRow(db, "SELECT 1 AS x FROM meta WHERE key=?", OPERATIONAL_MARKER_KEY) !== undefined;
}

export function checkGate(engine: Engine, db: Db, assignment?: { projectId: string; id: string }): GateStatus {
  const reasons: string[] = [];
  try {
    const demo = getRow(db, "SELECT 1 AS x FROM meta WHERE key=?", DEMO_MARKER_KEY) !== undefined;
    if (isOperational(db)) {
      if (demo) reasons.push("the database carries both the demonstration and the operational marker");
      if (!isInsideOperationalRoot(databaseFile(db))) reasons.push("the database file is not inside var/operational");
    } else {
      if (!demo) reasons.push("the database does not carry the disposable-demonstration marker");
      if (!isInsideDemoRoot(databaseFile(db))) reasons.push("the database file is not inside var/ui-demo");
    }
    const kinds = engine.agentKinds();
    if (kinds.length === 0) reasons.push("no adapters are registered");
    for (const k of kinds) if (k.kind !== "simulated") reasons.push(`adapter ${k.agentId} is of kind ${JSON.stringify(k.kind)}, not simulated`);
    if (assignment) {
      const real = getRow<{ c: number }>(db, "SELECT count(*) c FROM agent_sessions WHERE project_id=? AND assignment_id=? AND adapter<>'simulated'", assignment.projectId, assignment.id)?.c ?? 0;
      if (real > 0) reasons.push(`assignment ${assignment.id} has ${real} session(s) that did not use a simulated adapter`);
    }
  } catch (e) {
    reasons.push(`the gate could not be evaluated (${e instanceof Error ? e.message : "unknown error"})`);
  }
  return { ok: reasons.length === 0, reasons };
}
