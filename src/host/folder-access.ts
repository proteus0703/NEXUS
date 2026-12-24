/**
 * Who else on this computer can change NEXUS's own files (NEXUS-07, finding iso-1). What another account writes there is run
 * with the owner's rights the next time NEXUS starts, and its records can be read or replaced. This only reads the
 * permissions. It changes none: it is there so that NEXUS says what is so.
 */
import { dirname } from "node:path";
import { ProcessSupervisor, baseEnv, systemTool } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";

export interface FolderAccess {
  state: "private" | "shared" | "unknown";
  /** The accounts and groups, other than the owner, SYSTEM and Administrators, that could change something. */
  others: string[];
  /** Why it is unknown. */
  reason?: string;
}

/** SYSTEM, Administrators, the two placeholders for "whoever owns it", and the account that installs Windows. */
const TRUSTED = new Set(["S-1-5-18", "S-1-5-32-544", "S-1-3-0", "S-1-3-4", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"]);
/** Writing or adding, deleting, changing who may, taking it over, and the two generic rights that include writing. */
const CHANGES = 0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000;
const SID = /^S-1-\d+(-\d+)+$/;

interface Account { sid: string; name: string }
export interface Access { me: string; owners: Account[]; rules: Array<Account & { allow: boolean; mask: number }> }

/** The lines the probe writes: "me", then "owner" and "rule" lines, fields separated by tabs. Anything else is refused. */
export function parseAccess(text: string): Access {
  const bad = (): never => { throw new Error("the list of permissions could not be read"); };
  const account = (sid: string | undefined, name: string | undefined): Account => (sid && SID.test(sid) && name ? { sid, name } : bad());
  const seen: Access = { me: "", owners: [], rules: [] };
  for (const line of text.split(/\r?\n/).filter((l) => l !== "")) {
    const [kind, ...f] = line.split("\t");
    if (kind === "me" && f.length === 1 && SID.test(f[0]!)) seen.me = f[0]!;
    else if (kind === "owner" && f.length === 2) seen.owners.push(account(f[0], f[1]));
    else if (kind === "rule" && f.length === 4 && (f[0] === "Allow" || f[0] === "Deny") && /^-?\d+$/.test(f[2]!)) seen.rules.push({ ...account(f[1], f[3]), allow: f[0] === "Allow", mask: Number(f[2]) });
    else bad();
  }
  if (seen.me === "" || seen.rules.length === 0) bad();
  return seen;
}

/**
 * A rule that denies is not weighed against one that allows: which wins depends on their order and on the account's groups,
 * so the answer errs towards saying that someone can.
 */
function otherWriters({ me, owners, rules }: Access): string[] {
  const able = [...owners, ...rules.filter((r) => r.allow && (r.mask & CHANGES) !== 0)];
  return [...new Set(able.filter((a) => a.sid !== me && !TRUSTED.has(a.sid)).map((a) => a.name))];
}

/** Asked of Windows through its own PowerShell, by full path. The folders are passed as data, never as part of the script. */
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false",
  "$sid = [System.Security.Principal.SecurityIdentifier]",
  "function Name($who) { try { $who.Translate([System.Security.Principal.NTAccount]).Value } catch { $who.Value } }",
  "[Console]::Out.WriteLine(\"me`t\" + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)",
  "foreach ($folder in $env:NEXUS_LOOK.Split([char]10)) {",
  "  $acl = [System.IO.Directory]::GetAccessControl($folder, [System.Security.AccessControl.AccessControlSections]'Access, Owner')",
  "  $owner = $acl.GetOwner($sid)",
  "  [Console]::Out.WriteLine(\"owner`t\" + $owner.Value + \"`t\" + (Name $owner))",
  "  foreach ($r in $acl.GetAccessRules($true, $true, $sid)) {",
  "    [Console]::Out.WriteLine(\"rule`t\" + $r.AccessControlType + \"`t\" + $r.IdentityReference.Value + \"`t\" + [int]$r.FileSystemRights + \"`t\" + (Name $r.IdentityReference))",
  "  }",
  "}",
].join("\n");

/** NEXUS's own look, charged to no project. */
const OWN: Owner = { projectId: "nexus-host", assignmentId: "none", runId: "none", role: "implementer" };

const powershell = async (folders: string[]): Promise<string> => {
  const tool = systemTool("WindowsPowerShell\\v1.0\\powershell.exe");
  const r = await new ProcessSupervisor().start({
    executable: tool, args: ["-NoProfile", "-NonInteractive", "-Command", SCRIPT], cwd: dirname(tool),
    env: { ...baseEnv(dirname(tool)), NEXUS_LOOK: folders.join("\n") }, owner: OWN, kind: "tool", internal: true, timeoutMs: 30_000,
  }).done;
  if (r.outcome !== "exited" || r.exitCode !== 0) throw new Error(`powershell: ${r.outcome}`);
  return r.stdout;
};

export async function detectFolderAccess(folders: string[], options: { probe?: (folders: string[]) => Promise<string>; platform?: NodeJS.Platform } = {}): Promise<FolderAccess> {
  const unknown = (reason: string): FolderAccess => ({ state: "unknown", others: [], reason });
  if ((options.platform ?? process.platform) !== "win32") return unknown("this is checked on Windows only");
  let others: string[];
  // The error is not repeated: it can name the machine's folders and user.
  try { others = otherWriters(parseAccess(await (options.probe ?? powershell)(folders))); }
  catch { return unknown("the permissions could not be read"); }
  return { state: others.length === 0 ? "private" : "shared", others };
}

/** The lines of the start-up output, in the columns of the launcher's other lines; nothing when there is nothing to say. */
export function folderStartupLines(a: FolderAccess): string[] {
  const under = " ".repeat(17);
  if (a.state === "private") return [];
  if (a.state === "unknown") return [`WARNING:         who can change NEXUS's own files could not be determined: ${a.reason}.`];
  return [
    "WARNING:         other accounts on this computer can change NEXUS's own files:",
    ...a.others.map((name) => `${under}  ${name}`),
    `${under}What they put there is run with your rights when NEXUS next starts. NEXUS changes no permission:`,
    `${under}restrict NEXUS's folder to your account, SYSTEM and Administrators.`,
  ];
}
