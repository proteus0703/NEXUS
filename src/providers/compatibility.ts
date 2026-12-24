/**
 * What a connection can do for each role, before anything is run (NEXUS-08): which of its tools the role's permissions can
 * serve, what the role's steps cannot do without, and what about the model would get in the way. It reads nothing and
 * calls nothing, and says nothing about whether the connection is ready (capabilities/connection.ts).
 */
import { nativeReadsOnly, nativeRulesFor, nativeToolName, type Connection } from "../capabilities/connection.ts";
import { ROLE_CEILING, type Role, type RolePermissions } from "../execution/types.ts";
import { CATALOGUE, type Catalogue } from "./catalogue.ts";
import { AUTOMATIC } from "../effort/policy.ts";
import { toolsFor } from "./gateway.ts";
import type { ToolName } from "./types.ts";

export interface RoleCompatibility {
  role: Role;
  usable: boolean;
  /** At most these: what a project narrows its role to narrows them further. */
  tools: ToolName[];
  problems: string[];
  notes: string[];
}

const NEEDS: Record<Role, readonly ToolName[]> = { architect: ["read_file"], implementer: ["read_file", "write_file"], reviewer: ["read_file"] };

export function compatibility(c: Connection, catalogue: Catalogue = CATALOGUE, permissions: Readonly<Record<Role, RolePermissions>> = ROLE_CEILING): RoleCompatibility[] {
  const model = catalogue.models.find((m) => m.id === c.model && catalogue.providers.some((p) => p.id === m.providerId && p.adapterId === c.adapterId));
  return (["architect", "implementer", "reviewer"] as const).map((role) => {
    const tools = toolsFor(permissions[role]).filter((t) => c.tools.includes(t));
    const native = c.execution === "native";
    const problems = (native ? [] : NEEDS[role].filter((t) => !tools.includes(t))).map((t) => `it needs ${t}, which ${c.tools.includes(t) ? "the role may not do" : "the connection does not offer"}`);
    const notes: string[] = [];
    if (native) {
      // Standard Mode: the provider's own tools do the work. A reviewer reads; an implementer must be able to change files.
      const own = c.nativeTools ?? [];
      const mine = nativeRulesFor(own, role);
      if (!mine.some(nativeReadsOnly)) problems.push("it needs a tool that reads files (Read, Glob or Grep)");
      if (role === "implementer" && !own.some((r) => ["Edit", "Write", "MultiEdit"].includes(nativeToolName(r)))) problems.push("it needs a tool that changes files (Edit, Write or MultiEdit)");
      if (role === "reviewer" && mine.length < own.length) notes.push(`as a reviewer it uses only the reading tools: ${own.filter((r) => !mine.includes(r)).join(", ")} are refused for that role`);
      notes.push("the provider's own program does the work under its own permission prompts; NEXUS does not confine it");
    }
    if (role !== "architect" && !native && !tools.includes("run_tests")) notes.push("it cannot run the tests");
    const provider = catalogue.providers.find((p) => p.adapterId === c.adapterId);
    // A model named by hand, or one a provider had when NEXUS last looked: the run says whether the provider still has it.
    if (!model && provider?.open) notes.push(`NEXUS does not have ${c.model} in its list: the run says whether the provider knows it`);
    else if (!model) problems.push(`this version does not know the model ${c.model} for this provider`);
    else {
      if (c.effort !== undefined && c.effort !== AUTOMATIC && !model.efforts.includes(c.effort)) problems.push(`the model has no reasoning setting called ${c.effort}`);
      if (c.effort !== undefined) notes.push("the program does not report the reasoning setting back, so it is not verified");
      if (!model.reportsUsage && c.limits) problems.push("the program does not report usage, so the limits cannot be checked");
      if (!c.billingAllowed.includes(model.billing)) problems.push(`the model is billed as ${model.billing}, which the connection does not allow`);
    }
    return { role, usable: problems.length === 0, tools, problems, notes };
  });
}
