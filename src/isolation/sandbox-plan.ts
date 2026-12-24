/**
 * The sandbox identity model (NEXUS-07). Every program gets an AppContainer identity of its own, used once, with no
 * capability, and access to what one run may have and nothing else: an implementer its project's workspace and its run's
 * temporary folder, a reviewer its snapshot (read only) and its temporary folder, and both a folder holding the guards
 * NEXUS loads into them. The list is derived from how the execution layer lays a run out; anything else is refused, above
 * all NEXUS's own records, evidence, git data and credential store, and other runs' folders.
 */
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { NexusError } from "../errors.ts";
import { isWithin, samePath } from "../execution/paths.ts";
import type { Role } from "../execution/types.ts";
import type { Workload } from "./backend.ts";

export interface Grant { path: string; access: "read" | "write" }

/** Declared, and checked on every program before it runs: an AppContainer with no capability has no network. */
export const SANDBOX_CAPABILITIES: readonly string[] = Object.freeze([]);
/** `NEXUS.<installation>.<implementer|reviewer>.<random>`: within the 64 characters Windows allows. */
export const SANDBOX_NAME = /^NEXUS\.[0-9a-f]{8}\.[iv]\.[0-9a-f]{24}$/;

/**
 * A name as Windows lists it, in NEXUS's own spelling; null when it is not of NEXUS's form. Windows takes every spelling
 * of a name for one identity and lists it in lower case (seen on a real host): what is read back is never compared as is.
 */
export function ownName(listed: string): string | null {
  const name = listed.toLowerCase().replace(/^nexus\./, "NEXUS.");
  return SANDBOX_NAME.test(name) ? name : null;
}

export interface SandboxPlan {
  name: string;
  grants: Grant[];
  capabilities: readonly string[];
  /** The run's own temporary folder, and the folder NEXUS puts its guards in for this run. */
  home: string;
  runtime: string;
}

const refuse = (why: string): never => { throw new NexusError("ISOLATION_UNAVAILABLE", `no sandbox is made: ${why}`); };

export function sandboxName(installation: string, role: Role): string {
  const kind = role === "implementer" ? "i" : role === "reviewer" ? "v" : refuse(`the ${role} runs no programs`);
  const name = `NEXUS.${installation}.${kind}.${randomBytes(12).toString("hex")}`;
  return SANDBOX_NAME.test(name) ? name : refuse("the installation's identifier is not eight hexadecimal digits");
}

export function planSandbox(workload: Pick<Workload, "owner" | "cwd" | "folders" | "reportPath">, name: string): SandboxPlan {
  const { owner, cwd, folders, reportPath } = workload;
  const control = dirname(reportPath);
  const runDir = dirname(control);
  const runs = dirname(runDir);
  if (basename(control) !== "control" || basename(runs) !== "runs" || basename(runDir) !== owner.runId) refuse("the program's folders are not laid out as a run of NEXUS");
  const root = dirname(runs);
  const home = join(runDir, "home");
  const runtime = join(runDir, "runtime");

  if (owner.role === "implementer") {
    if (!isWithin(join(root, "workspaces"), cwd)) refuse(`an implementer works in a workspace, not in ${cwd}`);
  } else if (owner.role === "reviewer") {
    if (!samePath(cwd, join(runDir, "snapshot"))) refuse(`a reviewer works in its own snapshot, not in ${cwd}`);
  } else refuse(`the ${owner.role} runs no programs`);

  for (const path of [...folders.read, ...folders.write]) {
    if (!samePath(path, cwd) && !samePath(path, home)) refuse(`this run may not be given ${path}`);
  }
  const writes = (path: string): boolean => folders.write.some((w) => samePath(w, path));
  if (!writes(cwd) && !folders.read.some((r) => samePath(r, cwd))) refuse("the program could not read the folder it starts in");
  if (owner.role === "reviewer" && writes(cwd)) refuse("a reviewer's snapshot is never writable");

  return {
    name, capabilities: SANDBOX_CAPABILITIES, home, runtime,
    grants: [{ path: cwd, access: writes(cwd) ? "write" : "read" }, { path: home, access: "write" }, { path: runtime, access: "read" }],
  };
}

/** Whether one of two programs may write something the other can touch. */
export function conflicting(a: Grant[], b: Grant[]): boolean {
  const overlap = (x: string, y: string): boolean => samePath(x, y) || isWithin(x, y) || isWithin(y, x);
  return a.some((x) => b.some((y) => (x.access === "write" || y.access === "write") && overlap(x.path, y.path)));
}
