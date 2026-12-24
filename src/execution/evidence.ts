/**
 * Evidence files under root/evidence/<projectId>/<runId>/ and their index. Only the host writes them: no agent process
 * has access to the folder. Each item carries the sha256 it had when it was recorded, checked again on every read.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { NexusError } from "../errors.ts";
import { newId, type Ledger } from "./ledger.ts";
import { isWithin, resolveInside, safeId } from "./paths.ts";
import type { EvidenceItem, EvidenceKind } from "./types.ts";

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

export class EvidenceStore {
  #root: string;
  #ledger: Ledger;

  constructor(root: string, ledger: Ledger) { this.#root = root; this.#ledger = ledger; }

  folder(projectId: string, runId: string): string {
    return join(this.#root, "evidence", safeId(projectId, "project id"), safeId(runId, "run id"));
  }

  #add(projectId: string, runId: string, item: EvidenceItem): EvidenceItem {
    this.#ledger.addEvidence({ ...item, projectId, runId });
    return item;
  }

  save(projectId: string, runId: string, kind: EvidenceKind, label: string, text: string): EvidenceItem {
    const id = newId("EVD");
    const folder = this.folder(projectId, runId);
    const data = Buffer.from(text, "utf8");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.txt`), data, { flag: "wx" });
    return this.#add(projectId, runId, {
      id, kind, label: label.slice(0, 200), file: `evidence/${projectId}/${runId}/${id}.txt`,
      sha256: sha256(data), bytes: data.length, createdAt: this.#ledger.time(),
    });
  }

  /** The content of `file` (relative to the root) if it is an ordinary file inside `folder`. */
  #load(folder: string, file: string): Buffer {
    const path = join(this.#root, file);
    if (!isWithin(folder, path)) throw new NexusError("PATH_REFUSED", "the evidence file is not in this project's evidence folder");
    const checked = resolveInside(this.#root, relative(this.#root, path));
    try { return readFileSync(checked); }
    catch { throw new NexusError("PATH_REFUSED", "the evidence file cannot be read"); }
  }

  /** Indexes a file someone else (the browser) wrote into this run's folder. Its hash and size are taken from the file. */
  adopt(projectId: string, runId: string, item: EvidenceItem): EvidenceItem {
    const data = this.#load(this.folder(projectId, runId), item.file);
    return this.#add(projectId, runId, {
      id: newId("EVD"), kind: item.kind, label: String(item.label).slice(0, 200), file: item.file.replaceAll("\\", "/"),
      sha256: sha256(data), bytes: data.length, createdAt: item.createdAt,
    });
  }

  list(projectId: string, runId?: string): EvidenceItem[] {
    return this.#ledger.evidence(projectId, runId).map(({ projectId: _project, runId: _run, ...item }) => item);
  }

  read(projectId: string, id: string): { item: EvidenceItem; data: Buffer } {
    const found = this.#ledger.evidenceById(projectId, id);
    if (!found) throw new NexusError("PERMISSION_DENIED", `project ${projectId} has no evidence ${id}`);
    const { projectId: _project, runId: _run, ...item } = found;
    const data = this.#load(join(this.#root, "evidence", safeId(projectId, "project id")), item.file);
    if (sha256(data) !== item.sha256) throw new NexusError("PATH_REFUSED", "the evidence file has been altered since it was recorded");
    return { item, data };
  }
}
