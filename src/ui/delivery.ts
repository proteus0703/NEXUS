/**
 * What the owner is handed with finished work: the instructions the Implementer recorded and the Architect verified, the files the reports
 * named and whether they are there now, and what was checked. Read from the record and the workspace; nothing is written, run or guessed.
 */
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { LOCAL_ADDRESS, validate } from "../schemas.ts";
import { isInsideBoundary } from "../registry.ts";
import type { Db } from "../db.ts";
import type { Engine } from "../engine.ts";
import type { ImplementationReport, VerificationResult } from "../documents.ts";
import type { DeliveryView } from "./model.ts";

const WITHOUT = "No delivery instructions were recorded for this assignment: it was made before NEXUS asked for them, or its report holds none. Nothing is guessed in their place; the files, the folder and what was verified are below.";

const stat = (path: string) => { try { return statSync(path); } catch { return null; } };

/** The full path of the entry file, only if it is an .html file that really lies inside the workspace (links followed). */
export function entryPath(root: string, entry: string | undefined): string | null {
  if (!entry || !/\.html?$/i.test(entry) || !isInsideBoundary(root, entry)) return null;
  const path = resolve(root, entry);
  if (!stat(path)?.isFile()) return null;
  try { return isInsideBoundary(realpathSync(root), realpathSync(path)) ? path : null; }
  catch { return null; }
}

/** An address of this computer that a browser could open. */
const usableAddress = (address: string): boolean => LOCAL_ADDRESS.test(address) && URL.canParse(address);

export const isFolder = (path: string): boolean => stat(path)?.isDirectory() === true;

/** Null until there is work to hand over: the Architect has passed it (the owner is being asked) or the owner has accepted it. */
export function deliveryView(engine: Engine, db: Db, projectId: string, assignmentId: string): DeliveryView | null {
  const h = engine.history(projectId, assignmentId);
  const project = engine.registry.getProject(projectId);
  if (!h || !project) return null;
  const a = h.assignment;
  if (a.state !== "ACCEPTED" && a.state !== "AWAITING_OWNER_APPROVAL") return null;
  const current = h.candidates.find((c) => c.id === a.currentCandidateId);
  if (!current) return null;
  const root = project.workspaceRoot;
  // What the record holds is read through the same schema it was taken by: anything else is treated as absent.
  const report = (candidateId: string): ImplementationReport | null => {
    const row = db.prepare("SELECT report_json FROM candidates WHERE project_id=? AND id=?").get(projectId, candidateId) as { report_json: string } | undefined;
    let stored: unknown;
    try { stored = JSON.parse(row?.report_json ?? "null"); } catch { return null; }
    const v = validate("implementationReport", stored);
    return v.ok ? v.value : null;
  };
  const latest = report(current.id);
  const recorded = latest?.delivery ?? null;
  const unusableAddress = recorded?.address !== undefined && !usableAddress(recorded.address) ? recorded.address : null;
  // The record keeps what the provider answered; only what is shown here leaves an unusable address out of the instructions.
  const instructions = recorded && unusableAddress !== null ? (({ address: _unusable, ...rest }) => rest)(recorded) : recorded;
  const assessed = h.runs.filter((r) => r.step === "ARCHITECT_ASSESSMENT" && r.status === "completed")
    .map((r) => validate("verificationResult", r.output))
    .flatMap((v): VerificationResult[] => (v.ok && v.value.candidateId === current.id ? [v.value] : [])).at(-1);
  const assessment = assessed;
  const asOf = h.runs.filter((r) => r.step === "ARCHITECT_ASSESSMENT" && r.status === "completed").at(-1)?.endedAt ?? current.createdAt;
  // What other assignments have recorded in the same folder since. A change made by hand or by a run that left no candidate is not known.
  const later = db.prepare("SELECT a.title, c.report_json FROM candidates c JOIN assignments a ON a.project_id=c.project_id AND a.id=c.assignment_id WHERE c.project_id=? AND c.assignment_id<>? AND c.rowid>(SELECT rowid FROM candidates WHERE project_id=? AND id=?) ORDER BY c.rowid")
    .all(projectId, a.id, projectId, current.id) as Array<{ title: string; report_json: string }>;
  const changedBy = new Map<string, string>();
  for (const row of later) {
    let stored: unknown;
    try { stored = JSON.parse(row.report_json); } catch { continue; }
    const v = validate("implementationReport", stored);
    if (v.ok) for (const change of v.value.changes) changedBy.set(change.path, row.title);
  }
  const review = h.runs.filter((r) => r.step === "INDEPENDENT_REVIEW" && r.status === "completed")
    .map((r) => validate("reviewFindings", r.output))
    .flatMap((v) => (v.ok && v.value.candidateId === current.id ? [v.value] : [])).at(-1);

  // A later correction reports only what it changed, so every candidate is read, the newest word on a file winning.
  const files = new Map<string, string>();
  for (const c of h.candidates) for (const change of report(c.id)?.changes ?? []) files.set(change.path, change.description);

  const requirements = engine.registry.getSnapshot(projectId, a.snapshotId)?.requirements ?? [];
  const results = new Map((assessment?.results ?? []).map((r) => [r.requirementId,
    // "Not met" only for a fault the Architect classed as the work's own; an access problem is not checked, and no cause is neither.
    r.result !== "unmet" || r.cause === "implementation" ? r.result : r.cause === "operational" ? "unverified" : "unclear"] as const));
  const partial = (latest?.requirementCoverage ?? []).filter((c) => c.status !== "implemented").map((c) => `Reported as ${c.status.replaceAll("_", " ")}: requirement ${c.requirementId}.`);
  const accepted = h.transitions.filter((t) => t.event === "OWNER_ACCEPTED").at(-1)?.at ?? null;

  return {
    final: a.state === "ACCEPTED",
    acceptedAt: accepted,
    folder: root,
    folderThere: isFolder(root),
    instructions,
    note: !instructions ? WITHOUT
      : assessment?.delivery?.result === "met" ? "Recorded by the Implementer and verified by the Architect against the work. NEXUS runs none of it."
      : "Recorded by the Implementer. No verification of them by the Architect is on record.",
    files: [...files].map(([path, description]) => ({ path, description, there: isInsideBoundary(root, path) && stat(resolve(root, path)) !== null, changedBy: changedBy.get(path) ?? null })),
    asOf,
    changedSince: [...new Set(later.map((row) => row.title))],
    unusableAddress,
    verification: requirements.map((r) => ({ requirementId: r.id, text: r.text, result: results.get(r.id) ?? "not recorded" })),
    review: review?.verdict ?? null,
    limitations: [
      ...(instructions?.limitations ?? []),
      ...partial,
      ...(review?.findings ?? []).filter((f) => f.severity === "non_blocking").map((f) => `Reviewer's note: ${f.description}`),
    ],
    application: instructions && entryPath(root, instructions.entry) ? instructions.entry! : null,
  };
}
