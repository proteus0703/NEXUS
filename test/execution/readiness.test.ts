// What an agent can do comes from its execution adapter, environment, workspace and permissions - never from its model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ADAPTERS, ENVIRONMENTS, readiness, type ReadinessInput } from "../../src/capabilities/readiness.ts";
import { ROLE_CEILING } from "../../src/execution/types.ts";

const base: ReadinessInput = {
  role: "implementer", adapterId: "fixture", environmentId: "windows-native", workspaceRegistered: true,
  permissions: ROLE_CEILING.implementer, executionEnabled: true, running: false, interrupted: false,
  facts: { permissionModel: true, chrome: true, git: true },
};
const of = (patch: Partial<ReadinessInput> = {}) => readiness({ ...base, ...patch });
const tool = (r: ReturnType<typeof readiness>, id: string) => r.capabilities.find((c) => c.id === id)!;

test("the deterministic adapter with a workspace and permissions is ready, and says its reasoning is simulated", () => {
  const r = of();
  assert.equal(r.status, "Ready");
  assert.match(r.reason, /simulated reasoning/i);
  for (const id of ["read", "write", "terminal", "browser", "git"]) assert.equal(tool(r, id).available, true, id);
});

test("no adapter for a real provider is ever ready or connected, whatever is installed", () => {
  for (const a of ADAPTERS.filter((a) => a.id !== "fixture" && a.id !== "simulated")) {
    const r = of({ adapterId: a.id });
    assert.ok(r.status === "Restricted" || r.status === "Unsupported", `${a.id}: ${r.status}`);
    assert.ok(r.capabilities.every((c) => !c.available), `${a.id} offers no operational capability`);
  }
});

test("simulation only: labelled Simulated with nothing operational", () => {
  const r = of({ adapterId: "simulated" });
  assert.equal(r.status, "Simulated");
  assert.ok(r.capabilities.every((c) => !c.available));
});

test("an unknown adapter or environment is Unsupported, not guessed at", () => {
  assert.equal(of({ adapterId: "telepathy" }).status, "Unsupported");
  assert.equal(of({ environmentId: "the-moon" }).status, "Unsupported");
});

test("WSL2 is Restricted: nothing has been run inside it", () => {
  const r = of({ environmentId: "wsl2" });
  assert.equal(r.status, "Restricted");
  assert.ok(r.capabilities.every((c) => !c.available));
  assert.ok(ENVIRONMENTS.find((e) => e.id === "wsl2")!.verified === false);
});

test("without the execution layer or a workspace, configuration is required", () => {
  assert.equal(of({ executionEnabled: false }).status, "Configuration required");
  assert.equal(of({ workspaceRegistered: false }).status, "Configuration required");
  assert.ok(of({ workspaceRegistered: false }).capabilities.every((c) => !c.available));
});

test("a missing Node permission model switches off running programs rather than running them unconfined", () => {
  const r = of({ facts: { permissionModel: false, chrome: true, git: true } });
  assert.equal(r.status, "Restricted");
  assert.equal(tool(r, "terminal").available, false);
});

test("a missing browser or git takes away only that capability", () => {
  const r = of({ facts: { permissionModel: true, chrome: false, git: false } });
  assert.equal(tool(r, "browser").available, false);
  assert.equal(tool(r, "git").available, false);
  assert.equal(tool(r, "terminal").available, true);
  assert.equal(r.status, "Restricted");
});

test("an owner's restriction shows as Restricted; a role's normal limits do not", () => {
  assert.equal(of({ permissions: { workspace: "write", terminal: "none", browser: true } }).status, "Restricted");
  const architect = of({ role: "architect", permissions: ROLE_CEILING.architect });
  assert.equal(architect.status, "Ready");
  assert.equal(tool(architect, "write").available, false);
  assert.equal(tool(architect, "terminal").available, false);
  const reviewer = of({ role: "reviewer", permissions: ROLE_CEILING.reviewer });
  assert.equal(reviewer.status, "Ready");
  assert.equal(tool(reviewer, "write").available, false);
});

test("running and interrupted are shown over ready", () => {
  assert.equal(of({ running: true }).status, "Running");
  assert.equal(of({ interrupted: true }).status, "Interrupted");
});

test("an available 'run programs' capability says that the programs can use the network", () => {
  const r = readiness({
    role: "implementer", adapterId: "fixture", environmentId: "windows-native", workspaceRegistered: true,
    permissions: { workspace: "write", terminal: "develop", browser: true }, executionEnabled: true, running: false, interrupted: false,
    facts: { permissionModel: true, chrome: true, git: true },
  });
  assert.match(r.capabilities.find((c) => c.id === "terminal")!.why, /network is not blocked/i);
  // It is refused from inside the program (docs/security.md): both halves are said.
  assert.match(r.capabilities.find((c) => c.id === "terminal")!.why, /not blocked by the operating system, only from inside the program/);
  assert.match(r.guarantees.join(" "), /Their network is not blocked by the operating system, only from inside the program/);
});
