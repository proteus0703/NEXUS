/**
 * What counts as local inference (NEXUS-10). Only that is exempt from automatic effort changes. Where a model runs and who
 * pays are different things: a local proxy to a paid service is not local, and neither is a "local" provider that has been
 * pointed at an address outside this computer and its network.
 */
export type Inference = "local" | "hosted";

export const exemptFromAuto = (model: { inference: Inference; chargeable: boolean }): boolean => model.inference === "local" && !model.chargeable;

function privateHost(host: string): boolean {
  if (host.startsWith("[")) return host === "[::1]" || /^\[f[cd]/.test(host);
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (ip) {
    const a = Number(ip[1]), b = Number(ip[2]);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  return !host.includes(".") || /\.(?:local|lan|test|home\.arpa)$/.test(host);
}

/** By the kind of provider, and by the address the connection names, if it names one. The name is not looked up. */
export function inferenceAt(kind: "cloud" | "local" | "gateway" | "custom", endpoint: string | undefined): Inference {
  if (kind !== "local") return "hosted";
  if (endpoint === undefined) return "local";
  const url = URL.parse(endpoint);
  return url !== null && privateHost(url.hostname) ? "local" : "hosted";
}
