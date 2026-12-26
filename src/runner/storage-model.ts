// What project storage reports (runner/storage.ts). Types only, so that the page can name them too.

export interface Size { bytes: number | null; basis: "measured" | "estimate" | "unavailable"; note?: string }

export interface Delivered {
  state: "publishing" | "complete" | "failed";
  folder: string;
  assignmentId: string;
  candidateId: string;
  /** What NEXUS wrote there, or was writing when it was cut off, by content: only these may it replace or take away later. */
  files: Record<string, string[]>;
  /** Files in the folder that are not part of the verified candidate. */
  extras: string[];
  /** What the folder does not hold, or still refers to, that whoever uses it should know. */
  notes?: string[];
  at: string;
  problem?: string;
}

export interface StorageReport {
  folder: string;
  freeBytes: number | null;
  total: Size;
  completed: Size;
  temporary: Size;
  runFolders: Size;
  history: Size;
  reclaimable: Size;
  providers: Array<{ provider: string } & Size>;
}

export interface PurgeItem { path: string; bytes: number }
export interface Purged {
  removed: PurgeItem[];
  /** What is still there, with why. */
  kept: Array<PurgeItem & { why: string }>;
  /** The bytes that are gone, measured after. */
  reclaimed: number;
}

/** What the project's storage section shows. */
export interface ProjectStorage {
  storage: StorageReport | null;
  delivered: Delivered | null;
  /** The last accepted assignment: what a delivery folder can be built from. */
  accepted: string | null;
  purge: { files: PurgeItem[]; keeps: string[] } | null;
  projects: Array<{ projectId: string; name: string; total: Size }>;
  allProjects?: Size;
}
