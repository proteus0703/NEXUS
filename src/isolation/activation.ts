/**
 * The owner's activation of the AppContainer backend (NEXUS-07). Creating sandbox identities and granting them access are
 * changes to this computer that NEXUS makes only with the owner's approval, given in two places: a record the owner
 * writes, and a switch in the environment NEXUS is started with. NEXUS writes neither. Anything half done is refused.
 */
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { IsolationPolicy } from "./types.ts";

export const ACTIVATION_STATEMENT = "I approve NEXUS creating and deleting AppContainer profiles for its own runs, and granting and revoking their access to NEXUS's own run and workspace folders.";
export const ACTIVATION_PATH = fileURLToPath(new URL("../../var/sandbox/activation.json", import.meta.url));
/** `available`: used when a policy asks for it. `required`: nothing runs without it. Unset: never used. */
export const ACTIVATION_SWITCH = "NEXUS_APPCONTAINER";

export type Activation =
  | { mode: "off" }
  | { mode: "available" | "required"; installation: string }
  | { mode: "refused"; why: string; required: boolean };

export function readActivation(env: NodeJS.ProcessEnv = process.env, path: string = ACTIVATION_PATH): Activation {
  const wanted = env[ACTIVATION_SWITCH];
  if (!wanted) return { mode: "off" };
  // A switch nobody can read is taken for the stricter one: a slip of the pen must not mean weaker isolation.
  const required = wanted !== "available";
  const refused = (why: string): Activation => ({ mode: "refused", why, required });
  // Never activated under the test runner: no test may reach the computer because of what is set around it. Refused, not
  // off: what was demanded stays demanded.
  if (env.NODE_TEST_CONTEXT !== undefined) return refused("nothing is activated under Node's test runner, and NODE_TEST_CONTEXT is set");
  if (wanted !== "available" && wanted !== "required") return refused(`${ACTIVATION_SWITCH} must be "available" or "required"`);
  let record: { statement?: unknown; installation?: unknown } | null;
  try {
    if (statSync(path).size > 4096) return refused("the activation record is too large to be one");
    record = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as typeof record;
  } catch { return refused(`the activation record ${path} is missing or cannot be read`); }
  if (record?.statement !== ACTIVATION_STATEMENT) return refused("the activation record does not hold the owner's statement, word for word");
  if (typeof record.installation !== "string" || !/^[0-9a-f]{8}$/.test(record.installation)) return refused("the activation record's installation must be eight hexadecimal digits");
  return { mode: wanted, installation: record.installation };
}

/** What a switch of `required` adds to every policy: files and network kept by the operating system. */
export function activationDemand(activation: Activation = readActivation()): IsolationPolicy {
  const demanded = activation.mode === "required" || (activation.mode === "refused" && activation.required);
  return demanded ? { filesystem: "os", network: "os" } : {};
}
