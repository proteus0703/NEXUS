/**
 * Whether a file is on this computer's own drives (W5). What NEXUS looks for by itself (the scan of the setup wizard, the
 * search for a provider's program) stays there: looking into a network share or a mapped drive makes Windows contact that
 * server and offer it the owner's account, and a program there is not one of this computer. A link is followed one step at a
 * time, so that where it leads is judged before it is touched. A location the owner types for a program is not judged here.
 */
import { lstatSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { baseEnv, systemTool, type ProcessSupervisor } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";

export type Local = (path: string) => boolean;
export interface LinkFs { lstatSync(path: string): { isSymbolicLink(): boolean }; readlinkSync(path: string): string }

/** How many links are followed before the path is given up. */
const LINKS = 16;

/** The command that names the drives which are not the network's. Windows' own; it only reads, and asks no server. */
export const DRIVES_SCRIPT = "[System.IO.DriveInfo]::GetDrives() | Where-Object { 'Fixed','Removable','Ram','CDRom' -contains [string]$_.DriveType } | ForEach-Object { $_.Name }; 'OK'";

/** The letters in what that command printed, or null where it did not come through whole. */
export function parseDrives(out: string): Set<string> | null {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.pop() !== "OK") return null;
  const letters = lines.map((l) => /^([A-Za-z]):\\?$/.exec(l)?.[1]?.toUpperCase()).filter((l) => l !== undefined);
  return letters.length ? new Set(letters) : null;
}

/** The letters of this computer's own drives, asked of Windows; null where that was not found out, or on another system. */
export async function ownDrives(supervisor: ProcessSupervisor, owner: Owner): Promise<Set<string> | null> {
  if (process.platform !== "win32") return null;
  try {
    const tool = join(systemTool("WindowsPowerShell"), "v1.0", "powershell.exe");
    const r = await supervisor.start({ internal: true, executable: tool, args: ["-NoProfile", "-NonInteractive", "-Command", DRIVES_SCRIPT], cwd: dirname(tool), env: baseEnv(dirname(tool)), owner, kind: "tool", timeoutMs: 15_000 }).done;
    return r.outcome === "exited" && r.exitCode === 0 ? parseDrives(r.stdout) : null;
  } catch { return null; }
}

/**
 * `drives` are the letters of this computer's own drives. Where they could not be read (null), only the system drive is
 * taken to be one.
 */
export function localFiles(drives: ReadonlySet<string> | null, systemDrive: string, fs: LinkFs = { lstatSync, readlinkSync }): Local {
  const own = drives ?? new Set([(systemDrive || "C:").charAt(0).toUpperCase()]);
  const local = (path: string, links: number): boolean => {
    let root = "/";
    let rest: string;
    if (process.platform === "win32") {
      const plain = path.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
      // A volume mounted in a folder is this computer's own; a share or a device is not.
      if (/^\\\\\?\\Volume\{/i.test(plain)) return true;
      const drive = /^([A-Za-z]):[\\/]/.exec(plain);
      if (!drive || !own.has(drive[1]!.toUpperCase())) return false;
      root = `${drive[1]}:\\`;
      rest = plain.slice(3);
    } else {
      if (!path.startsWith("/") || path.startsWith("//")) return false;
      rest = path.slice(1);
    }
    const parts = rest.split(/[\\/]+/).filter(Boolean);
    let at = root;
    for (const [i, part] of parts.entries()) {
      at = join(at, part);
      let target: string;
      try {
        if (!fs.lstatSync(at).isSymbolicLink()) continue;
        target = fs.readlinkSync(at);
      } catch (e) {
        // Nothing there: nothing to contact. Anything else that cannot be seen is not taken on trust.
        return (e as { code?: string }).code === "ENOENT" || (e as { code?: string }).code === "ENOTDIR";
      }
      if (links >= LINKS) return false;
      const next = /^[\\/]{2}/.test(target) ? target : resolve(dirname(at), target);
      return local(join(next, ...parts.slice(i + 1)), links + 1);
    }
    return true;
  };
  return (path) => local(path, 0);
}
