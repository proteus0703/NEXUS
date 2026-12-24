/**
 * The guided setup report (NEXUS-06, N22; NEXUS-07, Stream H). Read-only: it says what was detected and what to do, and
 * installs nothing. Only a capability that was actually checked is `ready`. Anything else says what is missing and why
 * (`detail`), what the owner can do (`action`) and what still works without it (`usable`).
 */
import { credentialReadiness } from "../auth/readiness.ts";
import { rightsSetupItem, type HostRights } from "../host/elevation.ts";
import type { FolderAccess } from "../host/folder-access.ts";
import type { BackendReport } from "../isolation/types.ts";

export type SetupState = "ready" | "unavailable" | "blocked" | "unverified" | "approval-required" | "not-built" | "simulated";
export interface SetupItem { label: string; state: SetupState; detail: string; action?: string; usable?: string }
export interface SetupSection { id: string; title: string; items: SetupItem[] }
export interface SetupReport { mode: "demonstration" | "operational"; sections: SetupSection[] }

/** One role of the team a new project gets, in the catalogue's words. */
export interface SetupRole { role: string; model: string; provider: string; effort: string | null; note: string | null }

export interface SetupInputs {
  mode: "demonstration" | "operational";
  nodeVersion: string;
  /** Version strings from a real check, or null when the program was not found. */
  git: string | null;
  /** The browser that would be started, and whether its files were checked. It was not started. */
  browser: { name: string; version: string; managed: boolean; integrity?: "as installed" | "differs" | "not checked" } | null;
  /** Why there is no browser to start, when there is none. */
  browserWhy?: string;
  execution: { workspaceRoot: string } | null;
  backends: BackendReport[];
  /** `ready` comes from the provider readiness model, never from this module. */
  providers: { name: string; ready: boolean; detail: string }[];
  /** Provider connections are on. With operational mode this is the application as it is used: real providers only, nothing simulated. */
  providersOn?: boolean;
  auth: { registered: boolean; credentialStore: string | null } | null;
  limits: { memoryMb: number; processes: number; cpuPercent: number; durationMs: number; diskMb: number; projects: number } | null;
  /** Each of these is absent when it was not looked at. */
  rights?: HostRights;
  folders?: FolderAccess;
  database?: string;
  team?: SetupRole[];
}

/** What to do and what still works: asked of every item that is not ready. */
type Missing = [action: string, usable: string];
const item = (label: string, state: SetupState, detail: string, missing?: Missing): SetupItem =>
  ({ label, state, detail, ...(missing ? { action: missing[0], usable: missing[1] } : {}) });

/** The first Node.js 24 release carrying every security fix known on 2026-12-20 (finding R16). */
const NODE_24_MINOR = 24;
/** Names of other accounts shown before the rest are only counted. */
const NAMES_SHOWN = 8;

function nodeItem(version: string): SetupItem {
  const [major, minor] = version.split(".").map(Number) as [number, number];
  if (!(major >= 24)) return item("Node.js", "unavailable", `${version}. NEXUS needs Node.js 24.`,
    ["Install Node.js 24.24.0 or a newer 24.x release, then start NEXUS again.", "Nothing is known to work on this version."]);
  if (major > 24) return item("Node.js", "unverified", `${version}. NEXUS was developed and tested on Node.js 24 only.`,
    ["Use the newest 24.x release.", "It may work; nothing has checked it."]);
  if (minor < NODE_24_MINOR) return item("Node.js", "unverified", `${version}. Later releases carry security fixes (24.24.0 as of 2026-12-19), some of them in the permission model NEXUS relies on.`,
    ["Give NEXUS its own copy of the current release (docs/install.md says how), or install the newest Node.js 24.x release, then start NEXUS again.", "NEXUS runs as it is, but what holds agent programs in is weaker than on a current release."]);
  return item("Node.js", "ready", version);
}

function backendState(b: BackendReport): SetupState {
  if (b.state === "ready") return b.verified ? "ready" : "unverified";
  if (b.state === "designed") return "not-built";
  return b.state === "approval-required" ? "approval-required" : "unavailable";
}

const BACKEND_USABLE = "The other backends, and every part of NEXUS that runs no live AI agent.";
const BACKEND_ACTION: Partial<Record<SetupState, string>> = {
  unverified: "Nothing to do here: its guarantees have not been tried on this computer, so do not rely on them.",
  "not-built": "Nothing: it is not built yet.",
  "approval-required": "Only you can approve it, by following its activation procedure. NEXUS makes no such change on its own.",
  unavailable: "Put right what is described above, then start NEXUS again.",
};

function browserItem(i: SetupInputs): SetupItem {
  const b = i.browser;
  if (!b) return item("Browser", "unavailable", i.browserWhy ? `No browser can be started: ${i.browserWhy}.` : "No supported browser was found.",
    ["Put a browser in NEXUS's browser folder with tools/browser.ts (the install guide says how), or name one with NEXUS_BROWSER_PATH, then start NEXUS again.",
      "Everything except the browser check. With local execution on, a step that NEXUS's built-in implementer or reviewer would do in a project's workspace waits and is not started until a browser is set up."]);
  if (b.integrity === "as installed") return item(b.name, "ready", `Version ${b.version}, in NEXUS's browser folder. Its files match the record of their installation; it has not been started by this screen.`);
  const whose = b.managed ? "the browser you configured" : "the installed Google Chrome, started with a temporary profile";
  return item(b.name, "unverified", `Version ${b.version}, ${whose}. Its files were not checked and it has not been started.`,
    ["Nothing is required. For files NEXUS can check, put a browser in its browser folder with tools/browser.ts.", "Local execution, the browser check included, if this browser starts."]);
}

function folderItem(folders: FolderAccess | undefined): SetupItem {
  const label = "Who can change NEXUS's files";
  if (folders?.state === "private") return item(label, "ready", "NEXUS's folder, its src folder and its data folder: only your account, SYSTEM and Administrators may change them. The folders inside them were not read one by one.");
  const careful = "NEXUS works. Until you know otherwise, treat other accounts on this computer as able to change what it runs.";
  if (folders?.state === "shared") {
    const more = folders.others.length - NAMES_SHOWN;
    const names = `${folders.others.slice(0, NAMES_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
    return item(label, "unavailable", `Other accounts can change NEXUS's files: ${names}. What they put there runs with your rights when NEXUS next starts.`,
      ["Move NEXUS's folder inside your user profile, or restrict it to your account, SYSTEM and Administrators. NEXUS changes no permission.",
        "NEXUS works, but it is only as safe as those accounts."]);
  }
  return item(label, "unverified", folders ? `Who can change NEXUS's files could not be determined: ${folders.reason}.` : "Not looked at.",
    ["Check the permissions of NEXUS's folder yourself: it should be writable by your account, SYSTEM and Administrators only.", careful]);
}

function rightsItem(rights: HostRights | undefined): SetupItem {
  const found = rightsSetupItem(rights ?? { state: "unknown", integrity: null, reason: "it was not looked at" });
  if (found.state === "ready") return found;
  return {
    ...found,
    action: found.action ?? "Check how NEXUS was started: not \"as administrator\", and preferably with User Account Control on.",
    usable: "NEXUS works. Assume that what it starts without a restricting backend can do whatever you can, and run nothing you do not trust.",
  };
}

function credentialItem(i: SetupInputs): SetupItem {
  if (i.mode === "operational" && i.providersOn) {
    return item("Credential storage", "ready", "NEXUS keeps no provider credential. Each provider's own program holds your sign-in to it, and NEXUS never sees it. Enter no keys here.");
  }
  const usable = "Everything simulated: no feature today needs a credential. Enter no real keys.";
  if (i.auth?.credentialStore) return item("Credential storage", "unverified", `${i.auth.credentialStore}. Tested with invented values only.`, ["Nothing to do.", usable]);
  // Nothing records yet that a confined program was refused the stored credentials, so none is claimed.
  const { missing } = credentialReadiness({ backends: i.backends, credentialDenial: null });
  return item("Credential storage", "blocked", `No provider credential can be kept. Missing: ${missing.join("; ")}.`,
    ["Nothing you can do unblocks this today: NEXUS does not yet test that a confined program is refused the stored credentials.", usable]);
}

function teamItem(team: SetupRole[] | undefined): SetupItem {
  const usable = "Scripted agents in every role.";
  if (!team?.length) return item("Default team", "unverified", "Not looked at.", ["See Team presets.", usable]);
  const roles = team.map((r) => `${r.role}: ${r.model} (${r.provider})${r.effort ? `, ${r.effort.toLowerCase()} effort` : ""}.${r.note ? ` ${r.note}` : ""}`);
  return item("Default team", "simulated", `${roles.join(" ")} These name what each role would use: every agent is a fixed script, so none is called and nothing is billed.`,
    ["Keep it, or pick a preset when you create a project (Team presets).", usable]);
}

export function buildSetupReport(i: SetupInputs): SetupReport {
  const demonstration = i.mode === "demonstration";
  const registered = !demonstration && i.auth?.registered === true;
  const unregistered = !demonstration && !registered;
  // The application as it is used: the owner signed in and provider connections are on. Nothing here is simulated, and nothing says it is.
  const product = !demonstration && i.providersOn === true;
  const startWith = demonstration ? "npm run ui:execution" : "npm start";

  const environment = [
    nodeItem(i.nodeVersion),
    demonstration
      ? item("Demonstration mode", "simulated", "A stand-in owner and scripted agents, with their own data folder. Nothing here authorises real work.",
        ["For your own password and separate records, stop NEXUS and start it with: npm start", "Everything can be tried safely."])
      : item("Operational mode", "ready", product || i.providers.length
        ? "Real owner sign-in and a separate data folder. A role calls an AI model only through the provider and model that you chose for it on its own panel and gave your consent to. A role with no connection is Not configured: it runs nothing, and NEXUS asks you to configure it."
        : "Real owner sign-in and a separate data folder. Provider connections are off in this start, so no role can work and no AI model is called. Start NEXUS with: npm start"),
  ];

  const components = [
    i.git ? item("Git", "ready", i.git) : item("Git", "unavailable", "Not found. Without it, workspaces have no history or branches.",
      ["Install Git, then start NEXUS again.", product ? "Projects, requirements, approvals and provider runs. Only history in workspaces is missing." : "Projects, requirements, approvals and scripted runs. Only history in workspaces is missing."]),
    i.database ? item("Records database", "ready", i.database) : item("Records database", "unverified", "Not looked at.",
      ["Nothing, unless NEXUS reports a database error when it starts.", "The rest of this guide."]),
  ];

  const workspace = [i.execution
    ? item("Workspace folder", "ready", "NEXUS creates one folder per project inside its own data folder. Choose it when you create a project, or later in the project's settings: a new folder, or one already in NEXUS's execution folder.")
    : item("Workspace folder", "unavailable", "Local execution is switched off, so no folder is created and nothing is run on this computer.",
      [`To use workspaces, stop NEXUS and start it with: ${startWith}`, "Projects, requirements, teams, approvals and scripted agents that write nothing to disk."])];

  const security = [
    demonstration
      ? item("Owner sign-in", "simulated", "Demonstration mode uses a synthetic owner. Do not use it for real work.",
        ["For your own password, stop NEXUS and start it with: npm start", "The whole demonstration. Its approvals authorise nothing real."])
      : registered
        ? item("Owner sign-in", "ready", "An owner is registered on this computer.")
        : item("Owner sign-in", "unavailable", "No owner is registered yet.",
          ["Register the owner with the key the launcher prints: the page asks for it first.", "This guide. Everything that changes NEXUS waits for an owner."]),
    credentialItem(i),
    rightsItem(i.rights),
    folderItem(i.folders),
    item("Network access", "ready", "NEXUS listens on this computer only."),
  ];

  const providers = product && i.providers.length === 0
    ? [item("Provider connections", "unavailable", "You have no provider connection yet, so no role can work.",
      ["Press the configuration button on each role's panel: choose its provider, model and reasoning effort, save, and give your consent.", "Projects, requirements and assignments can be prepared. Nothing runs until a role is configured."])]
    : i.providers.length
    ? i.providers.map((p) => item(p.name, p.ready ? "ready" : "unavailable", p.detail, p.ready ? undefined : ["Open Providers to see what is missing.", "Roles whose provider is ready."]))
    : [item("AI providers", "simulated", "Every agent is a fixed script. No provider is connected and no model is called.",
      ["Nothing to do: live AI is not switched on.", "Projects, teams, approvals and evidence, with scripted agents."])];

  const isolation = i.backends.map((b) => {
    const state = backendState(b);
    return item(b.name, state, b.detail, state === "ready" ? undefined : [BACKEND_ACTION[state] ?? "Nothing to do here.", BACKEND_USABLE]);
  });
  if (!i.execution && i.backends.length === 0) isolation.push(item("Isolation backends", "unavailable", "Not looked at: local execution is switched off, so nothing is run on this computer.",
    [`To see them, stop NEXUS and start it with: ${startWith}`, "Everything simulated."]));
  // A live agent needs both its files and its network confined by the operating system, verified on this computer.
  const live = i.backends.find((b) => b.state === "ready" && b.verified && b.enforces.filesystem === "os" && b.enforces.network === "os");
  isolation.push(live
    ? item("Isolation for live AI agents", "ready", `${live.name} confines files and network.`)
    : product
      ? item("Isolation for provider programs", "unavailable", "No verified backend on this computer confines both files and network at the operating-system level. A provider's program therefore runs as the vendor's own unmodified program, under its own permission rules (Standard Mode): NEXUS records what it reports and does not confine it. You read this and accept it when you give your consent to a connection.",
        ["No setting switches this on: it needs a backend that does both, verified on this computer.", "Provider runs in Standard Mode, with your consent."])
      : item("Isolation for live AI agents", "unavailable", "No verified backend on this computer confines both files and network at the operating-system level. Live agents stay switched off.",
        ["No setting switches this on: it needs a backend that does both, verified on this computer.", "Scripted agents, approvals and evidence, and local execution of NEXUS's own fixed scripts."]));

  const l = i.limits;
  const limits = [l
    ? item("Execution limits", "ready", `${l.memoryMb} MB memory, ${l.processes} processes, ${l.cpuPercent}% processor, ${Math.round(l.durationMs / 1000)} s per command, ${l.diskMb} MB disk, ${l.projects} projects at once. Change them under Limits. Which of these the operating system enforces is shown under Execution isolation.`)
    : item("Execution limits", "unavailable", "Local execution is switched off.",
      [`To set them, stop NEXUS and start it with: ${startWith}`, "The simulation's own limits (agents at once, runs, budget units), under Limits."])];

  const approvalUsable = "The whole workflow can be tried, with scripted agents.";
  const project = [unregistered
    ? item("Your first project", "unavailable", "No owner is registered, so no project can be created yet.", ["Register the owner first.", "This guide."])
    : registered
      ? item("Your first project", "ready", product
        ? "Choose New project and give it a name, its requirements (one per line) and a workspace. Configure each role from its panel. Then choose New assignment, say what it requires, and Start assignment."
        : "Choose New project and give it a name and its requirements (one per line). Then choose New assignment, and Start assignment to set the agents to work.")
      : item("Your first project", "simulated", "Choose New project and give it a name and its requirements (one per line). Then choose New assignment, and Start assignment. In demonstration mode the project is synthetic.",
        ["Choose New project.", approvalUsable])];

  const approvals = [
    product ? item("How work is checked", "ready", "The Architect assesses the requirements and plans the work, you approve the plan, the Implementer builds, an independent Reviewer examines the result, the Architect assesses it again, and you accept or reject it. Each role works through its own provider connection. What each run did, used and was asked is kept under Provider runs and in the evidence package.")
    : item("How work is checked", "simulated", `The architect assesses the requirements and plans the work, you approve the plan, the implementer builds, an independent reviewer examines the result, the architect assesses it again, and you accept or reject it. ${i.execution ? "Tests and the browser check really run on what the scripted agents write, and are kept as evidence." : "Every result is scripted: nothing is run."}`,
      ["Read an assignment's evidence before you accept it.", approvalUsable]),
    unregistered
      ? item("Your approval", "unavailable", "No owner is registered, so nothing can be approved.", ["Register the owner first.", "This guide."])
      : registered
        ? item("Your approval", "ready", "NEXUS asks you at each decision, and nothing is accepted without you. Final acceptance is confirmed in two steps and asks for your password again. Waiting decisions are under Approvals.")
        : item("Your approval", "simulated", "NEXUS asks you at each decision and before anything is accepted. Here the owner is a stand-in, so an approval authorises nothing real.",
          ["For approvals under your own name, stop NEXUS and start it with: npm start", approvalUsable]),
  ];

  const sections: [string, string, SetupItem[]][] = [["environment", "Environment", environment], ["components", "Components", components],
    ["workspace", "Workspace registration", workspace], ["security", "Owner and security", security], ["providers", "Providers", providers],
    ["browser", "Browser", [browserItem(i)]], ["isolation", "Execution isolation", isolation], ["limits", "Resource limits", limits],
    ["team", "Team", [product ? item("Roles", "ready", "Each project has an Architect, an Implementer and a Reviewer. Each works through the provider and model you choose from its own panel, and they can differ. A role with none shows Not configured and runs nothing.") : teamItem(i.team)]], ["project", "First project", project], ["approvals", "Approval and verification", approvals]];
  return { mode: i.mode, sections: sections.map(([id, title, items]) => ({ id, title, items })) };
}
