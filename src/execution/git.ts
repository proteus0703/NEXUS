/**
 * The git operations NEXUS performs for a run. The repository lives outside the workspace and is always named with
 * --git-dir and --work-tree, so git never discovers one by looking upwards. The work tree git sees is a private copy of
 * the workspace that no program of the run can write, inspected after it was made: a program still running cannot slip a
 * repository, with configuration of its own, between the inspection and git. Every name is validated here; nothing the
 * agent gives can be read as an option.
 */
import { join } from "node:path";
import { NexusError } from "../errors.ts";
import { isDeviceName } from "./paths.ts";
import { baseEnv } from "./process.ts";
import type { GitOp } from "./types.ts";

export interface GitFolders {
  gitDir: string;
  workTree: string;
  /** Where the project's extra worktrees are created. */
  worktrees: string;
  /** Git's home and an always empty folder; no agent process can write either. */
  home: string;
  empty: string;
  /** Git may not look above this for anything. */
  ceiling: string;
}

const refuse = (why: string): never => { throw new NexusError("COMMAND_REFUSED", `git operation refused: ${why}`); };

function branch(name: unknown): string {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) || /\.\.|\/\/|[./]$/.test(name) || name === "HEAD"
    || name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock") || isDeviceName(part))) {
    return refuse(`${JSON.stringify(name)} is not an accepted branch name`);
  }
  return name;
}

function worktree(folders: GitFolders, name: unknown): string {
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name) || name === "HEAD" || isDeviceName(name)) {
    return refuse(`${JSON.stringify(name)} is not an accepted worktree name`);
  }
  return join(folders.worktrees, name);
}

/** The git command lines of one operation, run in order until one fails. */
export function gitSteps(op: GitOp, folders: GitFolders): string[][] {
  switch (op?.op) {
    case "status": return [["status", "--porcelain=v1", "--branch", "--untracked-files=all", "--ignore-submodules=all"]];
    case "diff": return [["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all", "HEAD", "--"]];
    case "log": return [["log", "--no-decorate", "--no-color", "--format=%H%x09%an <%ae>%x09%aI%x09%s", "-n", "100"]];
    case "branch-list": return [["branch", "--list", "--no-color"]];
    case "worktree-list": return [["worktree", "list", "--porcelain"]];
    case "init": return [["init", "--initial-branch=main", `--template=${folders.empty}`]];
    case "commit": {
      const message: unknown = op.message;
      if (typeof message !== "string" || message.trim() === "" || message.length > 10_000 || message.includes("\0")) return refuse("a commit needs a message");
      return [["add", "-A", "--", "."], ["commit", "--no-verify", "--no-gpg-sign", "-m", message]];
    }
    case "branch-create": return [["branch", branch(op.name)]];
    case "switch": return [["switch", "--no-guess", branch(op.name)]];
    case "worktree-add": return [["worktree", "add", worktree(folders, op.name), branch(op.branch)]];
    case "worktree-remove": return [["worktree", "remove", worktree(folders, op.name)]];
    default: return refuse("there is no such operation");
  }
}

const NOWHERE = process.platform === "win32" ? "NUL" : "/dev/null";

/** Settings given on the command line override the repository's own: nothing configurable may run a program or reach out. */
const settings = (folders: GitFolders): string[] => [
  `core.hooksPath=${folders.empty}`, "core.fsmonitor=false", "core.pager=cat", `core.attributesFile=${NOWHERE}`, `core.excludesFile=${NOWHERE}`,
  "core.autocrlf=false", "core.symlinks=false", "core.longpaths=true", "core.protectNTFS=true", "core.protectHFS=true",
  "user.name=NEXUS Local", "user.email=nexus-local@invalid", "commit.gpgsign=false", "tag.gpgsign=false", "credential.helper=",
  "gc.auto=0", "maintenance.auto=false", "protocol.allow=never", "submodule.recurse=false",
  // A nested repository has its own configuration; git is never to look inside one.
  "diff.ignoreSubmodules=all",
].flatMap((s) => ["-c", s]);

/** The arguments before the step: the neutralising settings, then which repository. */
export function gitArgs(folders: GitFolders, step: string[]): string[] {
  return [...settings(folders), `--git-dir=${folders.gitDir}`, `--work-tree=${folders.workTree}`, ...step];
}

/** A complete environment: no system or global configuration, no prompt, no transport. */
export function gitEnv(folders: GitFolders, readOnly: boolean): Record<string, string> {
  return {
    ...baseEnv(folders.home),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: NOWHERE, GIT_CONFIG_GLOBAL: NOWHERE, GIT_ATTR_NOSYSTEM: "1", XDG_CONFIG_HOME: folders.home,
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "none", GIT_CEILING_DIRECTORIES: folders.ceiling, GIT_PAGER: "cat", LC_ALL: "C",
    // A read must not refresh the index on the way.
    ...(readOnly ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
  };
}
