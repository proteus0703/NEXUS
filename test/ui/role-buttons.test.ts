// The role panel's configuration button, pressed in the page itself: app.js as it is, loaded into a fake DOM and talking to a real operational
// server. The fake DOM has no layout and no styles, so this shows what a press does, not how it looks. No vendor program is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { OPERATIONAL_ROOT } from "../../src/ui/confine.ts";
import { createOperationalEnv } from "../../src/ui/operational-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { providerRole } from "../../src/runner/service.ts";
import { byClass, byTag, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { PASSWORD } from "../auth/operational-rig.ts";
import { raw } from "./harness.ts";
import { installPage } from "./page-harness.ts";

let close = async (): Promise<void> => {};
after(async () => { await close(); });

test("pressing a role's configuration button opens that role's settings, not Providers, and saving changes that role only", async () => {
  mkdirSync(OPERATIONAL_ROOT, { recursive: true });
  const dir = mkdtempSync(join(OPERATIONAL_ROOT, "test-"));
  const auth = openOwnerAuth({ dir, kdf: { N: 1024, r: 8, p: 1, keyLength: 32, saltBytes: 16 } });
  const env = createOperationalEnv({ dir, auth, delayMs: 0, execution: true, providers: true });
  // Looking for providers would start the vendors' programs on this computer: here nothing is found and nothing is started.
  env.providers!.discover = async () => [];
  const server = await createUiServer({ engine: env.engine, db: env.db, auth, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  close = async () => { await server.close(); await env.closeExecution(); env.close(); auth.close(); rmSync(dir, { recursive: true, force: true }); };

  let session = "";
  const api = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const headers = { "x-nexus-ui-token": server.token, ...init.headers, ...(session ? { "x-nexus-session": session } : {}) };
    return raw(server.port, init.method ?? "GET", path, { headers, ...(init.body === undefined ? {} : { body: init.body }) });
  };
  const done = async (route: string, body: unknown) => {
    const r = await api(`/api/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`);
    return (r.json as { result: Record<string, string> }).result;
  };
  session = (await done("auth/register", { password: PASSWORD })).token!;
  const projectId = (await done("project-create", { name: "Panels", requirements: "greet(name) returns a greeting.", workspace: "new" })).projectId!;
  const ROLES = ["architect", "implementer", "reviewer"] as const;
  for (const role of ROLES) await done("provider-role-configure", { projectId, role, providerId: "claude-code", modelId: "sonnet", acceptCharges: true });
  const roles = () => ROLES.map((r) => providerRole(env.db, projectId, r));

  const realTimeout = setTimeout;
  const pause = () => new Promise((r) => realTimeout(r, 20));
  const html = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "index.html"), "utf8");
  const page = installPage(html, server.token, async (path, init) => {
    const r = await api(path, init);
    return { status: r.status, ok: r.status < 400, headers: { get: () => null }, json: async () => r.json, text: async () => JSON.stringify(r.json) };
  });
  const $ = (id: string): FakeElement => page.get(id)!;
  const until = async (ok: () => boolean, what: string) => {
    for (let i = 0; i < 500; i += 1) { if (ok()) return; await pause(); }
    assert.fail(`${what}; sheet: "${$("sheet-title").textContent}" ${textOf($("sheet-body")).slice(0, 400)}`);
  };
  await import("../../ui/public/app.js");
  await until(() => !$("config-reviewer").hidden && textOf($("config-reviewer")) !== "", "the page shows the roles of the project");

  const button = (name: string): FakeElement | undefined => byTag($("sheet-body"), "button").find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
  for (const [role, title] of [["architect", "Architect"], ["implementer", "Implementer"], ["reviewer", "Reviewer"]] as const) {
    $(`config-${role}`).click();
    await until(() => byClass($("sheet-body"), "picker").length === 3, `the ${role}'s settings are drawn`);
    assert.equal($("sheet").open, true);
    assert.equal($("sheet").getAttribute("data-sheet"), "role-config");
    assert.equal($("sheet-title").textContent, `${title} configuration`);
    assert.doesNotMatch(textOf($("sheet-body")), /Your connections|Providers on this computer|Which connection each role uses/);
    $("sheet-close").click();
    assert.equal($("sheet").open, false);
  }

  const before = roles();
  $("config-implementer").click();
  await until(() => byClass($("sheet-body"), "picker").length === 3, "the implementer's settings are drawn");
  const model = byClass($("sheet-body"), "picker").find((p) => byClass(p, "picker-list")[0]!.getAttribute("aria-label") === "Model")!;
  byClass(model, "picker-option").find((o) => /claude-sonnet-5-6/.test(textOf(o)))!.click();
  button("I accept that it uses my subscription's allowance")!.click();
  button("Save")!.click();
  await until(() => roles()[1] !== before[1], "the save arrives");
  assert.deepEqual([roles()[0], roles()[2]], [before[0], before[2]], "the other two roles keep theirs");
  assert.equal(env.providers!.store.savedConnection(roles()[1]!)!.connection.model, "claude-sonnet-5-6");
});
