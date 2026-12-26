/**
 * Which folders in a selected project are NEXUS's. A name proves nothing: a folder is NEXUS's only where NEXUS made it, recorded that it
 * did (the ledger, by the project folder's path), and the token it wrote into it is still there. Everything else is the owner's, is part of
 * the work, and is never written to or deleted from.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NexusError } from "../errors.ts";
import type { Ledger } from "./ledger.ts";
import { lookAtFolder } from "./selected.ts";

export const MARKER_FILE = ".nexus-owned";
/** Tried in this order: the first that nothing stands at is made. */
const STORAGE_NAMES = [".nexus", ".nexus-work", ".nexus-work-2", ".nexus-work-3"];
export type OwnedKind = "storage" | "delivery";

const there = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const code = (e: unknown): string => (e as NodeJS.ErrnoException).code ?? "error";
const unavailable = (why: string): NexusError => new NexusError("STORAGE_UNAVAILABLE", `${why} Nothing was written anywhere else.`);

function holds(path: string, token: string): boolean {
  try { return there(path)?.isDirectory() === true && readFileSync(join(path, MARKER_FILE), "utf8") === `${token}\n`; }
  catch { return false; }
}

/** The name of NEXUS's own folder of this kind in `root`, verified now. Null where there is none. */
export function ownedName(ledger: Ledger, root: string, kind: OwnedKind): string | null {
  const record = ledger.ownedFolder(root, kind);
  return record !== null && holds(join(root, record.name), record.token) ? record.name : null;
}

/** Makes `name` in `root`, which nothing stands at, and records it as NEXUS's. Recorded first: cut off here, it is at worst not owned. */
function make(ledger: Ledger, root: string, kind: OwnedKind, name: string): boolean {
  const token = randomBytes(16).toString("hex");
  const path = join(root, name);
  ledger.setOwnedFolder(root, kind, name, token);
  try { mkdirSync(path); } catch (e) { if (code(e) === "EEXIST") return false; throw unavailable(`${path} could not be made (${code(e)}).`); }
  try {
    writeFileSync(join(path, MARKER_FILE), `${token}\n`, { flag: "wx" });
    // The storage folder keeps version control from offering any of it. The delivery folder is excluded in the repository instead.
    if (kind === "storage") writeFileSync(join(path, ".gitignore"), "*\n", { flag: "wx" });
  } catch (e) { throw unavailable(`${path} cannot be written (${code(e)}).`); }
  return true;
}

/** The project's storage folder, ready. The project folder itself must be there: it is never made again in its place. */
export function claimStorage(ledger: Ledger, root: string): string {
  const look = lookAtFolder(root);
  if (!look.ok) throw unavailable(look.message);
  const kept = ownedName(ledger, root, "storage");
  if (kept !== null) return join(root, kept);
  for (const name of STORAGE_NAMES) if (!there(join(root, name)) && make(ledger, root, "storage", name)) return join(root, name);
  throw unavailable(`${root} already holds ${STORAGE_NAMES.join(", ")}, none of them made by NEXUS. Rename or move one of them, so that NEXUS can make its own.`);
}

/** Whether a delivery folder of this name may be written: nothing is there, or what is there is NEXUS's. */
export const deliveryFree = (ledger: Ledger, root: string, name: string): boolean =>
  !there(join(root, name)) || ownedName(ledger, root, "delivery") === name;

export function claimDelivery(ledger: Ledger, root: string, name: string): void {
  if (ownedName(ledger, root, "delivery") === name) return;
  if (there(join(root, name)) || !make(ledger, root, "delivery", name)) {
    throw new NexusError("DELIVERY_CONFLICT", `${join(root, name)} is already there and NEXUS did not make it. Move it away and build the folder again.`);
  }
}
