/**
 * Which AI programs are on this computer (the first-run setup). It looks for files by name: in the places each program's
 * own installer uses, on the PATH, and in one folder the owner names. Nothing is started, nothing is read, no folder is
 * searched into and no disk is scanned. Finding a file says it is there and nothing more: whether NEXUS can use it is
 * `supported`, and whether it works is what discovery.ts asks the supported ones.
 */
import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { NexusError } from "../errors.ts";
import type { Local } from "../host/local-files.ts";

export interface Installed {
  id: string; name: string;
  /** NEXUS has an adapter for it. */
  supported: boolean;
  /** The file that was found, or null. */
  at: string | null;
}

type Env = Readonly<Record<string, string | undefined>>;
type Places = (get: (key: string) => string, path: string[]) => string[];
interface Known { id: string; name: string; supported: boolean; files: string[]; places: Places; /** The file's name says too little: in a named folder it counts only where the folder names the program. */ plainName?: RegExp }

const under = (base: string, ...parts: string[]): string[] => (base ? [join(base, ...parts)] : []);

const KNOWN: readonly Known[] = [
  { id: "claude-code", name: "Claude Code", supported: true, files: ["claude.exe"], places: (get, path) => [...path, ...under(get("userprofile"), ".local", "bin")] },
  { id: "codex", name: "OpenAI Codex", supported: true, files: ["codex.exe"],
    places: (get, path) => [...path, ...under(get("localappdata"), "Programs", "OpenAI", "Codex", "bin"), ...under(get("userprofile"), ".codex", "packages", "standalone", "current", "bin")] },
  { id: "ollama", name: "Ollama", supported: true, files: ["ollama.exe"], places: (get, path) => [...path, ...under(get("localappdata"), "Programs", "Ollama")] },
  { id: "lm-studio", name: "LM Studio", supported: false, files: ["LM Studio.exe", "lms.exe"],
    places: (get, path) => [...path, ...under(get("localappdata"), "Programs", "LM Studio"), ...under(get("localappdata"), "LM-Studio"), ...under(get("userprofile"), ".lmstudio", "bin")] },
  { id: "llama-cpp", name: "llama.cpp", supported: false, files: ["llama-server.exe", "llama-cli.exe"], places: (get, path) => [...path, ...under(get("localappdata"), "Microsoft", "WinGet", "Links")] },
  { id: "gpt4all", name: "GPT4All", supported: false, files: ["chat.exe"], plainName: /gpt4all/i,
    places: (get) => [...under(get("userprofile"), "gpt4all", "bin"), ...under(get("programfiles"), "gpt4all", "bin")] },
  { id: "gemini-cli", name: "Gemini CLI", supported: false, files: ["gemini.exe", "gemini.cmd"], places: (get, path) => [...path, ...under(get("appdata"), "npm")] },
  { id: "github-copilot", name: "GitHub Copilot CLI", supported: false, files: ["copilot.exe", "copilot.cmd"], places: (get, path) => [...path, ...under(get("appdata"), "npm")] },
];

const isFile = (file: string): boolean => { try { return statSync(file).isFile(); } catch { return false; } };

/**
 * A folder the owner names has to be a full path on a drive of this computer. A network share or mapped drive is refused
 * before it is touched: looking at one makes Windows contact that server and offer it the owner's account.
 */
function checkFolder(folder: string, local: Local): void {
  let there = false;
  if (isAbsolute(folder) && local(folder)) { try { there = statSync(folder).isDirectory(); } catch { /* not there */ } }
  if (!there) throw new NexusError("INVALID_INPUT", "give the full path of a folder on this computer, with its drive (C:\\...)");
}

/** `local` says which places are this computer's own (host/local-files.ts): nothing else is looked at. */
export function installedPrograms(env: Env, folder: string | null, local: Local): Installed[] {
  if (folder !== null) checkFolder(folder, local);
  const get = (key: string): string => Object.entries(env).find(([k]) => k.toLowerCase() === key)?.[1] ?? "";
  const path = get("path").split(delimiter).filter((d) => d !== "" && isAbsolute(d));
  return KNOWN.map(({ id, name, supported, files, places, plainName }) => {
    const own = folder !== null && (!plainName || plainName.test(folder)) ? [folder] : [];
    const at = [...own, ...places(get, path)].flatMap((dir) => files.map((f) => join(dir, f))).find((file) => local(file) && isFile(file)) ?? null;
    return { id, name, supported, at };
  });
}
