/**
 * What can be said about the browser NEXUS would start, without starting it: which one, its version, and what was and was
 * not checked. "Available" means it is there to be started. Whether it then starts, and whether its sandbox works, is only
 * known from a launch.
 */
import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { BROWSER_BACKEND_SETTING, selectBrowser } from "./select.ts";
import { verifyInstalled, VERSION_PATTERN, type Installed } from "./store.ts";

export interface BrowserReadiness {
  available: boolean;
  /** The owner's choice as set: "managed" (the default) or "installed"; anything else selects nothing. */
  backend: string;
  source: "configured" | "nexus-folder" | "installed" | null;
  path: string | null;
  version: string | null;
  versionFrom: "install record" | "files beside the program" | null;
  /** Of the files, against the record of their installation. */
  integrity: "as installed" | "differs" | "not checked";
  publisher: string;
  detail: string;
}

/** The version Chrome's own layout names beside the program (a folder, or the manifest of Chrome for Testing), or null. */
export function versionBeside(path: string): string | null {
  try {
    const found = new Set(readdirSync(dirname(path), { withFileTypes: true }).flatMap((entry) => {
      const name = entry.isDirectory() ? entry.name : entry.name.endsWith(".manifest") ? entry.name.slice(0, -".manifest".length) : "";
      return VERSION_PATTERN.test(name) ? [name] : [];
    }));
    return found.size === 1 ? [...found][0]! : null; // during an update there can be two, and which runs is not known
  } catch { return null; }
}

function publisherOf({ record }: Installed): string {
  const said = record.publisher;
  if (said === null) return "not checked: nothing was asked about a signature when it was installed";
  if (said.status === "NotSigned") return "not signed by its publisher: nothing shows who made these files but where they were fetched from";
  if (said.status === "Valid") return `signed by ${said.signer ?? "an unnamed signer"}, as checked when it was installed`;
  return `not verified: the signature check at installation said ${said.status}`;
}

export interface ReadinessOptions {
  configured?: string;
  backend?: string;
  installed?: () => string | null;
  store?: string;
  /** Read every file of an installed version, not only the program and the sizes. */
  full?: boolean;
}

export async function browserReadiness(opts: ReadinessOptions = {}): Promise<BrowserReadiness> {
  const backend = (opts.backend ?? process.env[BROWSER_BACKEND_SETTING])?.trim() || "managed";
  const chosen = selectBrowser(opts.configured, opts.installed, opts.backend, undefined, opts.store);
  const nothing: BrowserReadiness = { available: false, backend, source: null, path: chosen.path, version: null, versionFrom: null, integrity: "not checked", publisher: "not checked", detail: chosen.detail };
  if (chosen.path === null) return nothing;

  if (chosen.installed) {
    let problem: string | null;
    try { problem = await verifyInstalled(chosen.installed, { full: opts.full === true }); }
    catch (e) { problem = (e as Error).message; }
    return {
      ...nothing, available: problem === null, source: "nexus-folder", version: chosen.installed.version, versionFrom: "install record",
      integrity: problem === null ? "as installed" : "differs", publisher: publisherOf(chosen.installed),
      detail: problem === null ? chosen.detail : `${chosen.detail}; it is not as it was installed: ${problem}`,
    };
  }
  const version = versionBeside(chosen.path);
  return { ...nothing, available: true, source: chosen.kind === "installed" ? "installed" : "configured", version, versionFrom: version === null ? null : "files beside the program" };
}
