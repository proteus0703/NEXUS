import { isAssignmentRequirement } from "./requirements.ts";
import { posix, win32 } from "node:path";
import type { Db } from "./db.ts";
import { allRows, getRow, withTransaction } from "./db.ts";
import { digestOf } from "./digest.ts";
import { NexusError } from "./errors.ts";

export interface ProjectConfig {
  maxCorrectionCycles: number; // review->correction rounds allowed before a human must intervene
  maxAgentRuns: number;        // total agent invocations allowed per assignment
  maxTurnsPerRun: number;      // turns a single agent run may report
  maxStepAttempts: number;     // attempts allowed for one step (initial + retries)
  runTimeoutMs: number;        // wall-clock bound for one agent run
}
/**
 * The most turns one run of a provider's own program is started with (Standard Mode, `--max-turns`; in use since NEXUS-14 Q1). A new project
 * accepts as many: with a lower bound here, a run the program was allowed to finish would be refused afterwards, its work and its cost lost and the
 * assignment ended (found preparing Q7; the earlier default was 20). Stored projects keep the bound they were made with.
 */
export const PROGRAM_TURN_LIMIT = 40;
export const DEFAULT_CONFIG: ProjectConfig = {
  maxCorrectionCycles: 2, maxAgentRuns: 20, maxTurnsPerRun: PROGRAM_TURN_LIMIT, maxStepAttempts: 2,
  // Ten minutes: the default for one program an agent runs, and for one provider run, so that neither is cut short by the
  // step around it. A real step takes minutes; the 30 s of earlier versions ended every one. Stored projects keep theirs.
  runTimeoutMs: 10 * 60_000,
};
const CONFIG_MIN: Record<keyof ProjectConfig, number> = {
  maxCorrectionCycles: 0, maxAgentRuns: 1, maxTurnsPerRun: 1, maxStepAttempts: 1, runTimeoutMs: 1,
};

export interface Project { id: string; name: string; workspaceRoot: string; config: ProjectConfig; createdAt: string }
export interface Requirement { id: string; text: string }
export interface Snapshot { id: string; projectId: string; version: number; digest: string; requirements: Requirement[]; frozenAt: string }

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/;
const invalid = (msg: string) => new NexusError("INVALID_INPUT", msg);

/** Logical (string-level) workspace check. This is NOT OS-enforced isolation. */
export function isInsideBoundary(root: string, candidate: string): boolean {
  if (typeof root !== "string" || typeof candidate !== "string" || candidate.trim() === "" || candidate.includes("\0")) return false;
  const driveRoot = /^[A-Za-z]:[\\/]/.test(root);
  const uncRoot = /^[\\/]{2}[^\\/]/.test(root);
  const windows = driveRoot || uncRoot;
  if (!windows && candidate.includes("\\")) return false;       // backslash is a separator on Windows: refuse to guess
  if (/^[\\/]{2}/.test(candidate) && !uncRoot) return false;   // UNC / network path outside a UNC workspace
  if (windows && /^[\\/](?![\\/])/.test(candidate)) return false; // drive-less rooted path: resolves against the current drive
  if (/^[A-Za-z]:(?![\\/])/.test(candidate)) return false;      // drive-relative form
  if (/^[A-Za-z]:/.test(candidate) && !driveRoot) return false;   // drive path under a non-drive workspace
  if (candidate.indexOf(":") > 1) return false;                   // alternate data streams etc.
  for (const seg of candidate.split(/[\\/]/)) {                  // Windows strips trailing dots and spaces from names
    if (seg !== "." && seg !== ".." && /[. ]$/.test(seg)) return false;
  }
  const flavour = windows ? win32 : posix;
  const r = flavour.resolve(root);
  const rel = flavour.relative(r, flavour.resolve(r, candidate));
  if (rel === "") return true;
  if (flavour.isAbsolute(rel)) return false;                      // different drive or share
  return rel !== ".." && !rel.startsWith(".." + flavour.sep);
}

/**
 * The file a piece of evidence names. A reference may end in a line or a range of lines ("src/a.js:8", "src/a.js:8-10"),
 * as reviewers write them: that ending names no file, so it is taken off before the path is judged. Nothing else is
 * taken off, and the path that is left is judged in full by `isInsideBoundary`, colons included.
 */
export function evidenceFile(ref: string): string {
  // A drive letter with no separator after it ("C:8", "C:a.js:8") is drive-relative, and stays whole so that it is refused.
  if (typeof ref === "string" && /^[A-Za-z]:(?![\\/])/.test(ref)) return ref;
  return typeof ref === "string" ? ref.replace(/(?<=[^:\\/]):[1-9][0-9]{0,6}(?:-[1-9][0-9]{0,6})?$/, "") : ref;
}

/**
 * Every file a "file" piece of evidence names, or null when the reference cannot be read without guessing (Q7, as observed; Astra R1).
 *
 * A plain reference is one path, with a line ending or without ("src/a.js", "src/a.js:8-10"): it is returned as that one path, as always.
 * A compound reference names several paths with a comma and a space between them, or carries a remark after a colon and a space, or both
 * ("src/a.html, src/b.css: plain files, no server"). The remark names no file and is taken off at the first colon that a space follows.
 * What is left is split into its paths, and the caller judges EVERY one of them in full by `isInsideBoundary`: one path outside refuses the
 * reference.
 *
 * A compound reference is never judged as a whole. If any of its parts cannot be told to be one path, the reference is malformed and null is
 * returned, which the caller refuses: nothing before the remark; an empty part; a part with a space at either end or a comma inside it; a
 * part that is a single letter or begins with a drive letter and a colon with no separator after it ("C", "C:x": a drive, not a file).
 * Judging the whole string instead would let the parts hide each other: "src/a/b, x/../../y" resolves, as one path, to a place inside the
 * workspace, and its second part alone is outside.
 */
export function evidenceFiles(ref: string): string[] | null {
  if (typeof ref !== "string") return null;
  const colon = ref.search(/:\s/);
  const remark = colon >= 0;
  const named = remark ? ref.slice(0, colon) : ref;
  const parts = named.split(/,\s+/);
  if (!remark && parts.length === 1) return [evidenceFile(ref)];
  if (remark && ref.slice(colon + 1).trim() === "") return null;       // a colon and nothing said: not a remark
  for (const part of parts) {
    if (part === "" || part !== part.trim() || part.includes(",")) return null;
    if (/^[A-Za-z]$/.test(part) || /^[A-Za-z]:(?![\\/])/.test(part)) return null;
  }
  return parts.map(evidenceFile);
}

/**
 * Whether a change at `path` is one a plan allows: inside the workspace, and inside one of the plan's allowed paths. A
 * relative path is relative to the workspace root, never to an allowed sub-path. Logical, as `isInsideBoundary`.
 */
export function isWithinAllowed(workspaceRoot: string, allowedPaths: readonly string[], path: string): boolean {
  const root = workspaceRoot.replace(/[\\/]+$/, "");
  const absolute = /^([A-Za-z]:[\\/]|[\\/])/.test(path) ? path : `${root}/${path}`;
  return isInsideBoundary(workspaceRoot, path) && allowedPaths.some((allowed) => isInsideBoundary(`${root}/${allowed}`, absolute));
}

export class ProjectRegistry {
  #db: Db;
  #now: () => string;
  constructor(db: Db, now: () => string = () => new Date().toISOString()) { this.#db = db; this.#now = now; }

  registerProject(input: { id: string; name: string; workspaceRoot: string; config?: Partial<ProjectConfig> }): Project {
    if (typeof input.id !== "string" || !ID.test(input.id)) throw invalid("project id is malformed");
    if (typeof input.name !== "string" || input.name.trim() === "" || input.name.length > 200) throw invalid("project name is required");
    if (typeof input.workspaceRoot !== "string" || input.workspaceRoot.trim() === "" || input.workspaceRoot.includes("\0")) throw invalid("workspace root is required");
    const config = this.#mergeConfig(input.config ?? {});
    return withTransaction(this.#db, () => {
      if (this.getProject(input.id)) throw new NexusError("PROJECT_EXISTS", `project ${input.id} already exists`);
      const rows = allRows<{ id: string; workspace_root: string }>(this.#db, "SELECT id, workspace_root FROM projects");
      for (const o of rows) {
        if (isInsideBoundary(o.workspace_root, input.workspaceRoot) || isInsideBoundary(input.workspaceRoot, o.workspace_root)) {
          throw new NexusError("WORKSPACE_OVERLAP", `workspace overlaps project ${o.id}`);
        }
      }
      const createdAt = this.#now();
      this.#db.prepare("INSERT INTO projects(id,name,workspace_root,config_json,created_at) VALUES(?,?,?,?,?)")
        .run(input.id, input.name, input.workspaceRoot, JSON.stringify(config), createdAt);
      return { id: input.id, name: input.name, workspaceRoot: input.workspaceRoot, config, createdAt };
    });
  }

  #mergeConfig(partial: Partial<ProjectConfig>): ProjectConfig {
    const out: ProjectConfig = { ...DEFAULT_CONFIG };
    for (const [k, v] of Object.entries(partial)) {
      if (!Object.hasOwn(CONFIG_MIN, k)) throw invalid(`unknown config key ${k}`);
      if (typeof v !== "number" || !Number.isInteger(v) || v < CONFIG_MIN[k as keyof ProjectConfig]) throw invalid(`config ${k} is out of range`);
      out[k as keyof ProjectConfig] = v;
    }
    return out;
  }

  getProject(id: string): Project | null {
    const r = getRow<{ id: string; name: string; workspace_root: string; config_json: string; created_at: string }>(this.#db, "SELECT * FROM projects WHERE id=?", id);
    return r ? { id: r.id, name: r.name, workspaceRoot: r.workspace_root, config: JSON.parse(r.config_json) as ProjectConfig, createdAt: r.created_at } : null;
  }

  /** Changes the display name only. The id, workspace and history stay as they are. */
  renameProject(id: string, name: string): Project {
    this.requireProject(id);
    if (typeof name !== "string" || name.trim() === "" || name.length > 200) throw invalid("project name is required and at most 200 characters");
    this.#db.prepare("UPDATE projects SET name=? WHERE id=?").run(name.trim(), id);
    return this.requireProject(id);
  }

  /** Points a project at another workspace. The caller decides whether work already planned allows it. */
  setWorkspaceRoot(id: string, workspaceRoot: string): Project {
    this.requireProject(id);
    if (typeof workspaceRoot !== "string" || workspaceRoot.trim() === "" || workspaceRoot.includes("\0")) throw invalid("workspace root is required");
    return withTransaction(this.#db, () => {
      for (const o of allRows<{ id: string; workspace_root: string }>(this.#db, "SELECT id, workspace_root FROM projects WHERE id<>?", id)) {
        if (isInsideBoundary(o.workspace_root, workspaceRoot) || isInsideBoundary(workspaceRoot, o.workspace_root)) {
          throw new NexusError("WORKSPACE_OVERLAP", `workspace overlaps project ${o.id}`);
        }
      }
      this.#db.prepare("UPDATE projects SET workspace_root=? WHERE id=?").run(workspaceRoot, id);
      return this.requireProject(id);
    });
  }

  /** Read-only: every registered project in registration order. */
  listProjects(): Project[] {
    return allRows<{ id: string }>(this.#db, "SELECT id FROM projects ORDER BY created_at, rowid").map((r) => this.requireProject(r.id));
  }

  requireProject(id: string): Project {
    const p = this.getProject(id);
    if (!p) throw new NexusError("PROJECT_NOT_FOUND", `project ${id} not found`);
    return p;
  }

  freezeRequirements(projectId: string, requirements: Requirement[]): Snapshot {
    this.requireProject(projectId);
    if (!Array.isArray(requirements) || requirements.length === 0) throw invalid("at least one requirement is required");
    const seen = new Set<string>();
    const clean = requirements.map((r) => {
      if (!r || typeof r.id !== "string" || !ID.test(r.id)) throw invalid("requirement id is malformed");
      if (typeof r.text !== "string" || r.text.trim() === "" || r.text.length > 2000) throw invalid(`requirement ${r.id} needs text`);
      if (seen.has(r.id)) throw invalid(`duplicate requirement id ${r.id}`);
      seen.add(r.id);
      return { id: r.id, text: r.text };
    });
    return withTransaction(this.#db, () => {
      const last = getRow<{ v: number | null }>(this.#db, "SELECT max(version) v FROM requirement_snapshots WHERE project_id=?", projectId);
      const version = (last?.v ?? 0) + 1;
      const id = `${projectId}:S${version}`;
      const digest = digestOf({ projectId, version, requirements: clean });
      const frozenAt = this.#now();
      this.#db.prepare("INSERT INTO requirement_snapshots(id,project_id,version,digest,requirements_json,frozen_at) VALUES(?,?,?,?,?,?)")
        .run(id, projectId, version, digest, JSON.stringify(clean), frozenAt);
      return this.getSnapshot(projectId, id)!;
    });
  }

  getSnapshot(projectId: string, snapshotId: string): Snapshot | null {
    const r = getRow<SnapshotRow>(this.#db, "SELECT * FROM requirement_snapshots WHERE project_id=? AND id=?", projectId, snapshotId);
    return r ? toSnapshot(r) : null;
  }

  latestSnapshot(projectId: string): Snapshot | null {
    const r = getRow<SnapshotRow>(this.#db, "SELECT * FROM requirement_snapshots WHERE project_id=? ORDER BY version DESC LIMIT 1", projectId);
    return r ? toSnapshot(r) : null;
  }

  /** What the project itself requires: every snapshot carries it beside an assignment's own. */
  projectRequirements(projectId: string): Requirement[] {
    return (this.latestSnapshot(projectId)?.requirements ?? []).filter((r) => !isAssignmentRequirement(r));
  }

  /** The newest snapshot of the project's requirements alone, or null. */
  projectSnapshot(projectId: string): Snapshot | null {
    return allRows<SnapshotRow>(this.#db, "SELECT * FROM requirement_snapshots WHERE project_id=? ORDER BY version DESC", projectId)
      .map(toSnapshot).find((s) => !s.requirements.some(isAssignmentRequirement)) ?? null;
  }

  isInsideWorkspace(projectId: string, path: string): boolean {
    return isInsideBoundary(this.requireProject(projectId).workspaceRoot, path);
  }
}

interface SnapshotRow { id: string; project_id: string; version: number; digest: string; requirements_json: string; frozen_at: string }
function toSnapshot(r: SnapshotRow): Snapshot {
  return { id: r.id, projectId: r.project_id, version: r.version, digest: r.digest, requirements: JSON.parse(r.requirements_json) as Requirement[], frozenAt: r.frozen_at };
}
