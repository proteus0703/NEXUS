/**
 * The one permission entry a browser from NEXUS's own folder needs (NEXUS-08, H3): without it Chrome runs its network
 * service with no sandbox at all, and says nothing. This only reads; tools/browser.ts is what adds or removes the entry.
 */
import { readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { baseEnv, ProcessSupervisor, systemTool } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";

export const SANDBOX_CAPABILITY = "lpacChromeInstallFiles";
/** The identifier Windows derives from that capability's name (DeriveCapabilitySidsFromName); it is the same everywhere. */
export const SANDBOX_SID = "S-1-15-3-1024-2302894289-466761758-1166120688-1039016420-2430351297-4240214049-4028510897-3317428798";

const OWN: Owner = { projectId: "nexus-tools", assignmentId: "browser", runId: "permissions", role: "implementer" };

/** What Windows' own tool for permissions did to a folder; run without a shell. */
export async function icacls(folder: string, ...args: string[]): Promise<string> {
  const done = await new ProcessSupervisor().start({
    executable: systemTool("icacls.exe"), args: [folder, ...args], cwd: folder, env: baseEnv(folder), owner: OWN, kind: "tool", timeoutMs: 120_000,
  }).done;
  if (done.outcome !== "exited" || done.exitCode !== 0) throw new Error(`the permissions of ${folder} could not be changed: ${(done.stderr || done.stdout || done.reason || "").trim().slice(0, 300)}`);
  return done.stdout;
}

/** The rights Chrome needs: read data, extended attributes, execute or traverse, read attributes and read permissions. */
const NEEDED = 0x1 | 0x8 | 0x20 | 0x80 | 0x20000;
/** A rule that denies any of these, or synchronising, or one of the generic rights, stands in the way. */
const IN_THE_WAY = NEEDED | 0x100000 | 0x10000000 | 0x20000000 | 0x80000000;
const CONTAINERS = 1, FILES = 2, ONE_LEVEL = 1, NOT_HERE = 2;

/**
 * Judges the list the look below writes: an "item" line for the folder and then for each entry under it, its "rule"
 * lines, and "end" with the number of items. True only where every item lets the capability read and execute it, the
 * folder passes that on to all beneath, and nothing anywhere denies it. A deny is not weighed against the accounts it
 * names or its place in the list: a single one fails the folder. A list that is not exactly this fails too.
 */
export function grantsSandboxRead(text: string): boolean {
  let items = 0, readable = false, ended = false;
  /** Of the item being read: whether it lets the capability in, and for the top whether it passes that on. */
  let here = false, onward = false;
  const close = (): boolean => items === 0 || (here && (items > 1 || onward));
  for (const line of text.split(/\r?\n/).filter((l) => l !== "")) {
    const [kind, ...f] = line.split("\t");
    if (ended) return false;
    if (kind === "item" && f.length === 1 && (f[0] === "folder" || f[0] === "file")) {
      if (!close()) return false;
      items += 1; here = onward = false;
    } else if (kind === "rule" && items > 0 && f.length === 5 && (f[0] === "Allow" || f[0] === "Deny") && f.slice(2).every((n) => /^-?\d+$/.test(n))) {
      const [type, sid, mask, inheritance, propagation] = [f[0], f[1], Number(f[2]), Number(f[3]), Number(f[4])];
      if (type === "Deny") {
        if ((mask & IN_THE_WAY) !== 0) return false;
      } else if (sid === SANDBOX_SID && (mask & NEEDED) === NEEDED && (propagation & NOT_HERE) === 0) {
        here = true;
        if ((inheritance & (CONTAINERS | FILES)) === (CONTAINERS | FILES) && (propagation & ONE_LEVEL) === 0) onward = true;
      }
    } else if (kind === "end" && f.length === 1 && Number(f[0]) === items && items > 0) {
      readable = close();
      ended = true;
    } else return false;
  }
  return ended && readable;
}

/** Asked of Windows through its own PowerShell, by full path. The folder is passed as data, never as part of the script. */
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$sid = [System.Security.Principal.SecurityIdentifier]",
  "$top = Get-Item -LiteralPath $env:NEXUS_LOOK -Force",
  "$all = @($top) + @(Get-ChildItem -LiteralPath $top.FullName -Recurse -Force)",
  "foreach ($item in $all) {",
  "  [Console]::Out.WriteLine(\"item`t\" + $(if ($item.PSIsContainer) { 'folder' } else { 'file' }))",
  "  foreach ($r in $item.GetAccessControl('Access').GetAccessRules($true, $true, $sid)) {",
  "    [Console]::Out.WriteLine(\"rule`t\" + $r.AccessControlType + \"`t\" + $r.IdentityReference.Value + \"`t\" + [int]$r.FileSystemRights + \"`t\" + [int]$r.InheritanceFlags + \"`t\" + [int]$r.PropagationFlags)",
  "  }",
  "}",
  "[Console]::Out.WriteLine(\"end`t\" + $all.Count)",
].join("\n");

/** Whether the folder, with everything in it, lets Chrome's sandboxed processes read it. Only Windows has such an entry. */
export async function sandboxCanRead(folder: string): Promise<boolean> {
  if (process.platform !== "win32") return true;
  const tool = systemTool("WindowsPowerShell\\v1.0\\powershell.exe");
  const done = await new ProcessSupervisor().start({
    executable: tool, args: ["-NoProfile", "-NonInteractive", "-Command", SCRIPT], cwd: dirname(tool),
    env: { ...baseEnv(dirname(tool)), NEXUS_LOOK: folder }, owner: OWN, kind: "tool", internal: true, timeoutMs: 60_000, maxOutputBytes: 8 * 1024 * 1024,
  }).done;
  if (done.outcome !== "exited" || done.exitCode !== 0 || done.truncated) throw new Error("the permissions could not be read");
  return grantsSandboxRead(done.stdout);
}

/**
 * Whether the folder is reached through a link, or holds one. Chrome then runs its network service without a sandbox
 * although the permissions, read through the link, look right (NEXUS-09 independent review, F-2).
 */
function linked(folder: string): boolean {
  if (process.platform !== "win32") return false;
  const within = (dir: string): boolean => readdirSync(dir, { withFileTypes: true })
    .some((e) => e.isSymbolicLink() || (e.isDirectory() && within(join(dir, e.name))));
  return realpathSync.native(folder).toLowerCase() !== resolve(folder).toLowerCase() || within(folder);
}

/** Why a browser of this folder must not be started, or null. What cannot be read counts as missing. */
export async function sandboxProblem(folder: string, version: string, canRead: (folder: string) => Promise<boolean> = sandboxCanRead): Promise<string | null> {
  let readable = false;
  try {
    if (linked(folder)) return `Version ${version} is reached through a folder link, or holds one, and Chrome's sandbox cannot be shown to work there, so it is not started. Keep NEXUS's browser folder on a path with no links in it.`;
  } catch { /* a folder that cannot be looked at is judged by what follows */ }
  try { readable = await canRead(folder); } catch { /* not shown to be there */ }
  return readable ? null
    : `Chrome's sandbox cannot be shown to read version ${version}, so its network service would run without a sandbox and it is not started. The owner gives the entry with: node tools/browser.ts grant --version ${version} --approve ${version}`;
}
