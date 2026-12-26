/**
 * Workspace configuration types (NEXUS-04A). Types only. They describe SIMULATED providers, connections and teams:
 * nothing here can reach a service, and no field holds a credential.
 */
import type { Role } from "../agents.ts";

export type MethodId = "sign-in" | "cli" | "api-key" | "local" | "custom";
export type Billing = "subscription" | "usage" | "credits" | "local" | "unknown";
export type ConnectionStatus = "connected" | "failed" | "untested";
export type FieldId = "endpoint" | "deployment" | "modelName";

export interface ModelDef {
  /** The display name in the workspace. */
  name: string;
  /** NEXUS's own id for the entry, used in stored configuration. */
  id: string;
  /** The identifier a provider would use for the model. Here it is synthetic and says so. */
  identifier: string;
  capabilities: string[];
  /** Effort levels this simulated model offers. Empty: the model has no effort setting. */
  efforts: string[];
  billing: Billing; note?: string;
}
export interface FieldDef { id: FieldId; label: string; placeholder: string; required: boolean }
export interface MethodDef {
  id: MethodId; label: string; explanation: string; fields: FieldDef[];
  /** No connection method has been verified to work with any provider. */
  verified: false;
}
export interface ProviderDef { id: string; name: string; kind: "cloud" | "local" | "gateway" | "custom"; methods: MethodDef[]; models: ModelDef[] }

export interface Connection {
  id: string; providerId: string; name: string; method: MethodId;
  fields: Partial<Record<FieldId, string>>;
  status: ConnectionStatus; statusDetail: string;
  /** Not an account: it lets simulated agents be configured where nothing is connected. */
  standIn?: true;
  /** Model ids found by the simulated discovery. */
  models: string[];
}
export interface AgentConfig { providerId: string; connectionId: string; modelId: string; effort: string | null }
export type Team = Record<Role, AgentConfig>;
export interface ProjectTeam { team: Team; presetName: string | null }
export interface Preset { id: string; name: string; team: Team }

export interface Limits {
  maxActiveProjects: number; maxAgentSlots: number;
  /** Concurrent runs allowed on one provider. */
  providerSlots: number;
  /** Null: no limit unless the owner sets one. */
  maxRunsTotal: number | null;
  /** Simulated units, not money. */
  budgetUnits: number;
}
export interface ProjectSettings {
  archived: boolean; agentSlots: number; maxRuns: number | null; budgetUnits: number;
  /** Money limit, in US dollars as providers estimate them, over all provider runs of the project. Absent: none. */
  budgetUsd?: number;
}

/** The effective configuration of one run, written when the run starts and never changed. */
export interface RunConfig {
  role: Role; providerId: string; providerName: string; connectionId: string; connectionName: string;
  modelId: string; modelName: string; effort: string | null; billing: Billing; units: number;
  /** The run goes through a provider connection (Provider runs): "synthetic" for NEXUS's stand-in, "live" for a real provider (NEXUS-15C, F8). */
  providerRun?: "synthetic" | "live";
  /** For a provider run: how NEXUS knew of the model when the run was set up (discovered, documented or typed by hand). What the program reported is in the run's own record. */
  modelSource?: string;
}
