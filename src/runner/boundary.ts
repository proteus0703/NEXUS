/**
 * What a provider's program is run inside, beyond its own permission flags (NEXUS-08).
 *
 * Its environment is made from nothing: the profile folders redirected into its run's folder, the tool server, its token
 * and, when it has one, its connection's settings folder. Nothing of NEXUS's environment is passed on.
 *
 * Where Windows offers it, the program is started inside a Job Object with a restricted token at low integrity and with
 * NO writable folder. That stops writes, administrator rights and privileges, caps memory, processor and processes, and
 * ends the whole tree. It does NOT stop the program reading files or reaching the network: for that there is only Node's
 * permission model, which a vendor's native program would not have. The AppContainer backend cannot hold this program:
 * it gives no network at all, so the program could reach neither NEXUS's tool server nor a vendor.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NexusError } from "../errors.ts";
import { baseEnv, ProcessSupervisor, type ProcessSpec } from "../execution/process.ts";
import { BACKSTOP_MS, HELPER_DIR, buildJobhost, jobSpec, readJobReport, type Caps, type JobSettings } from "../isolation/jobhost.ts";
import { windowsJobBackend } from "../isolation/windows-job.ts";

/** Everything a provider program is told. There is no way to add to it from a connection, a setting or a caller. */
export function providerEnvironment(home: string, given: { toolUrl: string; toolToken: string; configFolder?: string }): Record<string, string> {
  return {
    ...baseEnv(home), NEXUS_TOOL_URL: given.toolUrl, NEXUS_TOOL_TOKEN: given.toolToken,
    ...(given.configFolder === undefined ? {} : { NEXUS_PROVIDER_CONFIG: given.configFolder }),
  };
}

export interface AppliedBoundary {
  /** What the operating system held. "none": only Node's permission model, inside the program. */
  os: "windows-job" | "none";
  detail: string;
  /** What the job helper read back from the program and its job before the program ran. */
  checked?: string[];
}
export interface Bounded {
  spec: ProcessSpec;
  /** What was held, once the program has ended. */
  applied(): AppliedBoundary;
  /** Once it has ended, and before `applied`: why the program was never started; null when it was, or may have been. */
  notStarted?(): string | null;
}
export interface ProviderBoundary { confine(inner: ProcessSpec): Promise<Bounded> }

export interface BoundaryOptions {
  limits: Caps;
  /** A folder of NEXUS's own for the helper's reports. The program cannot write it. */
  reportDir: string;
  /** Refuses to run at all where the operating system cannot hold the program. For anything that is not the stand-in. */
  required?: boolean;
  dir?: string;
  compiler?: string;
}

/** The Windows access token the program runs under: restricted, at low integrity. */
const LOW: JobSettings["token"] = "restricted-low";

export function providerBoundary(o: BoundaryOptions): ProviderBoundary {
  const dir = o.dir ?? HELPER_DIR;
  const without = (inner: ProcessSpec, why: string): Bounded => {
    if (o.required) throw new NexusError("ISOLATION_UNAVAILABLE", `the provider program is not started without an operating-system boundary: ${why}`);
    return { spec: inner, applied: () => ({ os: "none", detail: `Node's permission model only. ${why}`.slice(0, 500) }) };
  };
  return {
    async confine(inner) {
      const backend = windowsJobBackend({ dir, compiler: o.compiler });
      await backend.prepare();
      const report = backend.report();
      if (report.state !== "ready") return without(inner, "The job backend is not ready on this computer.");
      const built = await buildJobhost(new ProcessSupervisor(), { dir, compiler: o.compiler });
      if (!built.ok) return without(inner, "The job helper could not be made.");
      mkdirSync(o.reportDir, { recursive: true });
      const reportPath = join(o.reportDir, `${inner.owner.runId}.json`);
      rmSync(reportPath, { force: true });
      const spec = jobSpec(built.exe, inner, {
        ...o.limits, durationMs: inner.timeoutMs === null ? null : inner.timeoutMs + BACKSTOP_MS,
        token: LOW, writable: [], reportPath,
      });
      return {
        spec,
        notStarted: () => {
          const seen = readJobReport(reportPath);
          // The helper puts the program's id on record before the program has run a single instruction.
          if (seen) return seen.pid === null ? seen.error ?? "the job helper did not start it" : null;
          return existsSync(reportPath) ? null : "the job helper ended without reporting that it had started it";
        },
        applied: () => {
          const checked = readJobReport(reportPath)?.checked;
          rmSync(reportPath, { force: true });
          return {
            os: "windows-job", ...(checked ? { checked } : {}),
            detail: "Inside a job with a restricted token at low integrity and nothing writable. Reading files and the network are not restricted by the operating system.",
          };
        },
      };
    },
  };
}
