// Not a test: a deterministic stand-in for an isolation backend. It enforces exactly what it is told to claim and runs a
// fixed little program in place of the workload, so tests of selection and bookkeeping need no operating-system feature.
import type { Confined, IsolationBackend, Measured, Workload } from "../../src/isolation/backend.ts";
import type { BackendId, BackendReport, BackendState, Enforces } from "../../src/isolation/types.ts";

export const ALL_OS: Enforces = {
  filesystem: "os", writes: "os", privileges: "os", network: "os", memory: "os", cpu: "os", processes: "os",
  duration: "os", output: "os", disk: "os", cleanup: "os",
};

export interface FakeBackend extends IsolationBackend {
  workloads: Workload[];
  released: string[][];
  prepared: number;
}

export function fakeBackend(options: { id?: BackendId; state?: BackendState; enforces?: Partial<Enforces>; measured?: Measured; script?: string } = {}): FakeBackend {
  const report: BackendReport = {
    id: options.id ?? "container", name: `fake ${options.id ?? "container"}`, state: options.state ?? "ready", detail: "a test double",
    enforces: { ...ALL_OS, ...options.enforces }, verified: false,
  };
  const fake: FakeBackend = {
    id: report.id,
    workloads: [], released: [], prepared: 0,
    report: () => report,
    prepare: async () => { fake.prepared++; },
    confine(workload): Confined {
      fake.workloads.push(workload);
      return {
        spec: {
          executable: process.execPath, args: ["-e", options.script ?? "console.log('stand-in')"], cwd: workload.cwd, env: workload.env,
          owner: workload.owner, kind: workload.kind, timeoutMs: workload.timeoutMs, signal: workload.signal,
        },
        measure: () => options.measured ?? {},
      };
    },
    release: async (folders) => { fake.released.push(folders); },
  };
  return fake;
}
