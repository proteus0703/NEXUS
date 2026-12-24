/** Effective permissions: the role's ceiling, less whatever a project's settings take away. Unknown values grant nothing. */
import { NexusError } from "../errors.ts";
import { ROLE_CEILING, type Role, type RolePermissions, type TerminalAccess, type WorkspaceAccess } from "./types.ts";

const WORKSPACE: readonly WorkspaceAccess[] = ["none", "read", "write"];
const TERMINAL: readonly TerminalAccess[] = ["none", "verify", "develop"];

const lower = <T>(order: readonly T[], a: T, b: T | undefined): T =>
  b === undefined ? a : (order[Math.max(0, Math.min(order.indexOf(a), order.indexOf(b)))] as T);

/** What both allow. */
export function meet(a: RolePermissions, b: Partial<RolePermissions>): RolePermissions {
  return {
    workspace: lower(WORKSPACE, a.workspace, b.workspace),
    terminal: lower(TERMINAL, a.terminal, b.terminal),
    browser: a.browser && (b.browser === undefined || b.browser === true),
  };
}

export const isRole = (role: unknown): role is Role => typeof role === "string" && Object.hasOwn(ROLE_CEILING, role);

export const effective = (role: Role, restriction: Partial<RolePermissions>): RolePermissions => meet(ROLE_CEILING[role], restriction);

/** A requested setting: only known permissions with known values, none above the role's ceiling. */
export function checkRestriction(role: unknown, change: object): Partial<RolePermissions> {
  const refuse = (why: string): never => { throw new NexusError("PERMISSION_DENIED", `permission setting refused: ${why}`); };
  if (!isRole(role)) return refuse(`there is no role ${String(role)}`);
  const ceiling = ROLE_CEILING[role];
  const out: Partial<RolePermissions> = {};
  for (const [key, value] of Object.entries(change)) {
    if (key === "workspace" && WORKSPACE.includes(value) && WORKSPACE.indexOf(value) <= WORKSPACE.indexOf(ceiling.workspace)) out.workspace = value;
    else if (key === "terminal" && TERMINAL.includes(value) && TERMINAL.indexOf(value) <= TERMINAL.indexOf(ceiling.terminal)) out.terminal = value;
    else if (key === "browser" && typeof value === "boolean" && (!value || ceiling.browser)) out.browser = value;
    else return refuse(`the ${role} cannot be given ${key} = ${String(value)}`);
  }
  return out;
}
