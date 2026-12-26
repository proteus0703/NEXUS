/**
 * Contracts of the local execution layer (NEXUS-05). Types and constants only.
 *
 * Selecting a provider or model grants nothing. An agent run reaches files, processes or a browser only through an
 * ExecutionSession, which NEXUS opens for one run of one role in one project, with the permissions below.
 */
import type { Role } from "../agents.ts";

export type { Role };

/** Who a process, session or record belongs to. */
export interface Owner { projectId: string; assignmentId: string; runId: string; role: Role }

export type WorkspaceAccess = "none" | "read" | "write";
/** none: nothing runs. verify: tests, servers and read-only git on a snapshot. develop: also scripts and git changes. */
export type TerminalAccess = "none" | "verify" | "develop";
export interface RolePermissions { workspace: WorkspaceAccess; terminal: TerminalAccess; browser: boolean }

/** The most a role can ever have. Project settings may only take away from this, never add. */
export const ROLE_CEILING: Readonly<Record<Role, RolePermissions>> = Object.freeze({
  architect: Object.freeze({ workspace: "read", terminal: "none", browser: false }),
  implementer: Object.freeze({ workspace: "write", terminal: "develop", browser: true }),
  reviewer: Object.freeze({ workspace: "read", terminal: "verify", browser: true }),
});

/** Git operations NEXUS performs itself, on a git directory the agent's processes cannot reach. */
export type GitOp =
  | { op: "status" } | { op: "diff" } | { op: "log" } | { op: "branch-list" } | { op: "worktree-list" }
  | { op: "init" } | { op: "commit"; message: string } | { op: "branch-create"; name: string } | { op: "switch"; name: string }
  | { op: "worktree-add"; name: string; branch: string } | { op: "worktree-remove"; name: string };

export const GIT_READ_OPS: ReadonlyArray<GitOp["op"]> = ["status", "diff", "log", "branch-list", "worktree-list"];

/** There is no free-form shell. Every process is one of these, started without a shell and inside the Node permission model. */
export type Command =
  | { tool: "node-test"; files?: string[] }
  | { tool: "node-script"; script: string; args?: string[] };
export interface ServerCommand { script: string; args?: string[] }

export type CommandOutcome = "succeeded" | "failed" | "timeout" | "cancelled";
export interface CommandResult {
  outcome: CommandOutcome; exitCode: number | null; stdout: string; stderr: string; truncated: boolean; durationMs: number;
}
export interface ServerHandle {
  /** Origin the server announced on stdout, for example http://127.0.0.1:53211 */
  origin: string;
  stop(): Promise<void>;
}

export type EvidenceKind = "screenshot" | "console" | "network" | "command" | "diff" | "note";
export interface EvidenceItem {
  id: string; kind: EvidenceKind; label: string;
  /** Path relative to the execution root. */
  file: string; sha256: string; bytes: number; createdAt: string;
}

/** `from` marks NEXUS's own notices about the browser; a line without it came from a page or from Chrome's own log. */
export interface ConsoleEntry { level: "log" | "info" | "warning" | "error" | "debug"; text: string; at: string; from?: "nexus" }
export interface NetworkEntry { method: string; url: string; status: number | null; blocked: boolean; failure?: string; at: string }
export interface TabInfo { id: string; url: string; title: string; active: boolean }

export interface BrowserSession {
  readonly version: string;
  /** What the operating system holds this browser to, when it does. */
  readonly caps?: { memoryMb: number; cpuPercent: number; processes: number };
  goto(url: string): Promise<void>;
  click(selector: string): Promise<void>;
  /** Focuses the element, replaces its value and fires the input events a person typing would. */
  type(selector: string, text: string): Promise<void>;
  press(key: "Enter" | "Tab" | "Escape"): Promise<void>;
  /** textContent of the first match, or null when nothing matches. */
  text(selector: string): Promise<string | null>;
  waitFor(selector: string, opts?: { text?: string; timeoutMs?: number }): Promise<void>;
  setViewport(width: number, height: number): Promise<void>;
  screenshot(label: string): Promise<EvidenceItem>;
  newTab(url?: string): Promise<string>;
  selectTab(id: string): Promise<void>;
  closeTab(id: string): Promise<void>;
  tabs(): Promise<TabInfo[]>;
  console(): ConsoleEntry[];
  network(): NetworkEntry[];
  /** Writes the console and network logs as evidence. */
  saveLogs(label: string): Promise<EvidenceItem[]>;
  close(): Promise<void>;
}

export interface BrowserLaunchOptions {
  /** The fingerprint of the files as they are now, recorded with each screenshot. */
  candidate?: () => string | Promise<string>;
  owner: Owner;
  /** A new, empty directory inside the execution root; deleted when the session closes. Never a personal profile. */
  profileDir: string;
  evidenceDir: string;
  /** Evidence file paths are reported relative to this. */
  executionRoot: string;
  /** Where the profile is when it is not inside the execution root: a selected project's storage folder. */
  profileRoot?: string;
  headless: boolean;
  /** Origins the browser may load. Read at every request, so a server started later is covered. */
  allowedOrigins: () => readonly string[];
  /** Asked before each connection to one of them: false when the run's server may no longer be what listens there. */
  confirmOrigin?: (origin: string) => Promise<boolean>;
  signal?: AbortSignal;
}
export type BrowserLauncher = (opts: BrowserLaunchOptions) => Promise<BrowserSession>;

/** What one run may do. Every method checks permission and records refusals; after close() everything is refused. */
export interface ExecutionSession {
  readonly owner: Owner;
  readonly permissions: RolePermissions;
  /** The directory the run sees: the project workspace, or for a reviewer a snapshot of it. */
  readonly root: string;
  /** sha256 of the content of `root` as it is now, read in one piece: NEXUS does nothing else until it is done. */
  digest(): string;
  /** The same, read off the event loop. */
  digestAsync(): Promise<string>;
  listFiles(): string[];
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  deleteFile(path: string): void;
  run(command: Command): Promise<CommandResult>;
  startServer(command: ServerCommand): Promise<ServerHandle>;
  git(op: GitOp): Promise<CommandResult>;
  /** `wait`: where the limit on browsers leaves none, wait for one rather than refuse; a run already holding one is refused. */
  openBrowser(opts?: { headless?: boolean; wait?: boolean }): Promise<BrowserSession>;
  evidence(): EvidenceItem[];
  /** Stops every process and browser of this run and removes its temporary files. Safe to call twice. */
  close(): Promise<void>;
}

/** Codes of the NexusError thrown by the execution layer. */
export type ExecutionErrorCode =
  | "PERMISSION_DENIED" | "PATH_REFUSED" | "WORKSPACE_REFUSED" | "COMMAND_REFUSED" | "LIMIT_REACHED"
  | "SESSION_CLOSED" | "EXECUTION_CANCELLED" | "BROWSER_FAILED" | "SERVER_FAILED" | "ORIGIN_REFUSED" | "ISOLATION_UNAVAILABLE";
