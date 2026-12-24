/**
 * Whether NEXUS itself is running with administrator rights (NEXUS-07, R14). Whatever NEXUS starts without a restricted
 * token has them too: git, the browser, and agent programs no restricting backend holds. This only looks. It changes and
 * stops nothing: it is there so that NEXUS says what is so.
 */
import { dirname } from "node:path";
import { ProcessSupervisor, baseEnv, systemTool } from "../execution/process.ts";
import type { Owner } from "../execution/types.ts";
import type { SetupItem } from "../setup/report.ts";

export type Integrity = "untrusted" | "low" | "medium" | "high" | "system";
/** Whether the Administrators group of NEXUS's token can be used: `deny-only` can only refuse. */
export type AdminGroup = "enabled" | "deny-only" | "absent";
export interface HostRights {
  state: "elevated" | "not-elevated" | "unknown";
  /** The integrity level of NEXUS's process token; null where there is none, or it was not found out. */
  integrity: Integrity | null;
  /** Why it is unknown. */
  reason?: string;
  /** Windows: what was seen of the Administrators group and of privileges beyond an ordinary user's; absent when not looked at. */
  administrators?: AdminGroup;
  powers?: string[];
}
/** What a probe answers. probeHost in isolation/jobhost.ts answers the same and can be given instead. */
export type RightsProbe = () => Promise<{ elevated: boolean; integrity: string; administrators?: string; powers?: unknown }>;

const ADMIN_GROUPS: readonly string[] = ["enabled", "deny-only", "absent"] satisfies AdminGroup[];
/** The privileges an ordinary user's own token can hold. Any other one is a sign of an administrator's. */
const ORDINARY = new Set(["SeChangeNotifyPrivilege", "SeShutdownPrivilege", "SeUndockPrivilege", "SeIncreaseWorkingSetPrivilege", "SeTimeZonePrivilege"]);
const LEVELS: readonly string[] = ["untrusted", "low", "medium", "high", "system"] satisfies Integrity[];
const isHigh = (level: string): boolean => level === "high" || level === "system";

/** `whoami /groups`: the integrity label is a group whose identifier, S-1-16-n, is the same in every language. */
export function parseGroups(text: string): { elevated: boolean; integrity: Integrity } {
  const found = [...text.matchAll(/(?<![\w-])S-1-16-(\d{1,6})(?![\w-])/g)];
  if (found.length !== 1) throw new Error("no single integrity level in what the system said");
  const rid = Number(found[0]![1]);
  const integrity: Integrity = rid >= 16384 ? "system" : rid >= 12288 ? "high" : rid >= 8192 ? "medium" : rid >= 4096 ? "low" : "untrusted";
  return { elevated: isHigh(integrity), integrity };
}

const rows = (text: string): string[][] => text.split(/\r?\n/).map((line) => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1]!));

/**
 * `whoami /groups`: the words that say what a group can do are in the computer's language, so the Administrators group's
 * are compared with those of Everyone, which every token holds enabled.
 */
export function parseAdministrators(text: string): AdminGroup {
  const groups = rows(text).filter((r) => r.length === 4);
  const everyone = groups.find((r) => r[2] === "S-1-1-0");
  if (!everyone?.[3]) throw new Error("the list of groups could not be read");
  const admins = groups.find((r) => r[2] === "S-1-5-32-544");
  return !admins ? "absent" : admins[3]!.includes(everyone[3]) ? "enabled" : "deny-only";
}

/** `whoami /priv`: the privileges held that an ordinary user does not have. A held one counts even while it is off. */
export function parsePowers(text: string): string[] {
  return rows(text).filter((r) => r.length === 3 && /^Se\w+Privilege$/.test(r[0]!) && !ORDINARY.has(r[0]!)).map((r) => r[0]!);
}

/** NEXUS's own look, charged to no project. */
const OWN: Owner = { projectId: "nexus-host", assignmentId: "none", runId: "none", role: "implementer" };

/** Asked of Windows' own tool, by its full path: it needs nothing built and writes nothing. */
const whoami: RightsProbe = async () => {
  const tool = systemTool("whoami.exe");
  const r = await new ProcessSupervisor().start({
    executable: tool, args: ["/groups", "/priv", "/fo", "csv", "/nh"], cwd: dirname(tool), env: baseEnv(dirname(tool)),
    owner: OWN, kind: "tool", timeoutMs: 10_000,
  }).done;
  if (r.outcome !== "exited" || r.exitCode !== 0) throw new Error(`whoami: ${r.outcome}`);
  return { ...parseGroups(r.stdout), administrators: parseAdministrators(r.stdout), powers: parsePowers(r.stdout) };
};

export async function detectHostRights(options: { probe?: RightsProbe; platform?: NodeJS.Platform; uid?: () => number | undefined } = {}): Promise<HostRights> {
  const unknown = (reason: string): HostRights => ({ state: "unknown", integrity: null, reason });
  if ((options.platform ?? process.platform) !== "win32") {
    const uid = (options.uid ?? (() => process.getuid?.()))();
    return uid === undefined ? unknown("this system gives no user id to look at") : { state: uid === 0 ? "elevated" : "not-elevated", integrity: null };
  }
  let seen: Awaited<ReturnType<RightsProbe>>;
  try { seen = await (options.probe ?? whoami)(); }
  // The error is not repeated: it can name the machine's folders and user.
  catch { return unknown("the check could not be run"); }
  const { administrators, powers } = seen ?? {};
  const names = Array.isArray(powers) && powers.every((p) => typeof p === "string") ? powers as string[] : undefined;
  if (typeof seen?.elevated !== "boolean" || !LEVELS.includes(seen.integrity) || (powers !== undefined && !names) ||
    (administrators !== undefined && !ADMIN_GROUPS.includes(administrators))) return unknown("the check gave an answer that could not be read");
  // Any sign is enough: rights are never reported as smaller than one of them says.
  const held = seen.elevated || isHigh(seen.integrity) || administrators === "enabled" || (names?.length ?? 0) > 0;
  return {
    state: held ? "elevated" : "not-elevated", integrity: seen.integrity as Integrity,
    ...(administrators === undefined ? {} : { administrators: administrators as AdminGroup }), ...(names ? { powers: names } : {}),
  };
}

let looking: Promise<HostRights> | undefined;
let known: HostRights | undefined;

/** This process's rights, looked at once: they do not change while it runs. */
export function hostRights(): Promise<HostRights> {
  return (looking ??= detectHostRights().then((r) => (known = r)));
}

/** What hostRights() found, for a caller that cannot wait; undefined until it has. */
export const knownHostRights = (): HostRights | undefined => known;

const level = (r: HostRights): string => (r.integrity ? ` (integrity level ${r.integrity})` : "");
const WHO_ELSE = "git, the browser it drives and any agent program not held by a restricting backend";

/** For an evidence package: the rights at the time it was made, which says nothing about the time of the recorded work. */
export function rightsSentence(r: HostRights | undefined): string {
  const then = "This does not say what rights NEXUS had when the recorded work was done.";
  if (r?.state === "elevated") return `ADMINISTRATOR RIGHTS: when this package was made, NEXUS was running with administrator rights${level(r)}. ${WHO_ELSE} get the same rights. ${then}`;
  if (r?.state === "not-elevated") return `When this package was made, NEXUS was running without administrator rights${level(r)}. ${then}`;
  return `Whether NEXUS had administrator rights when this package was made was not determined. ${then}`;
}

const SAME_ACCOUNT = "It is still your own account: your files are within its reach, and other programs on this computer can still hold administrator rights.";

/** A requirement to run without administrator rights. Any value counts, so a misspelt one is not taken as "off". */
export const standardRightsRequired = (env: Record<string, string | undefined> = process.env): boolean => (env.NEXUS_REQUIRE_STANDARD_RIGHTS ?? "") !== "";

/** Why NEXUS does not start when it was required to have no administrator rights; null when it may. */
export function rightsRefusal(r: HostRights): string | null {
  if (r.state === "not-elevated") return null;
  const found = r.state === "elevated" ? `NEXUS has administrator rights${level(r)}` : `Whether NEXUS has administrator rights could not be determined (${r.reason})`;
  return `${found}, and it was told to run without them, so it is not started. Start it with npm start, which takes them away.`;
}

/**
 * Why a live Standard Mode run is not started (NEXUS-14); null when NEXUS runs with ordinary rights. The vendor's program is started as NEXUS's own
 * account with NEXUS's own rights: elevated, or not known to be ordinary, it is refused before anything starts.
 */
export function liveRightsRefusal(r: HostRights | undefined): string | null {
  if (r?.state === "not-elevated") return null;
  const found = r === undefined ? "whether NEXUS runs with ordinary rights was not determined" : r.state === "elevated" ? `NEXUS has administrator rights${level(r)}` : `whether NEXUS has administrator rights could not be determined (${r.reason})`;
  return `the provider's program would run with NEXUS's own rights, and ${found}: a live run needs ordinary rights. Start NEXUS with npm start, which takes them away.`;
}

/** The item of the setup screen's Security section. */
export function rightsSetupItem(r: HostRights): SetupItem {
  const label = "Running without administrator rights";
  if (r.state === "not-elevated") return { label, state: "ready", detail: `NEXUS is running without administrator rights${level(r)}, and so is what it starts. ${SAME_ACCOUNT}` };
  if (r.state === "unknown") return { label, state: "unverified", detail: `Whether NEXUS has administrator rights could not be determined: ${r.reason}.` };
  return {
    label, state: "unavailable",
    detail: `NEXUS is running with administrator rights${level(r)}: User Account Control is off, or it was started as administrator. ${WHO_ELSE} run with them too.`,
    action: "Start NEXUS with npm start or another of its npm scripts, which take these rights away for NEXUS and what it starts. An account without them, or User Account Control on and not \"as administrator\", does the same. NEXUS changes neither your account nor User Account Control; turning that on needs a restart.",
  };
}

/** The lines of the start-up output, in the columns of the launcher's other lines. */
export function rightsStartupLines(r: HostRights): string[] {
  const under = " ".repeat(17);
  if (r.state === "not-elevated") {
    const first = `Rights:          no administrator rights${level(r)}.`;
    if (r.administrators === undefined) return [first];
    return [first, `${under}Administrators group ${r.administrators === "absent" ? "not held" : "can only refuse"}; no administrator privilege. ${SAME_ACCOUNT}`];
  }
  if (r.state === "unknown") return [`WARNING:         whether NEXUS has administrator rights could not be determined: ${r.reason}.`];
  return [
    `WARNING:         NEXUS is running with administrator rights${level(r)}.`,
    `${under}${WHO_ELSE} run with them too.`,
    `${under}npm start takes them away. NEXUS changes neither your account nor User Account Control.`,
  ];
}
