// Not a test: a SYNTHETIC sandbox host. It creates no profile and changes no access list. It keeps a model of who would be
// granted what, answers the readiness probe from that model, and runs every other program as it is, unconfined. Nothing
// it shows is evidence of what Windows enforces; it exercises NEXUS's own lifecycle, grants and refusals.
// As Windows does (seen on a real host, NEXUS-08), it takes an identity's name in any spelling and lists it in lower case.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isWithin, samePath } from "../../src/execution/paths.ts";
import type { ProcessSpec } from "../../src/execution/process.ts";
import type { JobSettings } from "../../src/isolation/jobhost.ts";
import type { AccessEntry, SandboxHost } from "../../src/isolation/sandbox-host.ts";
import type { Grant } from "../../src/isolation/sandbox-plan.ts";

export interface SyntheticHost extends SandboxHost {
  /** What was asked of it, in order: "launch <name>", "remove <name>". */
  operations: string[];
  /** The job settings of each program launched. */
  jobs: JobSettings[];
  /** The identities it holds registered, with what each was granted. */
  profiles: Map<string, Grant[]>;
  /** The paths each removal was asked to take the identity's access from. */
  removedFrom: Map<string, string[]>;
  /** Probe attempts it lets through although a sandbox must refuse them (or the other way round). */
  faults: Set<string>;
  /** How many of the next removals fail. */
  failRemovals: number;
  /** Access entries a path carries besides those of its grants. */
  entries: Map<string, AccessEntry[]>;
}

export const syntheticSid = (name: string): string => `S-1-15-2-${createHash("sha256").update(name).digest().readUInt32BE(0)}`;

interface Attempt { id: string; kind: "read" | "write" | "connect" | "write-profile"; path?: string }

export function syntheticHost(): SyntheticHost {
  const covers = (grants: Grant[], path: string, write: boolean): boolean =>
    grants.some((g) => (!write || g.access === "write") && (samePath(g.path, path) || isWithin(g.path, path)));
  const host: SyntheticHost = {
    simulated: true,
    operations: [], jobs: [], profiles: new Map(), removedFrom: new Map(), faults: new Set(), failRemovals: 0, entries: new Map(),
    prepare: async () => null,
    launch(plan, inner: ProcessSpec, job) {
      host.operations.push(`launch ${plan.name}`);
      host.jobs.push(job);
      host.profiles.set(plan.name, plan.grants);
      writeFileSync(job.reportPath, JSON.stringify({
        pid: null, state: "exited", integrity: "low", endedBy: null, error: null, peakMemoryBytes: 1048576, cpuMs: 1, totalProcesses: 1, hits: [],
        checked: ["in-job", "limits", "integrity", "administrators", "privileges", "appcontainer", "identity", "no-capabilities"], appContainer: syntheticSid(plan.name),
      }));
      // A sandbox in which the program cannot use the pipes it was given.
      if (host.faults.has("a server inside it is served through NEXUS") && inner.args.some((a) => a.endsWith("serve-trial.cjs"))) return { ...inner, pipes: false };
      if (!inner.args.some((a) => a.endsWith("sandbox-probe.cjs"))) return inner;
      const attempts = JSON.parse(Buffer.from(inner.args.at(-1)!, "base64url").toString("utf8")) as Attempt[];
      const outcomes = Object.fromEntries(attempts.map((a) => {
        const allowed = a.kind === "read" || a.kind === "write" ? covers(plan.grants, a.path!, a.kind === "write") : false;
        return [a.id, allowed !== host.faults.has(a.id) ? "allowed" : "denied"];
      }));
      return { ...inner, args: ["-e", `console.log(${JSON.stringify(`RESULT ${JSON.stringify(outcomes)}`)})`] };
    },
    async remove(name, grants) {
      host.removedFrom.set(name, grants.map((g) => g.path));
      if (host.failRemovals > 0) { host.failRemovals--; throw new Error("the synthetic host was told to fail this removal"); }
      host.operations.push(`remove ${name}`);
      for (const known of [...host.profiles.keys()]) {
        if (known.toLowerCase() !== name.toLowerCase()) continue;
        // A removal that says it is done and leaves the identity registered, with nothing granted any more.
        if (host.faults.has("a removal leaves the identity registered")) host.profiles.set(known, []);
        else host.profiles.delete(known);
      }
    },
    registered: async (prefix) => [...host.profiles.keys()].map((name) => name.toLowerCase()).filter((name) => name.startsWith(prefix.toLowerCase())),
    async access(path) {
      const granted = [...host.profiles].flatMap(([name, grants]) => grants.filter((g) => samePath(g.path, path))
        .map((g) => ({ sid: syntheticSid(name), allow: true, read: true, write: g.access === "write", execute: true, inheritOnly: false })));
      return [...(host.entries.get(path) ?? []), ...granted];
    },
    sidOf: async (name) => syntheticSid(name),
  };
  return host;
}
