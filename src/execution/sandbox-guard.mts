// Loaded INSIDE an agent's process, before anything else runs there (see sandbox.ts). It is never imported by NEXUS.
//
// Node's permission model alone is not enough on 24.12: V8 flags, the heap-limit snapshot and trace events write files
// without asking, and process._debugProcess opens a debugger in ANOTHER process (NEXUS itself) that can then be driven
// over loopback. These functions are removed here. This is hardening inside the same JavaScript realm, not an
// operating-system boundary, and it does not restrict the network.
//
// The four imports below exist only to take functions away. test/boundaries.test.ts allows them in this file alone.
import moduleApi from "node:module";
import os from "node:os";
import traceEvents from "node:trace_events";
import v8 from "node:v8";

const refuse = (name: string) => (): never => {
  throw Object.assign(new Error(`${name} is not available to agent processes`), { code: "ERR_ACCESS_DENIED" });
};
const replace = (object: object, key: string, value: unknown): void => {
  Object.defineProperty(object, key, { value, writable: false, configurable: false, enumerable: true });
};

for (const key of ["kill", "_kill", "_debugProcess", "_debugEnd", "_linkedBinding", "execve"]) replace(process, key, refuse(`process.${key}`));
replace(process, "report", Object.freeze({ writeReport: refuse("process.report"), getReport: refuse("process.report") }));
replace(v8, "setFlagsFromString", refuse("v8.setFlagsFromString"));
replace(v8, "setHeapSnapshotNearHeapLimit", refuse("v8.setHeapSnapshotNearHeapLimit"));
replace(traceEvents, "createTracing", refuse("trace_events.createTracing"));
replace(os, "setPriority", refuse("os.setPriority"));
// Make named imports of these modules see the replacements too.
moduleApi.syncBuiltinESMExports();
