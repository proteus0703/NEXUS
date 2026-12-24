/**
 * What is started inside a sandbox: the Node program of the permission-model backend, run by NEXUS's own copy of Node,
 * with NEXUS's preloads copied into the run's own folder (the sandbox is given nothing of NEXUS's source), under the
 * job's limits and a restricted token.
 * No folder is labelled low: an AppContainer is let in by its access entry, and a label would let in every other
 * low-integrity program as well.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ProcessSpec } from "../execution/process.ts";
import type { Workload } from "./backend.ts";
import { BACKSTOP_MS, type JobSettings } from "./jobhost.ts";
import { nodeSpec } from "./node-backend.ts";
import { planSandbox, type SandboxPlan } from "./sandbox-plan.ts";

const GUARDS = ["sandbox-guard.mts", "network-guard.mts", "gateway-client.mts"].map((name) => ({ name, path: fileURLToPath(new URL(`../execution/${name}`, import.meta.url)) }));
const ENVIRONMENT = "sandbox-env.mjs";

/** A sandbox's plan with the program that runs in it. */
export interface ProgramPlan extends SandboxPlan { node: string }

/**
 * NEXUS's own copy of Node, for sandboxes to run; the path of its program. Node as installed may grant application
 * packages nothing, and NEXUS changes no access list outside its own folders: each sandbox is given read and run on the
 * copy instead. The copy is named by its content, and made again if it no longer is what it was copied from.
 */
export function copyOfNode(dir: string, program: string = process.execPath): string {
  const content = readFileSync(program);
  const folder = join(dir, `node-${createHash("sha256").update(content).digest("hex").slice(0, 16)}`);
  const copy = join(folder, "node.exe");
  const same = (): boolean => {
    try { return readFileSync(copy).equals(content); } catch { return false; }
  };
  if (same()) return copy;
  mkdirSync(folder, { recursive: true });
  const made = `${copy}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(made, content, { flag: "wx" });
    renameSync(made, copy);
  } catch (e) {
    if (!same()) throw e; // unless another NEXUS put it there just now
  } finally { rmSync(made, { force: true }); }
  return copy;
}

export function planProgram(workload: Pick<Workload, "owner" | "cwd" | "folders" | "reportPath">, name: string, node: string): ProgramPlan {
  const plan = planSandbox(workload, name);
  return { ...plan, node, grants: [...plan.grants, { path: dirname(node), access: "read" }] };
}

/** Writes only what differs: another program of the same run may be reading it. */
export function place(path: string, content: string): void {
  try { if (readFileSync(path, "utf8") === content) return; } catch { /* not there yet */ }
  writeFileSync(path, content);
}

/** Puts into the run's runtime folder what the program loads before anything of its own. */
export function prepareRuntime(plan: SandboxPlan): void {
  mkdirSync(plan.runtime, { recursive: true });
  for (const guard of GUARDS) place(join(plan.runtime, guard.name), readFileSync(guard.path, "utf8"));
  // Windows points these into the sandbox's profile folder, which NEXUS closes: back into the run's temporary folder.
  place(join(plan.runtime, ENVIRONMENT), `for (const name of ["TEMP", "TMP", "LOCALAPPDATA"]) process.env[name] = ${JSON.stringify(plan.home)};\n`);
}

export function sandboxedSpec(workload: Workload, plan: ProgramPlan): ProcessSpec {
  const spec = nodeSpec({ ...workload, folders: { read: [...workload.folders.read, plan.runtime], write: workload.folders.write } });
  let args = spec.args;
  for (const guard of GUARDS) {
    const copy = join(plan.runtime, guard.name);
    const url = pathToFileURL(guard.path).href;
    args = args.map((arg) => arg === `--allow-fs-read=${guard.path}` ? `--allow-fs-read=${copy}`
      : arg === url || arg.startsWith(`${url}?`) ? pathToFileURL(copy).href + arg.slice(url.length) : arg);
  }
  // Module paths are taken as written: resolving them would look at folders above the grants.
  return { ...spec, executable: plan.node, args: ["--preserve-symlinks", "--preserve-symlinks-main", "--import", pathToFileURL(join(plan.runtime, ENVIRONMENT)).href, ...args] };
}

export function sandboxJob(workload: Workload): JobSettings {
  return {
    memoryMb: workload.limits.memoryMb, cpuPercent: workload.limits.cpuPercent, processes: workload.limits.processes,
    durationMs: workload.timeoutMs + BACKSTOP_MS, token: "restricted-low", writable: [], reportPath: workload.reportPath,
    passPipes: workload.network.gateway === true,
    ...(workload.disk ? { disk: workload.disk } : {}),
  };
}
