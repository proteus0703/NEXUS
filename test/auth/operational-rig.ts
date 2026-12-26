// A signed-in owner in front of a real operational server on loopback, for tests of what confirmations allow. Every
// password here is synthetic, all agents are simulated and the data folder is a new one under var/operational.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import type { DemoEnv } from "../../src/ui/demo-env.ts";
import { raw } from "../ui/harness.ts";

export const PASSWORD = "synthetic-owner-passphrase-1";
const KDF = { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 };

export interface Json {
  ok: boolean;
  result: Record<string, unknown> & { token: string; stepUp: string; projectId: string; assignmentId: string };
  error?: { code: string; message: string; action?: string; target?: string | null; digest?: string; summary?: string[] };
}
export interface Answer { status: number; body: Json }

const open: Array<() => Promise<void>> = [];
export async function closeRigs(): Promise<void> {
  for (const close of open.splice(0).reverse()) await close();
}

export async function operationalRig(opts: { confirmEvery?: boolean; execution?: boolean; env?: (dir: string, auth: ReturnType<typeof openOwnerAuth>) => DemoEnv } = {}) {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: KDF, confirmEvery: opts.confirmEvery ?? true });
  const env = opts.env ? opts.env(dir, auth) : createOperationalEnv({ dir, auth, delayMs: 0, execution: opts.execution });
  const server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  open.push(async () => { await server.close(); await env.closeExecution(); env.close(); auth.close(); rmSync(dir, { recursive: true, force: true }); });

  let session = "";
  const headers = (extra: Record<string, string> = {}) => ({ "content-type": "application/json", "x-nexus-ui-token": server.token, ...(session ? { "x-nexus-session": session } : {}), ...extra });
  const get = async (path: string, extra?: Record<string, string>): Promise<Answer> => { const r = await raw(server.port, "GET", path, { headers: headers(extra) }); return { status: r.status, body: r.json as Json }; };
  const post = async (route: string, body: unknown, extra?: Record<string, string>): Promise<Answer> => { const r = await raw(server.port, "POST", `/api/${route}`, { headers: headers(extra), body: JSON.stringify(body) }); return { status: r.status, body: r.json as Json }; };
  const signIn = async (path: "auth/register" | "auth/login" = "auth/register"): Promise<string> => {
    const r = await post(path, { password: PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    session = r.body.result.token;
    return session;
  };
  /** Gives the password for what a refusal asked to have confirmed; the header that goes with the next request. */
  const confirmRefused = async (refused: Answer): Promise<Record<string, string>> => {
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.code, "STEP_UP_REQUIRED", JSON.stringify(refused.body));
    const { action, target, digest } = refused.body.error!;
    const up = await post("auth/step-up", { password: PASSWORD, action, target, digest });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    return { "x-nexus-step-up": up.body.result.stepUp };
  };
  /** Asks, is refused, confirms: what the owner saw and the header for the one request that was confirmed. */
  const confirmed = async (route: string, body: unknown): Promise<{ header: Record<string, string>; summary: string[] }> => {
    const refused = await post(route, body);
    return { header: await confirmRefused(refused), summary: refused.body.error!.summary ?? [] };
  };
  /** The whole exchange, for a change a test only needs to have happened. */
  const perform = async (route: string, body: unknown): Promise<Answer> => {
    const done = await post(route, body, (await confirmed(route, body)).header);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    return done;
  };
  return { dir, auth, env, server, get, post, signIn, confirmed, confirmRefused, perform, use: (token: string) => { session = token; } };
}
export type Rig = Awaited<ReturnType<typeof operationalRig>>;
