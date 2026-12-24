/** Backends that are designed and not built. They are listed so that nothing suggests they protect anything. */
import { NexusError } from "../errors.ts";
import type { IsolationBackend } from "./backend.ts";
import type { BackendId, BackendReport } from "./types.ts";

const DESIGNED: ReadonlyArray<{ id: BackendId; name: string; detail: string }> = [
  { id: "wsl2-distro", name: "Dedicated WSL2 distribution", detail: "Not built. It needs a new distribution made for NEXUS, which the owner has to approve; existing distributions are not touched. A distribution alone is not a security boundary." },
  { id: "virtual-machine", name: "Disposable virtual machine", detail: "Not built. It needs a virtual machine to be installed or a Windows feature enabled, which needs the owner's approval." },
];

export function plannedBackends(): IsolationBackend[] {
  return DESIGNED.map(({ id, name, detail }) => {
    const report: BackendReport = {
      id, name, state: "designed", detail, verified: false,
      enforces: {
        filesystem: "none", writes: "none", privileges: "none", network: "none", memory: "none", cpu: "none",
        processes: "none", duration: "none", output: "none", disk: "none", cleanup: "none",
      },
    };
    return { id, report: () => report, prepare: async () => undefined, confine: () => { throw new NexusError("ISOLATION_UNAVAILABLE", detail); } };
  });
}
