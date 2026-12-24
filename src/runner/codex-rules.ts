/**
 * Whether Codex's own command rules allow a NEXUS run to start (CI-F1). Its rules are loaded in a run, so that what the owner forbade stays forbidden.
 * The same files can also say "allow", and such a command runs outside the sandbox NEXUS chose for the role: as observed with the installed program, it
 * writes in the read-only sandbox. No option loads the one without the other. So a run starts only when every rule can be seen to be restrictive; what
 * cannot be told is refused. Rules inside the project are not loaded (the project is not trusted in a NEXUS run), so their presence is refused as well.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const TOKEN = /\s+|#[^\n]*|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|([A-Za-z_][A-Za-z0-9_]*)|([()\[\],=])|(.)/g;

/** True when the text is nothing but calls of the two rule functions, each with a literal decision of "forbidden" or "prompt". */
function onlyRestricts(text: string): boolean {
  const tokens: { kind: "string" | "name" | "mark"; text: string }[] = [];
  for (const m of text.matchAll(TOKEN)) {
    if (m[4] !== undefined) return false;
    if (m[1] !== undefined) tokens.push({ kind: "string", text: m[1] });
    else if (m[2] !== undefined) tokens.push({ kind: "name", text: m[2] });
    else if (m[3] !== undefined) tokens.push({ kind: "mark", text: m[3] });
  }
  let i = 0;
  while (i < tokens.length) {
    const rule = tokens[i++]!;
    if ((rule.text !== "prefix_rule" && rule.text !== "network_rule") || tokens[i++]?.text !== "(") return false;
    let depth = 1;
    let restricted = false;
    while (depth > 0) {
      const t = tokens[i++];
      if (!t) return false;
      if (t.text === "(") return false; // no call inside a rule: what it would give is not told by reading
      if (t.text === "[") depth++;
      else if (t.text === "]") depth--;
      else if (t.text === ")") { if (--depth !== 0) return false; }
      else if (depth === 1 && t.text === "decision") {
        const value = tokens[i + 1]?.text.slice(1, -1);
        if (tokens[i]?.text !== "=" || tokens[i + 1]?.kind !== "string" || (value !== "forbidden" && value !== "prompt") || ![",", ")"].includes(tokens[i + 2]?.text ?? "")) return false;
        restricted = true;
        i += 2;
      }
    }
    if (!restricted) return false;
  }
  return true;
}

const rulesIn = (folder: string): string[] => (existsSync(folder) ? readdirSync(folder).filter((n) => n.endsWith(".rules")).map((n) => join(folder, n)) : []);

/** The folders Codex would take project files from: the workspace, and above it up to the top of its repository when it is in one. */
function projectFolders(workspace: string): string[] {
  const up = [workspace];
  for (let at = workspace; !existsSync(join(at, ".git")); at = dirname(at)) {
    if (dirname(at) === at) return [workspace];
    up.push(dirname(at));
  }
  return up;
}

export function codexRulesProblem(env: Readonly<Record<string, string>>, workspaceRoot: string): string | null {
  // The program is given no CODEX_HOME, so it reads the folder in the profile it is given.
  const named = (name: string) => Object.entries(env).find(([k]) => k.toLowerCase() === name)?.[1];
  const home = named("userprofile") ?? named("home");
  if (!home) return "where Codex's own rules are kept cannot be told";
  const mine = join(home, ".codex", "rules");
  try {
    for (const file of rulesIn(mine)) {
      if (!onlyRestricts(readFileSync(file, "utf8"))) return `Codex's rules file ${file} holds a rule that is not plainly "forbidden" or "prompt". An "allow" rule runs a command outside the sandbox of the role, so no run is started. Remove the rule, or move the file, and run the step again`;
    }
    for (const at of projectFolders(resolve(workspaceRoot))) {
      const folder = join(at, ".codex", "rules");
      const own = resolve(folder) === resolve(mine) ? [] : rulesIn(folder);
      if (own.length > 0) return `the project holds Codex rules (${own[0]}), which are not applied in a NEXUS run: no run is started without them`;
    }
    return null;
  } catch { return "Codex's own rules could not be read, so no run is started"; }
}
