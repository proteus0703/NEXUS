/**
 * The execution side of a package: records, test results, git references, screenshots and command output of the runs that
 * belong to this project in the engine's record. Evidence of any other run is left out. Every file is bounded; text is
 * redacted. A screenshot is a picture of what a page showed and can be neither checked nor redacted, so it is included
 * only when asked for.
 */
import { createHash } from "node:crypto";
import type { ExecutionRecord, RecordFilter } from "../execution/ledger.ts";
import type { EvidenceItem } from "../execution/types.ts";
import type { RunUsage } from "../isolation/types.ts";
import { iso, newest, type Missing, type Truncation } from "./collect.ts";
import type { Steps } from "./steps.ts";
import type { ZipEntry } from "./zip.ts";

/** What a package needs from the execution layer. ExecutionService is one. */
export interface ExecutionSource {
  host: {
    root: string;
    records(filter?: RecordFilter): ExecutionRecord[];
    evidence(projectId: string): EvidenceItem[];
    readEvidence(projectId: string, id: string): { item: EvidenceItem; data: Buffer };
  };
}

export interface PackageLimits {
  maxItems: number; maxTextLength: number; maxEvidenceFiles: number; maxTextFileBytes: number; maxScreenshotBytes: number;
  /** All evidence files together. */
  maxEvidenceBytes: number;
  /** Screenshots shown inside the report itself; the rest are linked. */
  maxEmbeddedBytes: number;
}
export const DEFAULT_LIMITS: PackageLimits = {
  maxItems: 2000, maxTextLength: 8000, maxEvidenceFiles: 300, maxTextFileBytes: 1024 * 1024, maxScreenshotBytes: 4 * 1024 * 1024,
  maxEvidenceBytes: 32 * 1024 * 1024, maxEmbeddedBytes: 8 * 1024 * 1024,
};
/** A file larger than this is not even read. */
const MAX_READ = 16 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const segment = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) || "_";

export interface EvidenceEntry {
  id: string; kind: string; label: string; runId: string; assignmentId: string; createdAt: string | null;
  /** Where the file is in the package; null when it is not. */
  path: string | null; bytes: number;
  /** Set only when the file in the package is byte for byte what was recorded. */
  sha256AsRecorded: string | null;
  alteredByRedaction: boolean; truncated: boolean; note: string | null;
}
export interface TestResult {
  assignmentId: string; runId: string; evidenceId: string; at: string | null; command: string; outcome: string | null; exitCode: number | null;
  /** As printed by the test runner: the program's own output. */
  tests: number | null; passed: number | null; failed: number | null; skipped: number | null;
}
export interface GitReference { assignmentId: string; runId: string; evidenceId: string; at: string | null; branch: string; commit: string; subject: string }
export interface ExecutionSection {
  available: boolean;
  records: Array<Omit<ExecutionRecord, "pid" | "projectId" | "startedAt" | "endedAt" | "usage"> & {
    startedAt: string | null; endedAt: string | null;
    /** For a confined program: the backend it ran under and who enforced each guarantee; null for anything else. */
    heldBy: Pick<RunUsage, "backend" | "enforces"> | null;
  }>;
  testResults: TestResult[]; gitReferences: GitReference[]; evidence: EvidenceEntry[];
}

function testResult(text: string): Pick<TestResult, "outcome" | "exitCode" | "tests" | "passed" | "failed" | "skipped"> {
  const head = /^outcome: ([a-z-]+), exit code (-?\d+|null)/m.exec(text);
  const count = (name: string): number | null => {
    const found = [...text.matchAll(new RegExp(`^(?:ℹ|#) ${name} (\\d+)\\s*$`, "gm"))].at(-1);
    return found ? Number(found[1]) : null;
  };
  return { outcome: head?.[1] ?? null, exitCode: head && head[2] !== "null" ? Number(head[2]) : null, tests: count("tests"), passed: count("pass"), failed: count("fail"), skipped: count("skipped") };
}

export interface ExecutionInput {
  source: ExecutionSource | undefined; projectId: string; assignmentId: string | undefined;
  /** Run id to assignment id, for this project. */
  runs: ReadonlyMap<string, string>;
  limits: PackageLimits;
  /** Whether screenshots go into the package. */
  screenshots: boolean;
  /** Redacts secrets and host paths. */
  clean: (text: string) => string;
  missing: Missing[]; truncations: Truncation[]; excluded: string[];
}

export function* collectExecution(input: ExecutionInput): Steps<{ section: ExecutionSection; files: ZipEntry[]; screenshotsLeftOut: number }> {
  const { source, projectId, assignmentId, runs, limits, clean, missing, truncations, excluded } = input;
  const section: ExecutionSection = { available: source !== undefined, records: [], testResults: [], gitReferences: [], evidence: [] };
  const files: ZipEntry[] = [];
  let screenshotsLeftOut = 0;
  const finish = (): { section: ExecutionSection; files: ZipEntry[]; screenshotsLeftOut: number } => {
    const why = source ? "none recorded for the runs in this package" : "the execution layer was not available when the package was made";
    if (section.records.length === 0) missing.push({ item: "execution records", reason: why });
    if (section.testResults.length === 0) missing.push({ item: "test results", reason: why });
    if (section.gitReferences.length === 0) missing.push({ item: "git references", reason: why });
    if (screenshotsLeftOut) {
      excluded.push(`${screenshotsLeftOut} screenshot(s) were recorded and left out. NEXUS cannot read what a picture shows, so it cannot redact one. They are included only when asked for as the package is made, and a person then has to look at each.`);
    } else if (!section.evidence.some((e) => e.kind === "screenshot" && e.path !== null)) missing.push({ item: "screenshots", reason: why });
    return { section, files, screenshotsLeftOut };
  };
  if (!source) return finish();

  const inScope = (runId: string): boolean => runs.has(runId) && (assignmentId === undefined || runs.get(runId) === assignmentId);
  let foreignRecords = 0;
  const found = source.host.records({ projectId }).filter((r) => {
    if (r.projectId !== projectId) return false;
    // Settings and registrations of the project belong to no run.
    if (r.runId === "") return r.assignmentId === "";
    if (inScope(r.runId)) return true;
    if (!runs.has(r.runId)) foreignRecords++;
    return false;
  });
  section.records = newest(found, limits.maxItems, "execution records", truncations).map((r) => ({
    id: r.id, kind: r.kind, role: r.role, assignmentId: r.assignmentId, runId: r.runId, summary: r.summary, outcome: r.outcome,
    startedAt: iso(r.startedAt), endedAt: iso(r.endedAt),
    heldBy: r.usage ? { backend: r.usage.backend, enforces: r.usage.enforces } : null,
  }));

  let foreignEvidence = 0;
  const items = source.host.evidence(projectId).map((item) => ({ item, runId: item.file.split("/")[2] ?? "" })).filter(({ runId }) => {
    if (!runs.has(runId)) foreignEvidence++;
    return inScope(runId);
  });
  if (foreignRecords || foreignEvidence) {
    excluded.push(`${foreignRecords} execution record(s) and ${foreignEvidence} evidence file(s) are not linked to a run of this project in this database and were left out.`);
  }

  let total = 0;
  let overBudget = 0;
  let cut = 0;
  for (const { item, runId } of newest(items, limits.maxItems, "evidence items", truncations)) {
    const entry: EvidenceEntry = {
      id: item.id, kind: item.kind, label: item.label, runId, assignmentId: runs.get(runId)!, createdAt: iso(item.createdAt), path: null,
      bytes: item.bytes, sha256AsRecorded: null, alteredByRedaction: false, truncated: false, note: null,
    };
    section.evidence.push(entry);
    yield; // one file is read and cleaned in a step
    const gone = (reason: string): void => { entry.note = reason; missing.push({ item: `evidence ${item.id}`, reason }); };
    if (item.bytes > MAX_READ) { gone("the file is too large to be read into a package"); continue; }
    let data: Buffer;
    // The store's own message may name host paths; it is not repeated.
    try { data = source.host.readEvidence(projectId, item.id).data; }
    catch { gone("the file could not be read, or no longer has the content it was recorded with"); continue; }

    const picture = item.kind === "screenshot";
    let content = data;
    if (picture) {
      if (!data.subarray(0, 8).equals(PNG)) { gone("the file is not a PNG picture"); continue; }
      // It was still read, so that a file altered or lost since it was recorded is reported either way.
      if (!input.screenshots) { entry.note = "left out: screenshots are included only when asked for, because NEXUS cannot check what a picture shows"; screenshotsLeftOut++; continue; }
      if (data.length > limits.maxScreenshotBytes) { entry.truncated = true; entry.note = "left out: larger than the limit for one screenshot"; cut++; continue; }
    } else {
      const text = data.toString("utf8");
      const base = { assignmentId: entry.assignmentId, runId, evidenceId: item.id, at: entry.createdAt };
      if (item.kind === "command" && item.label.startsWith("node-test")) section.testResults.push({ ...base, command: item.label, ...testResult(text) });
      if (item.kind === "command" && item.label === "git commit") {
        for (const m of text.matchAll(/^\[([^\]\s]+)(?: \([^)]*\))? ([0-9a-f]{7,40})\] (.*)$/gm)) section.gitReferences.push({ ...base, branch: m[1]!, commit: m[2]!, subject: m[3]!.trim() });
      }
      let safe = Buffer.from(clean(text), "utf8");
      entry.alteredByRedaction = !safe.equals(data);
      if (safe.length > limits.maxTextFileBytes) {
        safe = Buffer.concat([safe.subarray(0, limits.maxTextFileBytes), Buffer.from("\n[truncated: the rest of this file is not in the package]\n")]);
        entry.truncated = true;
        cut++;
      }
      content = safe;
    }
    if (files.length >= limits.maxEvidenceFiles || total + content.length > limits.maxEvidenceBytes) {
      entry.note = "left out: the package's limit on evidence files was reached";
      overBudget++;
      continue;
    }
    total += content.length;
    entry.path = `evidence/${segment(runId)}/${segment(item.id)}.${picture ? "png" : "txt"}`;
    entry.bytes = content.length;
    if (content.equals(data)) entry.sha256AsRecorded = sha256(data);
    files.push({ name: entry.path, data: content });
  }
  if (overBudget) truncations.push({ what: "evidence files", detail: `${overBudget} file(s) left out: the limit of ${limits.maxEvidenceFiles} files or ${limits.maxEvidenceBytes} bytes was reached` });
  if (cut) truncations.push({ what: "evidence file size", detail: `${cut} file(s) larger than the per-file limit were cut or left out` });
  return finish();
}
