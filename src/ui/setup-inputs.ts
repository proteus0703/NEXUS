/** What the guided setup screen is told about this computer (NEXUS-06, N22; NEXUS-07). Looked at once per launch; changes nothing. */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OwnerAuth } from "../auth/service.ts";
import { browserReadiness, type BrowserReadiness } from "../browser/readiness.ts";
import { findGit } from "../execution/discovery.ts";
import type { ExecutionService } from "../execution/service.ts";
import { hostRights, type HostRights } from "../host/elevation.ts";
import { detectFolderAccess, type FolderAccess } from "../host/folder-access.ts";
import type { ProviderService } from "../runner/service.ts";
import { buildSetupReport, type SetupInputs, type SetupReport, type SetupRole } from "../setup/report.ts";
import { EFFORT_LABEL, modelById, providerById } from "../workspace/catalogue.ts";
import { DEFAULT_TEAM, ROLES } from "../workspace/config.ts";
import { DEMO_ROOT, OPERATIONAL_ROOT } from "./confine.ts";

/** The looks that start a program or read the browser's files; tests stand in for them. */
export interface SetupProbes {
  rights: () => Promise<HostRights>;
  folders: (folders: string[]) => Promise<FolderAccess>;
  browser: () => Promise<BrowserReadiness>;
}

/** NEXUS's folder, its source and the folder that holds this launch's records (the same choice the launcher makes). */
function ownFolders(mode: SetupInputs["mode"], execution: boolean): string[] {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  return [root, join(root, "src"), mode === "operational" ? OPERATIONAL_ROOT : join(DEMO_ROOT, execution ? "nexus-05" : "nexus-04a")];
}

function browserInputs(ready: BrowserReadiness): Pick<SetupInputs, "browser" | "browserWhy"> {
  if (!ready.available) return { browser: null, browserWhy: ready.detail };
  const managed = ready.backend === "managed";
  const name = ready.source === "nexus-folder" ? "Chrome for Testing" : managed ? "Configured browser" : "Google Chrome";
  return { browser: { name, version: ready.version ?? "not determined", managed, integrity: ready.integrity } };
}

/** The team a new project gets unless another is picked. */
const defaultTeam = (): SetupRole[] => ROLES.map((role) => {
  const chosen = DEFAULT_TEAM[role];
  const model = modelById(chosen.providerId, chosen.modelId);
  return {
    role: role.charAt(0).toUpperCase() + role.slice(1), model: model?.name ?? chosen.modelId, provider: providerById(chosen.providerId)?.name ?? chosen.providerId,
    effort: chosen.effort ? (EFFORT_LABEL[chosen.effort] ?? chosen.effort) : null, note: model?.billing === "credits" ? (model.note ?? null) : null,
  };
});

export async function setupProvider(o: { mode: SetupInputs["mode"]; execution?: ExecutionService; auth?: OwnerAuth; providers?: Pick<ProviderService, "forSetup">; probes?: Partial<SetupProbes> }): Promise<() => SetupReport> {
  const look: SetupProbes = { rights: hostRights, folders: detectFolderAccess, browser: () => browserReadiness(), ...o.probes };
  const [rights, folders, ready, isolation] = await Promise.all([
    look.rights(), look.folders(ownFolders(o.mode, o.execution !== undefined)), look.browser(),
    // The backends test themselves once; the limits are read afresh, since the owner can change them.
    o.execution?.isolation(),
  ]);
  const fixed = {
    mode: o.mode, nodeVersion: process.versions.node, git: findGit() ? "Found on this computer." : null, ...browserInputs(ready),
    execution: o.execution ? { workspaceRoot: "workspaces" } : null,
    rights, folders, database: "SQLite, built into Node.js: there is no database server to set up.", team: defaultTeam(),
  };
  const backends = isolation?.backends ?? [];
  return () => {
    const set = o.execution?.limits().effective;
    return buildSetupReport({
      ...fixed, backends, providers: o.providers?.forSetup() ?? [], providersOn: o.providers !== undefined, // asked afresh: the owner can check and approve while NEXUS runs
      auth: o.auth ? { registered: o.auth.registered(), credentialStore: null } : null,
      limits: set ? { memoryMb: set.memoryMb, processes: set.processes, cpuPercent: set.cpuPercent, durationMs: set.durationMs, diskMb: set.diskMb, projects: set.concurrentProjects } : null,
    });
  };
}
