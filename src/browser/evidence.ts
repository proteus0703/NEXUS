/** Writes browser evidence into the run's evidence directory, with its hash. */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { EvidenceItem, EvidenceKind } from "../execution/types.ts";
import type { Places } from "./profile.ts";

export function writeEvidence(places: Pick<Places, "root" | "evidence">, kind: EvidenceKind, label: string, content: Buffer, extension: "png" | "json"): EvidenceItem {
  const id = `EV-${randomBytes(6).toString("hex")}`;
  // The label is free text from an agent; only this reduced form of it reaches the file system.
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || kind;
  const path = join(places.evidence, `${slug}-${id.toLowerCase()}.${extension}`);
  mkdirSync(places.evidence, { recursive: true });
  writeFileSync(path, content, { flag: "wx" });
  return {
    id, kind, label, file: relative(places.root, path).replaceAll("\\", "/"),
    sha256: createHash("sha256").update(content).digest("hex"), bytes: content.length, createdAt: new Date().toISOString(),
  };
}
