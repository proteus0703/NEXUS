/**
 * What an owner may delegate of a provider's permission prompts, and every check NEXUS makes of it (NXR-1, NXR-2). The owner gives an
 * assignment an envelope: exact commands the Architect listed in the approved plan, and kinds of work. Reading (the provider's own
 * reading tools, and plain read and search commands) and git inspection NEXUS decides by itself; npm scripts and node files the
 * Architect decides between runs. Nothing else is ever allowed by this, whoever asks.
 *
 * What it is not: containment. A script, a file or a test that an allowed command runs can do whatever the owner's account can, as the
 * pre-approved test commands already could. NEXUS judges the text of a command, never what running it will do.
 *
 * The folder a command runs in: relative paths are read against the project folder only where NEXUS had the provider's program return
 * there after every command (the adapter sets it for a delegated assignment's runs, `folderFixed`) and no provider settings file
 * NEXUS can read says otherwise. Where that cannot be relied on, nothing is delegated.
 *
 * An envelope holds only for the plan, requirements, provider configuration, workspace and disclosure it was given for, and only until
 * the owner takes it back or stops work. No command is stored as sent: a digest, and a redacted text for people and the Architect.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { getAssignment, type Assignment } from "./assignments.ts";
import { allRows, getRow, type Db } from "./db.ts";
import { digestOf } from "./digest.ts";
import { NexusError } from "./errors.ts";
import { redact } from "./redact.ts";
import { isInsideBoundary, isWithinAllowed, ProjectRegistry } from "./registry.ts";

export const COMMAND_FORMS = ["read", "git-read", "npm-script", "node-file", "verify"] as const;
export type CommandForm = (typeof COMMAND_FORMS)[number];
/** Code runs under these, so each request of them is the Architect's to judge; the others only look, and NEXUS decides them itself. */
export const JUDGED_FORMS: readonly CommandForm[] = ["npm-script", "node-file"];
export const FORM_NAMES: Record<CommandForm, string> = {
  "read": "reading and searching the project folder",
  "git-read": "git status, diff, log, show and ls-files",
  "npm-script": "npm run <a script of the project's package.json>",
  "node-file": "node <a file in the plan's paths>", verify: "verification by the Reviewer and the Architect (runs the plan's test commands)"
};

export const DELEGATION_DISCLOSURE = {
  title: "Delegated permissions",
  lines: [
    "NEXUS answers the provider's permission prompts for you, for this assignment only, within what is listed here.",
    "The commands listed from the plan run without asking. Reading and git inspection, where ticked, NEXUS allows by itself. For npm scripts and node files, the Architect decides between runs, and NEXUS checks each decision again against these limits. A request that is refused is also put to the Architect between runs, who may tell the Implementer how to go on within these limits. What the provider's own program refused stays refused.",
    "An allowed script, file or test runs as your Windows account and can do anything that account can. The Implementer can write or change the very files it then runs. NEXUS judges the text of a command, not its effects. Nothing confines it.",
    "Verification, where ticked: NEXUS lets the Reviewer's and the Architect's Claude Code run the plan's test commands, as your account and in no sandbox; running tests runs the code the Implementer wrote. Claude Code also runs its own read-only commands, and whatever your Claude Code settings allow, without asking NEXUS. NEXUS refuses every other command it is asked about.",
    "A review or assessment is not accepted where the project's files differ when it ends. A change put back before then, or one outside the folder, is not seen. Codex in these roles runs commands in its own read-only sandbox with or without this.",
    "git can start programs. NEXUS allows git inspection only where the project folder is itself a plain repository whose settings and files it knows to start nothing, and your user git settings name no program it knows of. It does not read Git's system-wide settings, and cannot foresee every way git may start a program.",
    "Files that commonly hold secrets are refused by their name when asked for directly. A search over a folder, git show, an allowed script, and the connection's own reading tools can still read them.",
    "Commands are kept and shown with what NEXUS recognises as secret hidden. It does not recognise every secret: keep secrets out of commands.",
    "In runs that start after you delegate, NEXUS has Claude Code return to the project folder after each command and reads paths from there. It delegates nothing where a Claude Code settings file says otherwise; it does not read policies kept in the Windows registry, and cannot observe the folder a command really ran in.",
    "Anything else is refused while you are away and put to you when the run has ended.",
    "This holds until you take it back, stop or pause work, or change the plan, the requirements, the provider or the project folder.",
    "Each Architect decision is a provider run: it counts against your run limits and may be charged.",
  ],
} as const;
export const delegationDisclosureDigest = (): string => digestOf(DELEGATION_DISCLOSURE);

/** `homes`: where the user's own git settings are looked for; without it only the repository's are judged. */
export interface Workspace { root: string; allowed: readonly string[]; homes?: readonly string[] }
/** Where settings of the owner's and of the computer's lie, for judging what a command would do. */
export interface Places { homes: readonly string[]; managed: string }
export function placesOf(env: Record<string, string | undefined>): Places {
  const homes = [...new Set([env.USERPROFILE, env.HOME].filter((v): v is string => v !== undefined && v !== ""))];
  // With no home folder the user's settings cannot be checked, and nothing is delegated.
  return { homes, managed: join(env.ProgramFiles || "C:\\Program Files", "ClaudeCode") };
}
export type Classified = { form: CommandForm; also?: CommandForm; script?: { text: string; digest: string } } | { form: null; why: string };

const PLAIN = /^[A-Za-z0-9_@+=:,./-]+( [A-Za-z0-9_@+=:,./-]+)*$/;
const relative = (p: string): boolean => !/^([A-Za-z]:|\/|-)/.test(p) && !p.split("/").includes("..");
const no = (why: string): Classified => ({ form: null, why });
const GIT_FLAGS = new Set(["--stat", "--name-only", "--name-status", "--oneline", "--short", "--porcelain", "--no-color", "--cached", "--staged", "-n"]);
const GIT_READS = ["status", "diff", "log", "show", "ls-files"];
/** Files that commonly hold secrets are not read on a delegation, whoever asks; the owner can still be asked. */
const SENSITIVE = /(^|[\\/])(\.git|\.ssh|\.aws|\.env(\.[^\\/]*)?|\.npmrc|\.netrc|id_(rsa|ed25519|ecdsa)[^\\/]*|[^\\/]*\.(pem|key|pfx|p12)|[^\\/]*(credential|secret)[^\\/]*|auth\.(db|json))([\\/]|$)/i;

/** Windows gives these names to devices wherever they appear, with any ending: reading one may wait for ever. */
const DEVICE = /(^|[\\/])(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)[ ]*([.:][^\\/]*)?([\\/]|$)/i;

/** Whether a path, as a reading tool or command would take it, stays in the workspace and names nothing that holds secrets. */
function readable(root: string, path: string): boolean {
  if (!isInsideBoundary(root, path) || SENSITIVE.test(path) || DEVICE.test(path)) return false;
  const whole = resolve(root, path);
  if (!existsSync(whole)) return true;
  try { const kind = statSync(whole); if (!kind.isFile() && !kind.isDirectory()) return false; const real = realpathSync(whole); return isInsideBoundary(realpathSync(root), real) && !SENSITIVE.test(real.slice(realpathSync(root).length)); }
  catch { return false; }
}

/** A git configuration as [section, key, value], or null where any line is not plainly understood. */
function gitConfig(text: string): Array<[string, string, string]> | null {
  const out: Array<[string, string, string]> = [];
  let section = "";
  for (let line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    line = line.trim();
    if (line.endsWith("\\")) return null;
    const head = /^\[\s*([A-Za-z0-9-]+)(?:\.[A-Za-z0-9.-]+)?(?:\s+"(?:[^"\\]|\\.)*")?\s*\]\s*(.*)$/.exec(line);
    if (head) { section = head[1]!.toLowerCase(); line = head[2]!; }
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (!pair || section === "") return null;
    out.push([section, pair[1]!.toLowerCase(), pair[2] ?? "true"]);
  }
  return out;
}
/** A repository's own settings are the Implementer's to write, so only these are taken: none of them names anything to start. */
const INERT: Record<string, readonly string[]> = {
  core: ["repositoryformatversion", "filemode", "bare", "logallrefupdates", "symlinks", "ignorecase", "precomposeunicode", "autocrlf", "eol", "safecrlf", "longpaths", "hidedotfiles", "quotepath", "protecthfs", "protectntfs", "fscache"],
  remote: ["url", "fetch", "pushurl", "tagopt", "prune"], branch: ["remote", "merge", "rebase", "vscode-merge-base", "gh-merge-base"],
  user: ["name", "email"], pull: ["rebase", "ff"], push: ["default", "autosetupremote"], init: ["defaultbranch"], gc: ["auto"],
};
/** The user's own settings hold much that is theirs: what is refused there is what would start something while looking. */
const userStarts = ([section, name, value]: [string, string, string]): boolean => section === "include" || section === "includeif" || section === "pretty"
  || (section === "core" && (name === "hookspath" || name === "attributesfile" || (name === "fsmonitor" && !/^(true|false)?$/i.test(value))))
  || (section === "diff" && name === "external") || (section === "log" && name === "showsignature" && !/^(false|no|off|0)$/i.test(value)) || (section === "format" && name === "pretty");
const DRIVER = /^(?!\s*#).*(\s)(filter|diff|merge)=/m;
const read = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);
const MOST_ENTRIES = 20_000;

/** Why git may not be taken as only looking here, or null. */
function gitUnsafe(ws: Workspace): string | null {
  const dot = join(ws.root, ".git");
  try {
    // git looks upward for a repository where this one is missing or broken, and that one's settings were never read.
    if (!existsSync(dot) || !statSync(dot).isDirectory() || !existsSync(join(dot, "objects")) || !/^(ref: refs\/|[0-9a-f]{40})/.test(read(join(dot, "HEAD")) ?? "")) return "the project folder is not itself a plain git repository";
    if (["commondir", "config.worktree", "modules", "hooks/post-index-change"].some((f) => existsSync(join(dot, f)))) return "the repository has parts NEXUS does not judge";
    const own = gitConfig(read(join(dot, "config")) ?? "");
    if (!own || !own.every(([section, name]) => Object.hasOwn(INERT, section) && INERT[section]!.includes(name))) return "the repository's settings are not all ones NEXUS knows to start nothing";
    for (const home of ws.homes ?? []) {
      for (const file of [join(home, ".gitconfig"), join(home, ".config", "git", "config")]) {
        const text = read(file);
        const theirs = text === null ? [] : gitConfig(text);
        if (!theirs || theirs.some(userStarts)) return "your user git settings name, or may name, a program git would start";
      }
      if (DRIVER.test(read(join(home, ".config", "git", "attributes")) ?? "")) return "your user git attributes name a filter or driver";
    }
    if (DRIVER.test(read(join(dot, "info", "attributes")) ?? "")) return "the repository's attributes name a filter or driver";
    const folders = [ws.root];
    let seen = 0;
    while (folders.length > 0) {
      const folder = folders.pop()!;
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const name = entry.name.toLowerCase();
        if (++seen > MOST_ENTRIES) return "the project folder is too large to be checked";
        if (name === ".git") { if (folder === ws.root) continue; return "there is another repository inside the project folder"; }
        if (name === ".gitmodules") return "the repository has submodules";
        if (name === ".gitattributes" && DRIVER.test(readFileSync(join(folder, entry.name), "utf8"))) return "the repository's attributes name a filter or driver";
        if (entry.isDirectory()) folders.push(join(folder, entry.name));
      }
    }
    return null;
  } catch { return "the repository could not be checked"; }
}

function classifyGit(args: string[], ws: Workspace): Classified {
  if (!GIT_READS.includes(args[0] ?? "")) return no("only git status, diff, log, show and ls-files are delegated");
  const bad = args.slice(1).find((a) => !(GIT_FLAGS.has(a) || /^-\d{1,4}$/.test(a) || relative(a)));
  if (bad !== undefined) return no(`the git argument ${bad.slice(0, 60)} is not delegated`);
  const unsafe = gitUnsafe(ws);
  return unsafe === null ? { form: "git-read" } : no(unsafe);
}

/**
 * A pipeline of words as bash would take them, or null. Quoted text is taken only where the shell reads it literally; every other
 * character with a meaning to the shell (globs, redirections, variables, substitutions, separators) makes it null.
 */
function pipeline(command: string): string[][] | null {
  const token = / +|\||(?:[A-Za-z0-9_@+=:,./-]+|'[^'\n\r]*'|"[^"$`\\!\n\r]*")+/y;
  const out: string[][] = [[]];
  let at = 0;
  while (at < command.length) {
    token.lastIndex = at;
    const found = token.exec(command);
    if (!found) return null;
    at = token.lastIndex;
    const t = found[0];
    if (t === "|") out.push([]);
    else if (t[0] !== " ") out.at(-1)!.push(t.replace(/'([^']*)'|"([^"]*)"/g, (_m, a: string | undefined, b: string | undefined) => a ?? b ?? ""));
  }
  return out.every((words) => words.length > 0) ? out : null;
}

/** Each program's options that only choose what is shown. `takes`: options followed by a number. */
const READERS: Record<string, { flags: RegExp; takes?: RegExp }> = {
  ls: { flags: /^-[1aAlhrtSR]+$/ }, cat: { flags: /^-n$/ }, pwd: { flags: /^$/ }, wc: { flags: /^-[lwcm]+$/ },
  head: { flags: /^-\d+$/, takes: /^-[nc]$/ }, tail: { flags: /^-\d+$/, takes: /^-[nc]$/ },
  grep: { flags: /^-[nilcwxEFHhovsq]+$/, takes: /^-[ABCm]$/ }, sort: { flags: /^-[rnuf]+$/ }, uniq: { flags: /^-[cdui]+$/ },
};
function classifyRead(command: string, ws: Workspace): Classified {
  const stages = pipeline(command);
  if (!stages) return no("it is not a plain read command: redirections, variables, globs and several commands are not delegated");
  let git = false;
  for (const [stage, [program = "", ...args]] of stages.entries()) {
    if (program === "git") {
      const c = args[0] === "ls-files" ? classifyGit(args, ws) : no("only git ls-files is delegated in a pipeline");
      if (c.form === null) return c;
      git = true;
      continue;
    }
    const reader = Object.hasOwn(READERS, program) ? READERS[program]! : null;
    if (!reader) return no("this program is not delegated");
    const operands: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (!a.startsWith("-")) operands.push(a);
      else if (reader.takes?.test(a) && /^\d+$/.test(args[i + 1] ?? "")) i++;
      else if (!reader.flags.test(a)) return no(`the option ${a.slice(0, 40)} of ${program} is not delegated`);
    }
    // A second file of uniq is where it writes. The first word of grep is what it looks for, not a file.
    if ((program === "uniq" || program === "pwd") && operands.length > 0) return no(`${program} takes no file here`);
    const paths = program === "grep" ? operands.slice(1) : operands;
    if (program === "grep" && operands.length === 0) return no("grep needs what to look for");
    // With no file the first program of a pipeline reads its standard input, and nothing is there to end it.
    if (stage === 0 && program !== "ls" && program !== "pwd" && paths.length === 0) return no(`${program} is given no file to read`);
    if (!paths.every((path) => relative(path) && readable(ws.root, path))) return no("a path leaves the project folder or names a file that may hold secrets");
  }
  return git ? { form: "git-read", also: "read" } : { form: "read" };
}

export function classify(command: string, ws: Workspace): Classified {
  if (command.length > 500) return no("it is too long to judge");
  const first = command.split(" ")[0]!;
  if (Object.hasOwn(READERS, first) || (first === "git" && command.includes("|"))) return classifyRead(command, ws);
  if (!PLAIN.test(command)) return no("it is not one plain command: quotes, pipes, redirections, variables and several commands are not delegated");
  const [program, ...args] = command.split(" ");
  if (program === "git") return classifyGit(args, ws);
  if (program === "npm") {
    const name = args.length === 1 && args[0] === "test" ? "test" : args.length === 2 && args[0] === "run" && /^[A-Za-z0-9_][A-Za-z0-9:_.-]*$/.test(args[1]!) ? args[1]! : null;
    if (name === null) return no("only npm run <script>, with nothing after it, is delegated");
    let scripts: Record<string, unknown> = {};
    try { scripts = (JSON.parse(readFileSync(join(ws.root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {}; } catch { /* no script */ }
    const run = [`pre${name}`, name, `post${name}`].map((n) => (Object.hasOwn(scripts, n) ? scripts[n] : null));
    if (typeof run[1] !== "string") return no(`package.json has no script ${name.slice(0, 60)}`);
    return { form: "npm-script", script: { text: run.filter((s) => typeof s === "string").join(" && "), digest: digestOf(run) } };
  }
  if (program === "node") {
    const flag = args[0] === "--check" || args[0] === "--test";
    const [file, ...rest] = flag ? args.slice(1) : args;
    if (file === undefined || !relative(file) || !/\.(js|mjs|cjs|ts)$/.test(file)) return no("only node <a script file>, --check or --test are delegated");
    if (flag && rest.length > 0) return no("--check and --test take one file here");
    if (rest.some((a) => !(a.startsWith("--") ? !a.includes("..") : relative(a)))) return no("an argument leaves the workspace");
    if (!isWithinAllowed(ws.root, ws.allowed, file) || !existsSync(join(ws.root, file))) return no("the file is not in the plan's paths");
    try { if (!isInsideBoundary(realpathSync(ws.root), realpathSync(join(ws.root, file)))) return no("the file leads out of the workspace"); }
    catch { return no("the file could not be resolved"); }
    return { form: "node-file" };
  }
  return no("this program is not delegated");
}

const SECRET_NAME = /(token|secret|passw|pwd|api[_-]?key|access[_-]?key|auth|credential|cookie)/i;
const SHOWN = 300;
/** A command as it may be kept and shown. Whatever could carry a secret is hidden; `masked` says that the text is not the whole command. */
export function redactCommand(command: string): { text: string; masked: boolean } {
  let masked = false;
  const hide = (s = "…"): string => { masked = true; return s; };
  // Programs whose -p (attached or following) is a password.
  const client = /^(mysql|mysqldump|mariadb|sshpass)\b/.test(command);
  let after = false;
  // What a login is given, however its program spells it.
  const login = /\blogin\b/.test(command);
  // Whatever is written into another command may be what it reads a secret from.
  const piped = command.replace(/\b(echo|printf)\b[^|;&]*(?=\|(?!\|))/g, (_m, name: string) => `${name} ${hide()} `).replace(/<<<\s*(?:"[^"]*"|'[^']*'|\S+)/g, () => `<<< ${hide()}`);
  const words = piped.replace(/(["'])(?:\\.|(?!\1)[^\\])*(\1|$)/g, () => hide()).split(" ").map((word) => {
    if (after) { after = false; return hide(); }
    if ((/^--?[A-Za-z-]+$/.test(word) && SECRET_NAME.test(word)) || word === "-u" || word === "--user" || ((client || login) && word === "-p")) {
      // `git log -u` and the like take nothing after them: only a value that looks like a login is hidden for -u.
      after = !(word === "-u" && !/\bcurl|wget\b/.test(command));
      return word;
    }
    if ((client || login) && /^-p./.test(word)) return `-p${hide()}`;
    if (/:\/\/[^/@]+@/.test(word)) return word.replace(/:\/\/[^/@]+@/, () => hide("://…@"));
    if (/:\/\/[^ ]*[?#]/.test(word)) return word.replace(/([?&#][^=&#]*=)[^&#]+/g, (_m, name: string) => `${name}${hide()}`);
    const pair = /^([^=]+)=(.+)$/.exec(word);
    if (pair && SECRET_NAME.test(pair[1]!)) return `${pair[1]}=${hide()}`;
    // A long run of letters and digits with nothing path-like about it is more likely a key than a name.
    if (word.length >= 24 && !/[/.\\]/.test(word) && /\d/.test(word) && /[A-Za-z]/.test(word)) return hide();
    return word;
  });
  let text = words.join(" ");
  const cleaned = redact(text);
  if (cleaned !== text) text = hide(cleaned);
  if (text.length > SHOWN) text = hide(`${text.slice(0, SHOWN)}…`);
  return { text, masked };
}

export interface DelegatedCommand { digest: string; text: string; scriptDigest: string | null; script: string | null }
export interface Verifiers { reviewer: string | null; architect: string | null }
/** Each role's provider configuration as it is now; null where it has no provider connection. */
export type Configurations = Verifiers & { implementer: string | null };
export interface Grant { digest: string; by: "architect" | "owner"; scriptDigest: string | null; at: string }
export interface Delegation {
  id: string; plan: string; snapshot: string; configuration: string; workspace: string; stops: string; disclosure: string;
  classes: CommandForm[]; commands: DelegatedCommand[]; grants: Grant[]; declined: string[]; by: string; at: string;
  /** Where verification was delegated: the Reviewer's and Architect's provider configurations it was delegated for. */
  verifiers?: Verifiers;
}

const key = (p: string, a: string): string => `delegation:${p}/${a}`;
const meta = (db: Db, k: string): string | undefined => getRow<{ value: string }>(db, "SELECT value FROM meta WHERE key=?", k)?.value;
const put = (db: Db, k: string, v: unknown): void => { db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(k, JSON.stringify(v)); };
/** The counters every stop, pause and change of provider moves (engine.ts, STOPS_KEY). */
const stops = (db: Db, projectId: string): string => `${meta(db, "stop_generation") ?? 0}:${meta(db, `stop_generation:${projectId}`) ?? 0}`;

export function workspaceOfAssignment(db: Db, a: Assignment): Workspace {
  return { root: new ProjectRegistry(db).requireProject(a.projectId).workspaceRoot, allowed: a.plan?.workspace.allowedPaths ?? [] };
}

/** The envelope as it was saved, whether or not it still holds. */
export function savedDelegation(db: Db, projectId: string, assignmentId: string): Delegation | null {
  const v = meta(db, key(projectId, assignmentId));
  return v === undefined ? null : (JSON.parse(v) as Delegation);
}

/** The envelope if it holds now. Without `configuration`, the provider's is not judged. */
export function currentDelegation(db: Db, projectId: string, assignmentId: string, configuration?: string): Delegation | null {
  const d = savedDelegation(db, projectId, assignmentId);
  const a = d && getAssignment(db, projectId, assignmentId);
  if (!d || !a?.plan) return null;
  const holds = d.plan === digestOf(a.plan) && d.snapshot === a.snapshotDigest && d.stops === stops(db, projectId) && d.disclosure === delegationDisclosureDigest()
    && d.workspace === workspaceOfAssignment(db, a).root && (configuration === undefined || d.configuration === configuration);
  return holds ? d : null;
}

/** Whether a listed verification command could ever run: its file or script is there, or the plan lets the Implementer write it. */
function couldVerify(command: string, ws: Workspace): boolean {
  const file = /^node --test (\S+)$/.exec(command)?.[1];
  if (file !== undefined) return verificationCommands([{ command }], ws).length > 0 && (existsSync(join(ws.root, file)) || isWithinAllowed(ws.root, ws.allowed, file));
  if (!/^npm (test|run [A-Za-z0-9_][A-Za-z0-9:_.-]*)$/.test(command)) return false;
  return verificationCommands([{ command }], ws).length > 0 || isWithinAllowed(ws.root, ws.allowed, "package.json");
}

/** Everything the plan lists as a command that could be delegated: what the Implementer is expected to need, and what verifies the work. */
export function planCommands(plan: { capabilities?: Array<{ command: string }>; verification?: Array<{ command: string }> }, ws: Workspace): Array<{ command: string }> {
  return [...new Map([...(plan.capabilities ?? []), ...(plan.verification ?? []).filter((c) => couldVerify(c.command, ws))].map((c) => [c.command, c])).values()];
}

/** Of the commands the plan lists for verification, those NEXUS knows as running the work's tests and nothing else: they are run as written. */
export function verificationCommands(listed: ReadonlyArray<{ command: string }>, ws: Workspace): string[] {
  return listed.map((c) => c.command).filter((command) => {
    const file = /^node --test ((?![-/]|[A-Za-z]:)(?!\S*\.\.)[A-Za-z0-9_./\\-]+\.(?:js|mjs|cjs|ts))$/.exec(command)?.[1];
    if (file !== undefined) return readable(ws.root, file);
    return /^npm (test|run [A-Za-z0-9_][A-Za-z0-9:_.-]*)$/.test(command) && classify(command, ws).form === "npm-script";
  });
}

/**
 * The envelope if it holds verification now: given for the Implementer's, the Reviewer's and the Architect's provider configurations, and
 * none of the three has changed since.
 */
export function verificationDelegation(db: Db, projectId: string, assignmentId: string, now: Configurations): Delegation | null {
  if (now.implementer === null) return null;
  const d = currentDelegation(db, projectId, assignmentId, now.implementer);
  return d?.verifiers && d.classes.includes("verify") && d.verifiers.reviewer === now.reviewer && d.verifiers.architect === now.architect ? d : null;
}

/**
 * Whether a Reviewer's or an Architect's request is one of the delegated verification commands. Nothing else of theirs is ever delegated, and
 * what is not one of them is not put to the owner either. `configuration` is that of the connection the asking run was started with.
 */
export function decideVerification(db: Db, o: { projectId: string; assignmentId: string; role: "reviewer" | "architect"; configuration: string; configurations: Configurations; places: Places; tool: string; input: Record<string, unknown> }): boolean {
  const d = verificationDelegation(db, o.projectId, o.assignmentId, o.configurations);
  const a = d && getAssignment(db, o.projectId, o.assignmentId);
  if (!d || !a?.plan || o.configurations[o.role] !== o.configuration) return false;
  const ws = workspaceOfAssignment(db, a);
  if (o.tool !== "Bash" || typeof o.input.command !== "string" || Object.keys(o.input).some((k) => !["command", "description", "timeout"].includes(k))) return false;
  return !movesFolder(ws.root, o.places) && verificationCommands(a.plan.verification ?? [], ws).includes(o.input.command);
}

/** The plan's commands a delegation would cover, with what each script runs, as the owner is shown them before delegating. */
export function delegable(capabilities: readonly { command: string }[], ws: Workspace): DelegatedCommand[] {
  return capabilities.flatMap(({ command }): DelegatedCommand[] => {
    const c = classify(command, ws);
    // A script or file the work has still to write is listed all the same: it is judged when it is there.
    const later = c.form === null && PLAIN.test(command) && (/^npm (test|run [A-Za-z0-9_][A-Za-z0-9:_.-]*)$/.test(command) || /^node (--check |--test )?(?![-/]|[A-Za-z]:)(?!\S*\.\.)\S+\.(js|mjs|cjs|ts)$/.test(command));
    const shown = redactCommand(command);
    const script = c.form !== null ? c.script : undefined;
    return (c.form !== null || later) && !shown.masked ? [{ digest: digestOf(command), text: shown.text, scriptDigest: script?.digest ?? null, script: script ? redactCommand(script.text).text : null }] : [];
  });
}

export interface GrantInput { projectId: string; assignmentId: string; configuration: string; classes: readonly unknown[]; disclosure: unknown; by: string; at: string; verifiers?: Verifiers }
/** Called for the signed-in owner only (ui/actions.ts): this is what widens what may run. */
export function grantDelegation(db: Db, o: GrantInput): Delegation {
  if (o.disclosure !== delegationDisclosureDigest()) throw new NexusError("INVALID_INPUT", "read the current delegation disclosure and accept it as shown");
  if (!o.classes.every((c): c is CommandForm => (COMMAND_FORMS as readonly unknown[]).includes(c))) throw new NexusError("INVALID_INPUT", `a delegated form is one of ${COMMAND_FORMS.join(", ")}`);
  const a = getAssignment(db, o.projectId, o.assignmentId);
  if (!a?.plan) throw new NexusError("INVALID_INPUT", "there is no plan to delegate within yet");
  const ws = workspaceOfAssignment(db, a);
  const commands = delegable(planCommands(a.plan, ws), ws);
  const d: Delegation = {
    id: randomBytes(8).toString("hex"), plan: digestOf(a.plan), snapshot: a.snapshotDigest, configuration: o.configuration, workspace: ws.root, stops: stops(db, o.projectId), disclosure: delegationDisclosureDigest(),
    classes: [...new Set(o.classes as CommandForm[])], commands, grants: [], declined: [], by: o.by, at: o.at,
    ...(o.classes.includes("verify") && o.verifiers ? { verifiers: o.verifiers } : {}),
  };
  put(db, key(o.projectId, o.assignmentId), d);
  return d;
}

export function revokeDelegation(db: Db, projectId: string, assignmentId: string): void {
  db.prepare("DELETE FROM meta WHERE key=?").run(key(projectId, assignmentId));
}

/**
 * A provider or its configuration changed for a role of a project (V-2). What was delegated while it was as before ends now and for good:
 * setting it back revives nothing, the owner delegates again. The Implementer's ends the whole delegation; the Reviewer's or the Architect's
 * ends the verification they were part of.
 */
export function endDelegations(db: Db, projectId: string, role: "implementer" | "reviewer" | "architect"): void {
  const prefix = key(projectId, "");
  for (const { key: k } of allRows<{ key: string }>(db, "SELECT key FROM meta WHERE substr(key,1,?)=?", prefix.length, prefix)) {
    const assignmentId = k.slice(prefix.length);
    const d = savedDelegation(db, projectId, assignmentId);
    if (!d) continue;
    const { verifiers: _verifiers, ...rest } = d;
    const classes = d.classes.filter((c) => c !== "verify");
    if (role === "implementer") revokeDelegation(db, projectId, assignmentId);
    else if (classes.length === d.classes.length) continue;
    else if (classes.length === 0) revokeDelegation(db, projectId, assignmentId);
    else put(db, k, { ...rest, classes });
  }
}

/**
 * What the question now open puts to the owner: each command once, those left to them and those the Architect refused. Only Bash
 * commands NEXUS can show whole can be allowed by name. A question that was answered takes its commands with it.
 */
export function offeredToOwner(db: Db, projectId: string, assignmentId: string): PermissionRecord[] {
  const a = getAssignment(db, projectId, assignmentId);
  if (!a || a.state !== "BLOCKED" || a.retryState !== "INDEPENDENT_REVIEW" || currentDelegation(db, projectId, assignmentId) === null) return [];
  const open = getRow<{ id: string }>(db, "SELECT id FROM approval_requests WHERE project_id=? AND assignment_id=? AND status='pending' AND requested_decision='retry_step'", projectId, assignmentId);
  if (!open) return [];
  const offered = permissions(db, projectId, assignmentId).filter((r) => r.escalation === open.id && r.tool === "Bash" && !r.masked && r.scope !== "provider" && (r.disposition === "ESCALATED" || r.disposition === "ARCHITECT_REFUSED"));
  return [...new Map(offered.map((r) => [r.digest, r])).values()];
}

/** What a decision between runs, or the owner, adds to an envelope that holds. */
export function addToDelegation(db: Db, projectId: string, assignmentId: string, add: { grants?: Grant[]; declined?: string[] }): void {
  const d = currentDelegation(db, projectId, assignmentId);
  if (!d) throw new NexusError("INVALID_INPUT", "no delegation holds for this assignment now");
  put(db, key(projectId, assignmentId), { ...d, grants: [...d.grants, ...(add.grants ?? [])], declined: [...new Set([...d.declined, ...(add.declined ?? [])])] });
}

export type Ruling =
  /** Nothing is delegated here now. */
  | { kind: "none" }
  | { kind: "allow"; basis: "approved-command" | "delegated-read" | "architect" | "owner" }
  /** Within a delegated form: the Architect may allow it between runs. */
  | { kind: "judge"; form: CommandForm; script?: string; scriptDigest: string | null }
  /** Only the owner may allow it. */
  | { kind: "outside"; why: string; script?: string; scriptDigest?: string | null }
  | { kind: "declined" };

/** The provider's own reading tools, and the inputs of theirs that NEXUS knows. */
const READING_TOOLS: Record<string, readonly string[]> = {
  Read: ["file_path", "offset", "limit", "pages"], LS: ["path", "ignore"], Glob: ["pattern", "path"],
  Grep: ["pattern", "path", "glob", "output_mode", "-i", "-n", "-o", "-A", "-B", "-C", "context", "head_limit", "offset", "type", "multiline"],
};
const FOLDER_VARIABLE = "CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR";
/**
 * Whether a Claude Code settings file NEXUS can find would replace the value the run is started with, or cannot be read: the user's,
 * the project's, and the computer's managed ones. A settings `env` entry wins over what the program inherited.
 */
export function movesFolder(root: string, places: Places): boolean {
  if (places.homes.length === 0) return true;
  try {
    const dropIns = join(places.managed, "managed-settings.d");
    const files = [
      ...places.homes.flatMap((home) => [join(home, ".claude", "settings.json"), join(home, ".claude", "remote-settings.json")]),
      join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json"), join(places.managed, "managed-settings.json"),
      ...(existsSync(dropIns) ? readdirSync(dropIns).filter((n) => n.toLowerCase().endsWith(".json")).map((n) => join(dropIns, n)) : []),
    ];
    return files.some((file) => {
      if (!existsSync(file)) return false;
      const value = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as { env?: Record<string, unknown> } | null;
      const set = value?.env?.[FOLDER_VARIABLE];
      // Also where it is nested somewhere NEXUS does not know: named at all and not plainly "1" is not established.
      return set === undefined ? JSON.stringify(value).includes(FOLDER_VARIABLE) : set !== "1";
    });
  } catch { return true; }
}

export function decide(db: Db, o: { projectId: string; assignmentId: string; configuration: string; folderFixed: boolean; places: Places; tool: string; input: Record<string, unknown> }): Ruling {
  const d = currentDelegation(db, o.projectId, o.assignmentId, o.configuration);
  if (!d) return { kind: "none" };
  const ws = { ...workspaceOfAssignment(db, getAssignment(db, o.projectId, o.assignmentId)!), homes: o.places.homes };
  if (!o.folderFixed || movesFolder(ws.root, o.places)) return { kind: "outside", why: "the folder it would be carried out in is not established" };
  const known = Object.hasOwn(READING_TOOLS, o.tool) ? READING_TOOLS[o.tool]! : o.tool === "Bash" && typeof o.input.command === "string" ? ["command", "description", "timeout"] : null;
  if (!known) return { kind: "outside", why: "only reading tools and Bash commands are delegated" };
  const extra = Object.keys(o.input).filter((k) => !known.includes(k));
  if (extra.length > 0) return { kind: "outside", why: `the request also asks for ${extra.join(", ").slice(0, 80)}` };

  if (o.tool !== "Bash") {
    const paths = [o.input.file_path, o.input.path].filter((v) => v !== undefined);
    const patterns = [o.tool === "Glob" ? o.input.pattern : undefined, o.input.glob].filter((v) => v !== undefined);
    if (!d.classes.includes("read")) return { kind: "outside", why: `${FORM_NAMES.read} was not delegated` };
    const ok = (o.tool !== "Read" || paths.length > 0) && paths.every((v) => typeof v === "string" && readable(ws.root, v))
      && patterns.every((v) => typeof v === "string" && relative(v) && !SENSITIVE.test(v));
    return ok ? { kind: "allow", basis: "delegated-read" } : { kind: "outside", why: "it reaches outside the project folder or a file that may hold secrets" };
  }

  const command = o.input.command as string;
  const digest = digestOf(command);
  const c = classify(command, ws);
  const script = c.form !== null && c.script ? c.script : undefined;
  const scriptDigest = script?.digest ?? null;
  const seen = script ? { script: redactCommand(script.text).text } : {};
  // What the owner allowed by name may be of no form; its script, where it has one, must still be the one that was allowed.
  const granted = d.grants.find((g) => g.digest === digest && g.scriptDigest === scriptDigest && (g.by === "owner" || c.form !== null));
  if (granted) return { kind: "allow", basis: granted.by };
  if (d.declined.includes(digest)) return { kind: "declined" };
  if (c.form === null) return { kind: "outside", why: c.why };
  const needs = [c.form, ...(c.also ? [c.also] : [])];
  const listed = d.commands.find((x) => x.digest === digest);
  if (listed && listed.scriptDigest === scriptDigest && (c.form !== "npm-script" || listed.scriptDigest !== null)) return { kind: "allow", basis: "approved-command" };
  if (listed && listed.scriptDigest !== null) return { kind: "outside", why: "the script has changed since you approved the command", scriptDigest, ...seen };
  const missing = listed ? undefined : needs.find((n) => !d.classes.includes(n));
  if (missing) return { kind: "outside", why: `${FORM_NAMES[missing]} was not delegated`, scriptDigest, ...seen };
  return JUDGED_FORMS.includes(c.form) ? { kind: "judge", form: c.form, scriptDigest, ...seen } : { kind: "allow", basis: "delegated-read" };
}

export type Disposition = "ALLOWED" | "REFUSED" | "WAITING" | "ARCHITECT_ALLOWED" | "ARCHITECT_REFUSED" | "ESCALATED";
/** One permission request as the owner and the Architect may read it. */
export interface PermissionRecord {
  runId: string; seq: number; at: string; tool: string; command: string; masked: boolean; digest: string;
  /** `provider`: the provider's own program refused it. Nobody here can allow that. */
  scope: "architect" | "owner" | "provider"; script: string | null; scriptDigest: string | null; disposition: Disposition; why: string;
  /** The envelope it was asked under, the candidate whose decision left it for the owner, and the request that put it to them. */
  envelope?: string; candidate?: string; escalation?: string;
}
const prefix = (p: string, a: string): string => `permreq:${p}/${a}/`;
export function recordPermission(db: Db, projectId: string, assignmentId: string, r: PermissionRecord): void {
  const envelope = r.envelope ?? savedDelegation(db, projectId, assignmentId)?.id;
  put(db, `${prefix(projectId, assignmentId)}${r.runId}:${String(r.seq).padStart(4, "0")}`, envelope === undefined ? r : { ...r, envelope });
}
export function projectPermissions(db: Db, projectId: string): Map<string, PermissionRecord[]> {
  const from = `permreq:${projectId}/`;
  const found = new Map<string, PermissionRecord[]>();
  for (const row of allRows<{ key: string; value: string }>(db, "SELECT key, value FROM meta WHERE key>=? AND key<? ORDER BY rowid", from, `${from}\uffff`)) {
    const id = row.key.slice(from.length, row.key.indexOf("/", from.length));
    (found.get(id) ?? found.set(id, []).get(id)!).push(JSON.parse(row.value) as PermissionRecord);
  }
  return found;
}
export function permissions(db: Db, projectId: string, assignmentId: string): PermissionRecord[] {
  const from = prefix(projectId, assignmentId);
  return allRows<{ value: string }>(db, "SELECT value FROM meta WHERE key>=? AND key<? ORDER BY rowid", from, `${from}￿`).map((r) => JSON.parse(r.value) as PermissionRecord);
}
