/**
 * The Windows AppContainer backend (NEXUS-07). It runs nothing and changes nothing unless the owner has activated it
 * (activation.ts). Activated, it gives every program an identity of its own (sandbox-plan.ts), records it before it is
 * made and removes it when the program has ended (sandbox-registry.ts), and offers itself only after its readiness trials
 * have passed on this computer (readiness.ts). What it cannot give, such as a development server that can be reached, it
 * refuses; nothing falls back to a weaker backend behind a policy's back.
 */
import { NexusError } from "../errors.ts";
import { ProcessSupervisor } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readActivation, type Activation } from "./activation.ts";
import type { Confined, IsolationBackend, Workload } from "./backend.ts";
import { jobMeasure } from "./jobhost.ts";
import { readiness } from "./readiness.ts";
import { SANDBOX_DIR, windowsSandboxHost, type SandboxHost } from "./sandbox-host.ts";
import { SANDBOX_CAPABILITIES, ownName, sandboxName, type Grant } from "./sandbox-plan.ts";
import { copyOfNode, planProgram, prepareRuntime, sandboxJob, sandboxedSpec } from "./sandbox-program.ts";
import { openSandboxRegistry, type SandboxRegistry } from "./sandbox-registry.ts";
import type { BackendReport, Enforces } from "./types.ts";

/** What the owner is asked to approve. The exact steps are in docs/install.md. */
export const APPCONTAINER_PROPOSAL = Object.freeze({
  configuration: "A new AppContainer profile, with no capability, for every agent program NEXUS starts, deleted when the program ends; for that time an access entry for it on its own run's folders (its workspace or snapshot, its temporary folder, its guards).",
  privileges: "No administrator rights are needed for the profiles or the entries, and NEXUS makes no identity while it holds them.",
  resources: "While a program runs: a registry entry and a small folder under the user's local application data, and the access entries.",
  effects: "Changes the current Windows user's AppContainer profiles and the access lists of NEXUS's own run and workspace folders. No service, no firewall rule, no loopback exemption, no change to other programs or distributions.",
  removal: "NEXUS removes each profile and its entries itself, and at its next start whatever an interrupted one left; switching the activation off stops new ones.",
  unverified: "Tried on one Windows 11 computer with disposable projects only. On this computer, whether Node starts inside an AppContainer under NEXUS's flags and whether the trials pass is found out by activating it, and the trials run at every start.",
});

const APPCONTAINER_GIVES: Enforces = Object.freeze({
  filesystem: "os", writes: "os", privileges: "os", network: "os", memory: "os", cpu: "os", processes: "os",
  duration: "application", output: "application", disk: "application", cleanup: "os",
});
const NOTHING: Enforces = Object.freeze({
  filesystem: "none", writes: "none", privileges: "none", network: "none", memory: "none", cpu: "none", processes: "none",
  duration: "none", output: "none", disk: "none", cleanup: "none",
});

export interface AppContainerOptions {
  /** A stand-in for Windows. Without one, the real host, which looks up the owner's activation itself. */
  host?: SandboxHost;
  /** Only together with a stand-in. */
  activation?: Activation;
  dir?: string;
  dataDir?: string;
  /** Where the copy of Node is kept, and what it is a copy of. */
  nodeDir?: string;
  nodeProgram?: string;
  platform?: NodeJS.Platform;
}

export interface AppContainerBackend extends IsolationBackend {
  release(folders: string[], owner: Owner): Promise<void>;
  /** Waits for the removals under way. */
  settled(): Promise<void>;
  /** Lets go of the record. Identities not yet removed are taken back by the next NEXUS. */
  close(): Promise<void>;
}

const refuse = (why: string): never => { throw new NexusError("ISOLATION_UNAVAILABLE", why); };

export function appContainerBackend(options: AppContainerOptions = {}): AppContainerBackend {
  if (options.activation !== undefined && !options.host) refuse("an activation can be passed in only together with a stand-in host");
  const activation = options.activation ?? readActivation();
  const windows = (options.platform ?? process.platform) === "win32";
  const dir = options.dir ?? SANDBOX_DIR;
  const dataDir = options.dataDir ?? fileURLToPath(new URL("../../var", import.meta.url));
  const supervisor = new ProcessSupervisor();

  let report: BackendReport = {
    id: "windows-appcontainer", name: "Windows AppContainer",
    state: "unavailable", detail: "AppContainer exists only on Windows.",
    enforces: NOTHING, planned: APPCONTAINER_GIVES, verified: false,
  };
  if (windows) {
    if (activation.mode === "off") {
      report = { ...report, state: "approval-required", detail: "Built, and not activated: it needs the owner's approval to create AppContainer profiles and to grant them access to NEXUS's own folders. Nothing on this computer has been changed." };
    } else report = { ...report, detail: activation.mode === "refused" ? `The activation is not accepted: ${activation.why}.` : "Not checked yet." };
  }

  let host: SandboxHost | null = null;
  let registry: SandboxRegistry | null = null;
  let installation = "";
  let node = "";
  let preparing: Promise<void> | null = null;
  const removing = new Map<string, Promise<void>>();
  const unrecorded = new Set<string>();

  /** Removes an identity; one that will not go stays on the record and is tried again. */
  const end = (name: string, grants: Grant[]): Promise<void> => {
    const open = registry!;
    open.mark(name, "removing");
    const work = host!.remove(name, grants).then(
      () => { open.forget(name); unrecorded.delete(name); },
      () => { open.mark(name, "leftover"); if (!open.names().has(name)) unrecorded.add(name); },
    ).finally(() => { removing.delete(name); });
    removing.set(name, work);
    return work;
  };
  const settled = async (): Promise<void> => {
    while (removing.size) await Promise.all(removing.values());
  };

  const nodeDir = options.nodeDir ?? join(dir, "node");
  /** NEXUS's copies of Node: what every identity is granted, whatever else it was. */
  const nodeCopies = (): Grant[] => {
    try { return readdirSync(nodeDir).map((folder) => ({ path: join(nodeDir, folder), access: "read" as const })); }
    catch { return []; }
  };

  /** What an earlier NEXUS left behind. */
  const recover = async (): Promise<void> => {
    for (const row of registry!.stale()) await end(row.name, row.grants);
    // Listed before the record is read: an identity made meanwhile is on the record by the time it is registered.
    const registered = await host!.registered(`NEXUS.${installation}.`);
    const known = registry!.names();
    for (const listed of registered) {
      const name = ownName(listed);
      // What else one that is not on the record was granted cannot be known: such an entry stays, and lets nothing in.
      if (name !== null && !known.has(name)) await end(name, nodeCopies());
    }
  };

  const prepare = async (): Promise<void> => {
    if (!windows || (activation.mode !== "available" && activation.mode !== "required")) return;
    installation = activation.installation;
    try {
      host = options.host ?? windowsSandboxHost();
      const why = await host.prepare();
      if (why !== null) { report = { ...report, detail: why }; return; }
      registry = openSandboxRegistry(dir);
      await recover();
      // After recovery, which only takes access away, and before anything that would give some.
      const refused = await host.refusal?.();
      if (refused) { report = { ...report, detail: refused }; return; }
      let copy: { program: string } | { why: string };
      try { copy = { program: (node = copyOfNode(nodeDir, options.nodeProgram)) }; }
      catch (e) { copy = { why: `it could not be made: ${(e as Error).message}` }; }
      const checks = await readiness({ host, supervisor, registry, installation, dir, dataDir, node: copy });
      const failed = checks.filter((c) => !c.passed);
      if (failed.length) {
        report = { ...report, checks, detail: `The readiness trials failed, so nothing is run in it: ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`.slice(0, 800) };
        return;
      }
      const simulated = host.simulated;
      report = {
        ...report, state: "ready", checks, simulated, verified: !simulated, enforces: APPCONTAINER_GIVES,
        name: simulated ? "Windows AppContainer (SIMULATED)" : "Windows AppContainer",
        declares: { capabilities: [...SANDBOX_CAPABILITIES], workloads: ["command", "server"], network: "none" },
        detail: simulated
          ? "SIMULATED: a stand-in keeps the model of who is granted what, and Windows confines nothing. No evidence of isolation."
          : "Every program runs under an identity of its own, with access to its own run's folders only and no network, under the job's caps; tried on this computer with hostile programs. A development server is reached only through NEXUS, over pipes NEXUS gave its program.",
      };
    } catch (e) {
      report = { ...report, state: "unavailable", detail: `It could not be made ready: ${(e as Error).message}`.slice(0, 800) };
    }
  };

  return {
    id: "windows-appcontainer",
    report() {
      const left = (registry?.rows().filter((row) => row.state === "leftover").length ?? 0) + unrecorded.size;
      return left ? { ...report, warnings: [`${left} sandbox identities could not be removed; NEXUS tries again when their workspace is closed and at its next start.`] } : report;
    },
    prepare: () => (preparing ??= prepare()),
    confine(workload: Workload): Confined {
      if (report.state !== "ready" || !registry || !host) return refuse(report.detail);
      if (workload.kind !== "command" && !workload.network.gateway) refuse("a development server inside an AppContainer cannot be reached over loopback, so one is started only with NEXUS's gateway, which this one was not given");
      if (workload.network.connect?.length) refuse("an AppContainer has no loopback access to a server outside it, so a program that needs one is not started in one");
      if (workload.signal?.aborted) throw new NexusError("EXECUTION_CANCELLED", "the run was cancelled before the program could start");
      const name = sandboxName(installation, workload.owner.role);
      const plan = planProgram(workload, name, node);
      prepareRuntime(plan);
      registry.claim(name, workload.owner, plan.grants);
      let spec;
      try { spec = host.launch(plan, sandboxedSpec(workload, plan), sandboxJob(workload)); }
      catch (e) { registry.forget(name); throw e; }
      return {
        spec,
        ...(workload.disk ? { diskWatch: true } : {}),
        measure(result) {
          const measured = jobMeasure(workload.reportPath, result);
          if (registry) void end(name, plan.grants);
          return measured;
        },
      };
    },
    async release(folders) {
      if (!registry) return;
      for (const row of registry.holding(folders)) {
        await removing.get(row.name);
        if (registry.names().has(row.name)) await end(row.name, row.grants);
      }
    },
    settled,
    async close() {
      await settled();
      registry?.close();
      registry = null;
      report = { ...report, state: "unavailable", detail: "Closed.", enforces: NOTHING, verified: false };
    },
  };
}
