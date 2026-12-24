/**
 * The model of NEXUS-05 as a backend: a Node process under the permission model with NEXUS's two preloads. Everything it
 * enforces, it enforces inside the program's own process or from NEXUS; Windows enforces none of it, and the program has
 * whatever rights NEXUS has. A workload with the gateway grant is started with the two pipes gateway.ts speaks over.
 */
import { sandboxArgs } from "../execution/sandbox.ts";
import type { Confined, IsolationBackend, Workload } from "./backend.ts";
import type { BackendReport } from "./types.ts";

export function nodeSpec(workload: Workload): Confined["spec"] {
  return {
    executable: process.execPath, args: [...sandboxArgs(workload.folders, workload.network), ...workload.args], cwd: workload.cwd, env: workload.env,
    owner: workload.owner, kind: workload.kind, timeoutMs: workload.timeoutMs, signal: workload.signal,
    ...(workload.network.gateway ? { pipes: true } : {}),
  };
}

export function nodePermissionBackend(): IsolationBackend {
  const available = process.allowedNodeEnvironmentFlags.has("--permission");
  const report: BackendReport = {
    id: "node-permission", name: "Node permission model",
    state: available ? "ready" : "unavailable",
    detail: available
      ? "Node's permission model and NEXUS's guards inside the program. No operating-system boundary: the program runs with NEXUS's own rights."
      : "This version of Node has no permission model.",
    enforces: {
      filesystem: "application", writes: "application", privileges: "none", network: "application", memory: "none", cpu: "none",
      processes: "application", duration: "application", output: "application", disk: "application", cleanup: "application",
    },
    verified: available,
  };
  return {
    id: "node-permission",
    report: () => report,
    prepare: async () => undefined,
    confine: (workload) => ({ spec: nodeSpec(workload), measure: () => ({}) }),
  };
}
