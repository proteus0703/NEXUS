/** Which guarantees a workload must have, and whether a backend gives them. Stricter always wins. */
import { activationDemand } from "./activation.ts";
import type { Enforces, Enforcement, Guarantee, IsolationPolicy } from "./types.ts";

export const GUARANTEES: readonly Guarantee[] = ["filesystem", "writes", "privileges", "network", "memory", "cpu", "processes", "duration", "output", "disk", "cleanup"];
export const ENFORCEMENT_RANK: Readonly<Record<Enforcement, number>> = Object.freeze({ none: 0, advisory: 1, application: 2, os: 3 });

/**
 * On Windows, where the job host can be built wherever .NET Framework is, the caps, the write restriction, the loss of
 * administrator rights and the clean-up must be the operating system's: without that nothing runs. Elsewhere there is no
 * such backend yet, so only application guarantees are asked for. `demand`: what the owner's activation requires on top,
 * so that once the AppContainer backend is required, nothing runs on a weaker one.
 */
export function defaultPolicy(platform: NodeJS.Platform = process.platform, demand: IsolationPolicy = activationDemand()): IsolationPolicy {
  const common: IsolationPolicy = { filesystem: "application", network: "application", duration: "application", output: "application", disk: "application" };
  return strictest(platform === "win32"
    ? { ...common, writes: "os", privileges: "os", memory: "os", cpu: "os", processes: "os", cleanup: "os" }
    : { ...common, writes: "application", cleanup: "application" }, demand);
}

/** For each guarantee, the strongest requirement any of them makes. */
export function strictest(...policies: IsolationPolicy[]): IsolationPolicy {
  const out: IsolationPolicy = {};
  for (const policy of policies) {
    for (const guarantee of GUARANTEES) {
      const wanted = policy[guarantee];
      if (wanted !== undefined && ENFORCEMENT_RANK[wanted] > ENFORCEMENT_RANK[out[guarantee] ?? "none"]) out[guarantee] = wanted;
    }
  }
  return out;
}

/** The guarantees `enforces` does not give at the level `policy` asks. A value nobody knows counts as not given. */
export function unmet(policy: IsolationPolicy, enforces: Enforces): Guarantee[] {
  return GUARANTEES.filter((g) => {
    const wanted = policy[g];
    return wanted !== undefined && !((ENFORCEMENT_RANK[enforces[g] ?? "none"] ?? -1) >= (ENFORCEMENT_RANK[wanted] ?? Infinity));
  });
}
