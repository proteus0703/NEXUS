/**
 * What the AppContainer backend asks of the computer (NEXUS-07), and the Windows implementation of it: the job host built
 * together with native/appcontainer.cs, in a folder of its own.
 *
 * Making an identity, granting it access and removing it change this computer. Each of those looks up the owner's
 * activation itself, from its fixed place: nothing a caller passes in can stand for it. Reading who is registered and what
 * a path grants changes nothing.
 *
 * NEXUS-08: and no identity is made for a NEXUS that holds administrator rights, or whose own files another account can
 * change. The planner and the helper decide what a sandbox is given; with those rights, or from changed files, a mistake
 * there could open anything on the computer. Removing is done all the same.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NexusError } from "../errors.ts";
import { hostRights, type HostRights } from "../host/elevation.ts";
import { detectFolderAccess, type FolderAccess } from "../host/folder-access.ts";
import { ProcessSupervisor, baseEnv, type ProcessSpec } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";
import { readActivation } from "./activation.ts";
import { HELPER_SOURCE, buildJobhost, jobSpec, type JobSettings } from "./jobhost.ts";
import { SANDBOX_NAME, type Grant, type SandboxPlan } from "./sandbox-plan.ts";

export const SANDBOX_SOURCE = fileURLToPath(new URL("../../native/appcontainer.cs", import.meta.url));
export const SANDBOX_DIR = fileURLToPath(new URL("../../var/sandbox", import.meta.url));
/** NEXUS's own folder: its source, its helpers and its records. */
const NEXUS_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** One entry of a path's access list, as far as the backend asks about it. */
export interface AccessEntry { sid: string; allow: boolean; read: boolean; write: boolean; execute: boolean; inheritOnly: boolean }

export interface SandboxHost {
  /** True for a stand-in that confines nothing. Nothing it shows is evidence of what Windows enforces. */
  readonly simulated: boolean;
  /** Makes it usable, without changing anything outside NEXUS's own folders; the reason when it cannot be. */
  prepare(): Promise<string | null>;
  /** Why no identity may be made by this NEXUS at all, or null. Asked once what was left has been taken back. */
  refusal?(): Promise<string | null>;
  /** The process that makes the identity, grants it what the plan lists and starts `inner` inside it. CHANGES the computer. */
  launch(plan: SandboxPlan, inner: ProcessSpec, job: JobSettings): ProcessSpec;
  /** Takes the identity's access entries off and deletes it; nothing to do for one that is gone. CHANGES the computer. */
  remove(name: string, grants: Grant[]): Promise<void>;
  /** The registered identities whose names start with `prefix`, in any spelling; each as Windows lists it. */
  registered(prefix: string): Promise<string[]>;
  access(path: string): Promise<AccessEntry[]>;
  sidOf(name: string): Promise<string>;
}

const OWN: Owner = { projectId: "nexus-isolation", assignmentId: "none", runId: "none", role: "implementer" };
const grantArgs = (grants: Grant[]): string[] => grants.flatMap((g) => [g.access === "write" ? "--grant-write" : "--grant-read", g.path]);

function approved(name: string): void {
  const activation = readActivation();
  if (activation.mode !== "available" && activation.mode !== "required") {
    throw new NexusError("ISOLATION_UNAVAILABLE", "the owner has not activated the AppContainer backend, so nothing on this computer is changed");
  }
  if (!SANDBOX_NAME.test(name) || !name.startsWith(`NEXUS.${activation.installation}.`)) {
    throw new NexusError("ISOLATION_UNAVAILABLE", `${name} is not an identity of this installation of NEXUS`);
  }
}

export interface WindowsSandboxOptions {
  dir?: string;
  compiler?: string;
  /** How NEXUS's own rights and the access to its folder are looked up; this computer's own unless a test says otherwise. */
  rights?: () => Promise<HostRights>;
  folderAccess?: () => Promise<FolderAccess>;
}

export function windowsSandboxHost(options: WindowsSandboxOptions = {}): SandboxHost {
  const dir = join(options.dir ?? SANDBOX_DIR, "helper");
  const supervisor = new ProcessSupervisor();
  let exe: string | null = null;
  const built = (): string => {
    if (exe === null) throw new NexusError("ISOLATION_UNAVAILABLE", "the sandbox helper has not been built");
    return exe;
  };
  /** Runs the helper itself and returns what it printed. */
  const helper = async (args: string[]): Promise<string> => {
    const r = await supervisor.start({
      executable: built(), args, cwd: dirname(built()), env: baseEnv(dirname(built())), owner: OWN, kind: "tool", timeoutMs: 120_000, internal: true,
    }).done;
    if (r.outcome !== "exited" || r.exitCode !== 0 || r.truncated) {
      throw new NexusError("ISOLATION_UNAVAILABLE", `the sandbox helper failed: ${(r.stderr || r.reason || `exit code ${r.exitCode}`).trim().slice(0, 300)}`);
    }
    return r.stdout.trim();
  };

  return {
    simulated: false,
    async prepare() {
      const result = await buildJobhost(supervisor, { dir, source: HELPER_SOURCE, also: [SANDBOX_SOURCE], compiler: options.compiler });
      if (!result.ok) return result.reason;
      exe = result.exe;
      return null;
    },
    async refusal() {
      const rights = await (options.rights ?? hostRights)();
      if (rights.state !== "not-elevated") {
        const found = rights.state === "elevated" ? "NEXUS has administrator rights" : `whether NEXUS has administrator rights could not be determined (${rights.reason})`;
        return `No sandbox is made: ${found}. AppContainer identities are made only by a NEXUS without them; npm start takes them away.`;
      }
      const access = await (options.folderAccess ?? (() => detectFolderAccess([NEXUS_DIR])))();
      if (access.state !== "private") {
        const found = access.state === "shared" ? `other accounts can change NEXUS's own files (${access.others.join(", ")})` : `who can change NEXUS's own files could not be determined: ${access.reason}`;
        return `No sandbox is made: ${found}. Restrict NEXUS's folder to your account, SYSTEM and Administrators.`.slice(0, 800);
      }
      return null;
    },
    launch(plan, inner, job) {
      approved(plan.name);
      return jobSpec(built(), inner, { ...job, appContainer: plan.name, helperArgs: ["--sandbox", "launch", ...grantArgs(plan.grants)] });
    },
    async remove(name, grants) {
      approved(name);
      await helper(["--sandbox", "remove", "--name", name, ...grantArgs(grants)]);
    },
    registered: async (prefix) => JSON.parse(await helper(["--sandbox", "registered", "--prefix", prefix])) as string[],
    access: async (path) => JSON.parse(await helper(["--sandbox", "access", "--path", path])) as AccessEntry[],
    sidOf: (name) => helper(["--sandbox", "sid", "--name", name]),
  };
}
