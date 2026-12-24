/**
 * What the publication scanner looks for that only this computer knows: the owner's git identities, the account, the
 * computer's name and facts, and the folders of the private repository. Read when the builder runs; kept nowhere.
 * git is run through NEXUS's one process module, without a shell.
 */
import { realpathSync } from "node:fs";
import { cpus, homedir, hostname, networkInterfaces, release, userInfo } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { findGit } from "../../src/execution/discovery.ts";
import { baseEnv, ProcessSupervisor } from "../../src/execution/process.ts";
import type { GitIdentity, MachineFacts } from "./scan.ts";

const MAX_OUTPUT = 16 * 1024 * 1024;
const TIME_LIMIT_MS = 60_000;
const NOWHERE = process.platform === "win32" ? "NUL" : "/dev/null";

/** The output of one git command in `cwd`. `accept`: exit codes beside 0 that mean "nothing to say". */
export async function git(cwd: string, args: string[], options: { home?: string; accept?: number[] } = {}): Promise<string> {
  const executable = findGit();
  if (executable === null) throw new Error("git was not found on this computer");
  const run = new ProcessSupervisor().start({
    executable, args: ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${NOWHERE}`, "-c", "core.quotePath=false", ...args],
    cwd, env: baseEnv(options.home ?? homedir()), owner: { projectId: "nexus-tools", assignmentId: "publication", runId: "git", role: "implementer" },
    kind: "tool", timeoutMs: TIME_LIMIT_MS, maxOutputBytes: MAX_OUTPUT,
  });
  const done = await run.done;
  if (done.outcome === "exited" && options.accept?.includes(done.exitCode ?? -1)) return "";
  if (done.outcome !== "exited" || done.exitCode !== 0 || done.truncated) {
    throw new Error(`git ${args[0] ?? ""} failed (${done.outcome}, exit ${done.exitCode}): ${done.stderr.trim().slice(0, 300)}`);
  }
  return done.stdout;
}

/** user.name and user.email of each level of git's settings, each level as one identity. */
async function identities(repo: string, home: string): Promise<GitIdentity[]> {
  const found: GitIdentity[] = [];
  for (const scope of ["--system", "--global", "--local", "--worktree"]) {
    // 1: nothing set there; 128: there is no such file.
    const listed = await git(repo, ["config", scope, "--includes", "-z", "--get-regexp", "^user\\.(name|email)$"], { home, accept: [1, 128] });
    const identity: GitIdentity = { name: "", email: "" };
    for (const entry of listed.split("\0")) {
      const at = entry.indexOf("\n");
      if (at < 0) continue;
      const key = entry.slice(0, at), value = entry.slice(at + 1);
      if (key === "user.name") identity.name = value;
      else if (key === "user.email") identity.email = value;
    }
    if (identity.name || identity.email) found.push(identity);
  }
  return found;
}

export interface RepositoryFolders { checkout: string; main: string; gitDir: string; worktrees: string[] }

export async function repositoryFolders(repo: string, home: string = homedir()): Promise<RepositoryFolders> {
  let said: string;
  try { said = await git(repo, ["rev-parse", "--show-toplevel", "--git-common-dir"], { home }); }
  catch (e) { throw new Error(`${repo} is not a git repository: ${(e as Error).message}`); }
  const [top = "", common = ""] = said.split("\n");
  // git looks upwards: a folder inside some other checkout is not the repository that was meant.
  if (realpathSync.native(resolve(top)) !== realpathSync.native(resolve(repo))) throw new Error(`${repo} is not a git repository: it is not the top folder of a checkout`);
  const gitDir = resolve(repo, common);
  const listed = await git(repo, ["worktree", "list", "--porcelain"], { home });
  const worktrees = listed.split("\n").flatMap((line) => (line.startsWith("worktree ") ? [resolve(line.slice("worktree ".length))] : []));
  return { checkout: resolve(top), main: basename(gitDir) === ".git" ? dirname(gitDir) : gitDir, gitDir, worktrees };
}

/** A folder with at least two names below its drive or root says something; `C:\dev` or `/home` does not. */
const telling = (path: string): boolean => path.split(/[\\/]+/).filter((part) => part !== "" && !/^[A-Za-z]:$/.test(part)).length >= 2;

export async function gatherFacts(repo: string, options: { home?: string; denied?: string[] } = {}): Promise<MachineFacts> {
  const home = options.home ?? homedir();
  const folders = await repositoryFolders(repo, home);
  const holder = dirname(folders.main);
  const addresses = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((a) => !a.internal).flatMap((a) => [a.address, a.mac]));
  return {
    gitIdentities: await identities(repo, home),
    userName: userInfo().username,
    homeDir: home,
    hostName: hostname(),
    privateRoots: [...new Set([folders.checkout, folders.main, ...(telling(holder) ? [holder] : [])])],
    osRelease: release(),
    cpuModel: cpus()[0]?.model.trim() ?? "",
    addresses: [...new Set(addresses.filter((a) => a !== "00:00:00:00:00:00"))],
    denied: (options.denied ?? []).map((word) => word.trim()).filter((word) => word !== ""),
  };
}
