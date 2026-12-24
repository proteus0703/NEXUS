/**
 * Why a connection is or is not ready, gate by gate, in words a screen can show: what was found, what would change it and
 * who can do that. Pure, like connectionReadiness, which alone decides.
 */
import { configurationDigest, connectionReadiness, type Connection, type ConnectionFacts, type GateId } from "./connection.ts";
import type { Status } from "./readiness.ts";

export type Who = "owner" | "nexus" | "nobody";
export interface Step {
  gate: GateId; title: string; passed: boolean; detail: string;
  /** What would change a gate that did not pass, and who can do it. Null when it passed. */
  next: string | null; who: Who | null;
}
export interface Explanation { connectionId: string; configuration: string; ready: boolean; status: Status; summary: string; steps: Step[] }

const TITLES: Record<GateId, string> = {
  authentication: "Provider sign-in", model: "Model", "tool-mediation": "Only NEXUS's tools", isolation: "Isolation of programs",
  network: "Network", billing: "Billing source", records: "Execution records", "owner-approval": "Your approval",
  "live-authorisation": "Live execution",
};
/** What the connection check establishes. */
const CHECKED: readonly GateId[] = ["authentication", "model", "tool-mediation", "billing"];
const REMEDIES: Record<Exclude<GateId, "authentication" | "model" | "tool-mediation" | "live-authorisation">, [Who, string]> = {
  isolation: ["owner", "Remove the tools that run programs from this connection, or set up and verify an isolation backend that the operating system enforces."],
  network: ["owner", "Declare where the provider program may send data, or choose an isolation backend that blocks the network of programs."],
  billing: ["owner", "Run the connection check. If the billing source is not the one you expect, correct it at the provider, or allow it here only if you accept its cost."],
  records: ["owner", "Make the provider record database writable."],
  "owner-approval": ["owner", "Give your consent to this connection as it is. Any change to it needs your consent again."],
};

function remedy(gate: GateId, c: Connection): [Who, string] {
  // Standard Mode (NEXUS-14): a live native connection is authorised and checked by the owner, each a real run of the vendor's program.
  const liveNative = c.transport === "live" && c.execution === "native";
  if (gate === "live-authorisation") return liveNative
    ? ["owner", "Give your consent on this connection: read what it may do, choose how many runs and for how long, and press Give consent. It holds for the connection exactly as it is, and you can take it back at any time."]
    : ["owner", "Give your consent on this connection: choose how many runs and for how long, and press Give consent. You can take it back at any time."];
  if (liveNative && CHECKED.includes(gate)) return ["nexus", "Nothing to do: NEXUS looks at this when a run starts, and ends the run if it does not hold."];
  if (c.transport !== "synthetic" && CHECKED.includes(gate)) return ["nexus", "Nothing to do: NEXUS looks at this when a run starts, and ends the run if it does not hold."];
  if (c.execution === "native" && (gate === "isolation" || gate === "network")) {
    return ["owner", "Standard Mode: read what it does not protect, name the provider tools you accept, declare that the network is not restricted, and accept them when you give your consent."];
  }
  if (gate === "authentication" || gate === "model") return ["nexus", "Run the connection check."];
  if (gate === "tool-mediation") return ["nexus", "Run the connection check. If it still fails, the provider program has tools NEXUS does not control, and cannot be used as it is."];
  return REMEDIES[gate];
}

export function explainReadiness(c: Connection, f: ConnectionFacts): Explanation {
  const r = connectionReadiness(c, f);
  const steps = r.gates.map((g): Step => {
    const [who, next] = g.passed ? [null, null] : remedy(g.id, c);
    return { gate: g.id, title: TITLES[g.id], passed: g.passed, detail: g.detail, next, who };
  });
  const unmet = steps.filter((s) => !s.passed).length;
  const summary = r.ready ? (c.transport === "live" ? "Ready. A role set to it runs this provider for real; NEXUS checks the provider again at the start of every run." : "Every check passed for a synthetic run. No model is called.") : `${unmet} of ${steps.length} checks are not met.`;
  return { connectionId: c.id, configuration: configurationDigest(c), ready: r.ready, status: r.status, summary, steps };
}
