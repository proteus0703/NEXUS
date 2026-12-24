/**
 * Direct role configuration: the owner chooses a provider, a model and a reasoning effort for one role of one project, and NEXUS makes the
 * connection record that role needs. Pure: it decides what is to be saved and saves nothing.
 *
 * A change is always a new connection, never an edit of the one the role had. So nothing another role or project shares is altered, the record of
 * past runs keeps naming exactly what ran them, and the new one has no consent until the owner gives it.
 */
import type { Connection } from "../capabilities/connection.ts";
import type { RunLimits } from "../capabilities/connection.ts";
import { USE_DEFAULTS, type Catalogue, type ConnectionDraft } from "../providers/catalogue.ts";
import { AUTOMATIC } from "../effort/policy.ts";
import { NexusError } from "../errors.ts";
import type { Role } from "../agents.ts";

export interface RoleChoice { providerId: string; modelId: string; effort?: string; customModel: boolean; acceptCharges: boolean }

export function roleChoice(body: Readonly<Record<string, unknown>>): RoleChoice {
  const word = (v: unknown, what: string): string => {
    if (typeof v !== "string" || v === "" || v.length > 100) throw new NexusError("INVALID_INPUT", `choose a ${what}`);
    return v;
  };
  const effort = typeof body.effort === "string" && body.effort !== "" ? (body.effort === "auto" ? AUTOMATIC : body.effort.slice(0, 40)) : undefined;
  return { providerId: word(body.providerId, "provider"), modelId: word(body.modelId, "model"), ...(effort === undefined ? {} : { effort }), customModel: body.customModel === true, acceptCharges: body.acceptCharges === true };
}

/** Whether the role's connection already is what was chosen: then nothing is saved, and its consent stands. */
export function sameChoice(current: Connection, adapterId: string, choice: RoleChoice): boolean {
  return current.adapterId === adapterId && current.model === choice.modelId && current.effort === choice.effort;
}

/**
 * What a total cost limit has left, and whether it can leave the record it is counted on. NEXUS counts such a limit per connection record, so it can
 * only be moved to a new record when the old one goes away with the same act: a connection NEXUS made, that only this role uses.
 */
export interface Allowance { reportedCostUsd: number; heldUsd: number; unknownCost: boolean; settled: boolean; inProgress: boolean; madeForARole: boolean; others: readonly string[] }

/**
 * The limits the new record gets. A total cost limit is one allowance the owner authorised: it is moved, never copied. Where that cannot be done
 * the change is refused, and a new allowance is the owner's own act: a connection of theirs with its own limit, and their consent to it.
 */
function carried(limits: RunLimits | undefined, allowance: Allowance | null): RunLimits | undefined {
  const total = limits?.maxTotalCostUsdEstimate;
  if (total === undefined) return limits;
  const refuse = (why: string): never => {
    throw new NexusError("LIMIT_REACHED", `nothing was changed: this role's connection has a total cost limit of USD ${total}, and ${why}. To give the role an allowance of its own, make a connection under Providers with the limit you mean, give your consent to it, and assign it to the role there.`);
  };
  if (!allowance) return refuse("what is left of it cannot be told");
  if (allowance.others.length) return refuse(`it is shared with ${allowance.others.join(", ")}. NEXUS cannot count one limit across two connections, so changing this role would let more be spent than you allowed`);
  if (!allowance.madeForARole) return refuse("it is a connection you made, which stays usable with its limit after the change. Carrying the limit to another connection would allow it twice");
  if (allowance.inProgress) return refuse("a run or a check on it is in progress, so what is left is not yet known: wait for it to end");
  if (allowance.unknownCost) return refuse("it has a cost nobody reported, so what is left cannot be told: record what it was (Provider runs) first");
  if (allowance.settled) return refuse("it has a cost you recorded by hand, which can still be added to, so what is left cannot be guaranteed");
  return { ...limits, maxTotalCostUsdEstimate: Math.max(0, Math.round((total - allowance.reportedCostUsd - allowance.heldUsd) * 1e9) / 1e9) };
}

export function roleDraft(input: { choice: RoleChoice; role: Role; name: string; catalogue: Catalogue; current: Connection | null; allowance: Allowance | null }): Omit<ConnectionDraft, "id"> {
  const { choice, role, catalogue, current, allowance } = input;
  const provider = catalogue.providers.find((p) => p.id === choice.providerId);
  if (!provider) throw new NexusError("INVALID_INPUT", "there is no such provider");
  // The same provider: what the role may do stays exactly what the owner let it do. Another one: the ready-made rights for this role.
  const kept = current !== null && current.adapterId === provider.adapterId ? current : null;
  const use = USE_DEFAULTS[provider.id]?.[role === "implementer" ? "builds" : "reads"];
  if (!kept && !use) throw new NexusError("INVALID_INPUT", `NEXUS has no ready-made permissions for ${provider.name}: set up a connection under Providers`);
  const tools = kept ? kept.tools : use!.tools;
  const nativeTools = kept ? kept.nativeTools : use!.nativeTools;
  const permissionMode = kept ? kept.permissionMode : use!.permissionMode;
  const limits = carried(current?.limits, allowance);
  // A name the role already runs on is kept, whether or not the list holds it: changing something else does not have to type it again.
  const retained = kept?.model === choice.modelId && !catalogue.models.some((m) => m.providerId === provider.id && m.id === choice.modelId);
  return {
    name: input.name, providerId: provider.id, modelId: choice.modelId, tools,
    ...(choice.effort === undefined ? {} : { effort: choice.effort }),
    ...(choice.customModel || retained ? { customModel: true } : {}),
    ...(choice.acceptCharges ? { acceptCharges: true } : {}),
    ...(nativeTools === undefined ? {} : { nativeTools, permissionMode }),
    ...(limits ? { limits } : {}),
  };
}
