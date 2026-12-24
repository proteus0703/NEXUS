// Without a browser, a run of the built-in implementer or reviewer is not started, so that it takes no attempt (review E,
// E-5). The browser setting names a file that is not there, so that what this computer has does not matter. Nothing is
// launched.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { removeFolder } from "../../src/cleanup.ts";
import { providerHooks } from "../../src/runner/service.ts";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { standInBrowser } from "../../testkit/standin-browser.ts";
import { scratchDir } from "./harness.ts";

const ID = "DEMO-LOCAL-1";
const settings = ["NEXUS_BROWSER_PATH", "NEXUS_BROWSER_BACKEND"] as const;
const saved = settings.map((name) => process.env[name]);
let dir = "";
let env: DemoEnv;

const restore = (): void => settings.forEach((name, i) => {
  if (saved[i] === undefined) delete process.env[name];
  else process.env[name] = saved[i];
});

before(async () => {
  dir = scratchDir();
  process.env.NEXUS_BROWSER_PATH = join(dir, "no-browser-here.exe");
  delete process.env.NEXUS_BROWSER_BACKEND;
  env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const req = env.engine.approvals.openRequest(ID, "A-1")!;
  env.engine.approvals.submitDecision(env.credential, { requestId: req.id, projectId: ID, assignmentId: "A-1", requirementsDigest: req.requirementsSnapshotDigest, candidateId: req.candidateId, requestedDecision: req.requestedDecision, verdict: "approve" });
});
after(async () => {
  restore();
  await env.closeExecution();
  env.scheduler.close();
  env.close();
  removeFolder(dir, 50, 200);
});

test("the step waits, saying what to set up, and no attempt is taken however often it is asked for", async () => {
  for (let i = 0; i < 3; i++) {
    const r = await env.engine.step(ID, "A-1");
    assert.equal(r.ran, false);
    assert.equal(r.deferred?.retryable, false);
    assert.match(r.deferred!.reason, /built-in implementer works in a browser.*no browser is set up for NEXUS: name one with NEXUS_BROWSER_PATH/);
  }
  const history = env.engine.history(ID, "A-1")!;
  assert.equal(history.assignment.state, "IMPLEMENTATION");
  assert.deepEqual(history.runs.filter((r) => r.step === "IMPLEMENTATION"), []);
});

test("the built-in architect needs no browser, the reviewer does", () => {
  assert.equal(env.execution!.unready(ID, "A-1", "architect"), null);
  assert.match(env.execution!.unready(ID, "A-1", "reviewer") ?? "", /built-in reviewer works in a browser/);
});

test("a role that a provider connection runs is not asked for a browser", () => {
  env.providers!.setRole(ID, "implementer", "CONN-standin");
  try {
    const answer = providerHooks(env.db, {}, env.providers, env.execution).admit!({ projectId: ID, assignmentId: "A-1", role: "implementer", step: "IMPLEMENTATION" });
    assert.doesNotMatch(answer.ok ? "" : answer.reason, /browser/);
  } finally { env.providers!.setRole(ID, "implementer", null); }
});

test("with a browser set up the run is admitted, unless the limit on browsers leaves it none", async () => {
  const browser = standInBrowser();
  try {
    assert.equal(env.execution!.unready(ID, "A-1", "implementer"), null);
    env.execution!.setLimits({ projectId: ID }, { browserInstances: 0 });
    const r = await env.engine.step(ID, "A-1");
    assert.equal(r.ran, false);
    assert.match(r.deferred!.reason, /the limit on browsers open at once is 0/);
  } finally {
    env.execution!.setLimits({ projectId: ID }, {});
    browser.restore();
  }
});
