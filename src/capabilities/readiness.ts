/**
 * What an agent can do (NEXUS-05). Pure: the facts come in, a status and a list of capabilities come out.
 *
 * Provider, connection, authentication method, model and effort (src/workspace) say which mind is asked. Execution
 * adapter, environment, tools, workspace permission and browser permission say what it may touch. The two are separate:
 * nothing about a model grants access to files, programs or a browser.
 */
import { ROLE_CEILING, type Role, type RolePermissions } from "../execution/types.ts";

export type Status = "Simulated" | "Connected" | "Ready" | "Restricted" | "Unsupported" | "Configuration required" | "Running" | "Interrupted";

export interface AdapterDef {
  id: string; name: string;
  /** local: NEXUS can drive it now. blocked: an integration exists but may not be used. none: nothing is implemented. */
  integration: "local" | "simulation" | "blocked" | "none";
  note: string;
}
export const ADAPTERS: readonly AdapterDef[] = [
  { id: "simulated", name: "Simulation only", integration: "simulation", note: "No tools. Output is built from the request." },
  { id: "fixture", name: "Deterministic local fixture", integration: "local", note: "Real local tools, driven by a fixed script. No model." },
  { id: "claude-code", name: "Claude Code", integration: "blocked", note: "Not chosen here: it runs through a provider connection that you make and consent to (under Providers, in operational mode), as the vendor's own program. Run live in the owner's supervised qualifications." },
  { id: "codex-cli", name: "OpenAI Codex CLI", integration: "none", note: "Not chosen here: it runs through a provider connection (under Providers, in operational mode). Built from the vendor's documentation and tested offline; not yet run on a real installation." },
  { id: "antigravity-cli", name: "Google Antigravity CLI", integration: "none", note: "No integration is implemented." },
  { id: "copilot-cli", name: "GitHub Copilot CLI", integration: "none", note: "No integration is implemented." },
  { id: "ollama", name: "Ollama (local models)", integration: "none", note: "Not chosen here: it runs through a provider connection (under Providers, in operational mode), with NEXUS's file tools. Built from Ollama's documentation and tested offline; not yet run on a real installation." },
  { id: "openai-compatible", name: "OpenAI-compatible endpoint", integration: "none", note: "No integration is implemented." },
];

export interface EnvironmentDef { id: string; name: string; verified: boolean; note: string }
export const ENVIRONMENTS: readonly EnvironmentDef[] = [
  { id: "windows-native", name: "Windows (this computer)", verified: true, note: "Where local execution has been tested." },
  { id: "wsl2", name: "WSL2", verified: false, note: "Not used: nothing has been run or verified inside a distribution." },
];

export interface Capability { id: "read" | "write" | "terminal" | "browser" | "git"; label: string; available: boolean; why: string }
export interface Facts { permissionModel: boolean; chrome: boolean; git: boolean }
export interface ReadinessInput {
  role: Role; adapterId: string; environmentId: string; workspaceRegistered: boolean; permissions: RolePermissions;
  executionEnabled: boolean; running: boolean; interrupted: boolean; facts: Facts;
}
/**
 * How far a choice reaches (NEXUS-08). Simulation: nothing acts on this computer. Readiness: it is configured and nothing
 * runs with it. Verification: real local tools run, to check NEXUS itself. Activation, a real model at work, does not
 * exist in this version, and every list of guarantees says so.
 */
export type Stage = "Simulation" | "Readiness" | "Verification" | "Activation";
export interface Readiness { status: Status; reason: string; capabilities: Capability[]; stage: Stage; guarantees: string[] }

const LABELS: Record<Capability["id"], string> = { read: "Read files", write: "Change files", terminal: "Run programs", browser: "Use a browser", git: "Use git" };
const ORDER: Capability["id"][] = ["read", "write", "terminal", "browser", "git"];

const NOT_ACTIVATED = "Activation: none. No real model can be called in this version.";
const none = (status: Status, reason: string): Readiness => {
  const simulated = status === "Simulated";
  return {
    status, reason, capabilities: ORDER.map((id) => ({ id, label: LABELS[id], available: false, why: reason })),
    stage: simulated ? "Simulation" : "Readiness",
    guarantees: simulated
      ? ["No model is called: the reply is built from the request.", "No file, program or browser of this computer is used for this role.", "NEXUS applies the step's time limit and halt to it.", NOT_ACTIVATED]
      : [`Nothing runs with this choice as it stands: ${reason}`, NOT_ACTIVATED],
  };
};

/** What holds for a role that really acts, and what does not. Nothing is listed that the role cannot do. */
function guaranteed(capabilities: Capability[]): string[] {
  const has = (id: Capability["id"]) => capabilities.some((c) => c.id === id && c.available);
  return [
    "No model is called: a fixed script drives real local tools.",
    ...(has("write") ? ["Files are read and changed only inside the project's workspace, by NEXUS's own tools."] : has("read") ? ["Files are only read, inside the project's workspace."] : []),
    ...(has("terminal") ? [
      "Programs are held to the workspace by Node's permission model. Their network is not blocked by the operating system, only from inside the program.",
      "Whether programs also get a Windows identity of their own is shown under Limits.",
      "On Windows, scripts, tests, servers and browsers are started only under memory, processor and process limits; elsewhere they are not limited.",
      "What is written to disk is checked while a run runs and after it: this is not a hard quota.",
    ] : []),
    "NEXUS stops a step at its time limit and on halt, and records whether it ended.",
    NOT_ACTIVATED,
  ];
}

export function readiness(i: ReadinessInput): Readiness {
  const adapter = ADAPTERS.find((a) => a.id === i.adapterId);
  if (!adapter) return none("Unsupported", "Unknown execution adapter.");
  const environment = ENVIRONMENTS.find((e) => e.id === i.environmentId);
  if (!environment) return none("Unsupported", "Unknown execution environment.");
  if (adapter.integration === "simulation") return none("Simulated", "Simulation only: nothing is read, written or run.");
  if (adapter.integration === "blocked") return none("Restricted", adapter.note);
  if (adapter.integration === "none") return none("Unsupported", adapter.note);
  if (!environment.verified) return none("Restricted", environment.note);
  if (!i.executionEnabled) return none("Configuration required", "Local execution is switched off. Start NEXUS with local execution to use it.");
  if (!i.workspaceRegistered) return none("Configuration required", "Choose a workspace for this project.");

  const ceiling = ROLE_CEILING[i.role];
  const can = (id: Capability["id"], allowed: boolean, byRole: boolean, present: boolean, missing: string): Capability => {
    const why = !byRole ? "Not part of this role." : !allowed ? "Switched off for this project." : !present ? missing : "Available.";
    return { id, label: LABELS[id], available: byRole && allowed && present, why };
  };
  const p = i.permissions;
  const runs = i.facts.permissionModel;
  const capabilities: Capability[] = [
    can("read", p.workspace !== "none", ceiling.workspace !== "none", true, ""),
    can("write", p.workspace === "write", ceiling.workspace === "write", true, ""),
    can("terminal", p.terminal !== "none", ceiling.terminal !== "none", runs, "This Node.js cannot confine programs, so none are run."),
    can("browser", p.browser, ceiling.browser, i.facts.chrome && runs, "Google Chrome was not found."),
    can("git", p.terminal !== "none", ceiling.terminal !== "none", i.facts.git, "git was not found."),
  ];
  // What "available" does not mean: the operating system does not cut a program off from the network.
  const terminal = capabilities.find((c) => c.id === "terminal")!;
  if (terminal.available) terminal.why = "Available. Programs are confined to the workspace, but their network is not blocked by the operating system, only from inside the program.";
  const lacking = capabilities.filter((c) => !c.available && c.why !== "Not part of this role.");
  const real = { capabilities, stage: "Verification" as const, guarantees: guaranteed(capabilities) };
  if (i.running) return { status: "Running", reason: "A run is in progress.", ...real };
  if (i.interrupted) return { status: "Interrupted", reason: "A run was interrupted and waits for your decision.", ...real };
  if (lacking.length > 0) return { status: "Restricted", reason: lacking.map((c) => `${c.label}: ${c.why}`).join(" "), ...real };
  return { status: "Ready", reason: "Real local tools, simulated reasoning: no model is called.", ...real };
}
