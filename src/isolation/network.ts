/**
 * The network, one scope at a time (NEXUS-06, stream B): what each part of NEXUS may reach and who enforces it. These are
 * NEXUS's own limits. A provider's program, started for a run, is not held by them: it reaches its vendor. Nothing here is an
 * operating-system firewall: no host setting is changed.
 */
import type { NetworkGrant } from "../execution/sandbox.ts";
import type { Enforcement } from "./types.ts";

export type NetworkScope = "control-plane" | "provider" | "agent-program" | "dev-server" | "browser" | "package-retrieval";
export interface ScopeRule { scope: NetworkScope; name: string; allows: string; enforcement: Enforcement; by: string }

export const NETWORK_SCOPES: readonly ScopeRule[] = Object.freeze([
  { scope: "control-plane", name: "NEXUS itself", allows: "Listens on 127.0.0.1 only. Its port is refused to agent programs and to agents' browsers.",
    enforcement: "application", by: "NEXUS's server, the in-program network guard and the browser policy" },
  { scope: "provider", name: "AI providers", allows: "A provider's own program is not restricted by NEXUS: it reaches its vendor's service and whatever else your account can reach. NEXUS's own requests to Ollama go to this computer only.",
    enforcement: "application", by: "nothing limits a provider program's network; the level shown for this scope does not hold it" },
  { scope: "agent-program", name: "Agent programs", allows: "No outbound connection, no name lookup and no TCP listener. On 127.0.0.1 it may serve and connect within its own run, over pipes NEXUS gave it.",
    enforcement: "application", by: "a guard loaded into the program before its code, and NEXUS, which carries what the program sends" },
  { scope: "dev-server", name: "Development servers", allows: "As agent programs, never on a NEXUS port. NEXUS listens on 127.0.0.1 for the server and holds the port until the run ends.",
    enforcement: "application", by: "NEXUS, which owns the listening port, and the guard loaded into the program" },
  { scope: "browser", name: "Agents' browser", allows: "Only the addresses of the run's own development servers.",
    enforcement: "application", by: "NEXUS's browser controller" },
  { scope: "package-retrieval", name: "Package retrieval", allows: "Nothing: agents cannot download packages.",
    enforcement: "application", by: "there is no facility for it, and the network guard refuses the connection" },
]);

/** What one program of a run is granted: NEXUS's gateway, which reaches its own run's servers only, and never NEXUS's ports. */
export function programGrant(run: { reserved: readonly number[] }): NetworkGrant {
  return { deny: [...new Set(run.reserved)], gateway: true };
}
