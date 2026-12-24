// A package made from a real run: the workflow engine, deterministic fixtures (no model), real tests, git and a real
// headless Chrome. It checks that what the execution layer really records is found, and that no host path gets out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { findChrome } from "../../src/browser/chrome.ts";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { ExecutionService, GREETING_REQUIREMENTS } from "../../src/execution/service.ts";
import { buildEvidencePackage } from "../../src/export/package.ts";
import { SimulatedArchitect, SimulatedImplementer, SimulatedReviewer } from "../../src/simulated.ts";
import { answer } from "../../testkit/rig.ts";
import { SyntheticAuthenticator } from "../../testkit/synthetic.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { AGENTS } from "../../testkit/world.ts";
import { unzip } from "./helpers.ts";

const skip = findChrome() === null ? "BLOCKED: no browser is set up for NEXUS" : false;

test("a real run is exported with its tests, commits and screenshots, and without host paths", { skip, timeout: 240_000 }, async () => {
  const t = tempDir("export-");
  const db = openDb(join(t.dir, "nexus.db"));
  const service = new ExecutionService({ db, root: join(t.dir, "exec") });
  try {
    const engine = new Engine({
      db, authenticator: new SyntheticAuthenticator(),
      agents: service.route([new SimulatedArchitect(AGENTS.architect), new SimulatedImplementer(AGENTS.implementer), new SimulatedReviewer(AGENTS.reviewer)]),
    });
    const root = service.createDemoWorkspace("P1");
    engine.registerProject({ id: "P1", name: "Greeting", workspaceRoot: root, config: { runTimeoutMs: 120_000 } });
    engine.freezeRequirements("P1", GREETING_REQUIREMENTS);
    const id = engine.createAssignment("P1", { title: "Greeting page", agents: AGENTS }).id;
    engine.start("P1", id);
    await engine.runToWait("P1", id);
    answer(engine, "P1", id);
    await engine.runToWait("P1", id);
    answer(engine, "P1", id);
    assert.equal(engine.get("P1", id)!.state, "ACCEPTED", JSON.stringify(engine.history("P1", id)!.runs.map((r) => [r.step, r.status, r.error])));

    const made = buildEvidencePackage({ db, projectId: "P1", executionService: service, timeZone: "Europe/London", includeScreenshots: true });
    // For a person to look at, when asked for.
    if (process.env.NEXUS_EXPORT_SAMPLE) writeFileSync(process.env.NEXUS_EXPORT_SAMPLE, made.bytes);
    const files = unzip(made.bytes);
    const data = JSON.parse(files.get("evidence.json")!.toString("utf8"));
    assert.deepEqual(data.missing, []);
    assert.deepEqual(data.excluded, []);
    assert.ok(data.execution.testResults.length >= 2);
    assert.ok(data.execution.testResults.every((r: { outcome: string; passed: number; failed: number }) => r.outcome === "succeeded" && r.passed > 0 && r.failed === 0));
    assert.ok(data.execution.gitReferences.length >= 2, "both commits");
    assert.ok([...files.keys()].filter((n) => n.endsWith(".png")).length >= 5);
    assert.ok(data.assignments[0].implementations.every((c: { workspaceFingerprints: string[] }) => c.workspaceFingerprints.length === 1));
    const texts = [...files].filter(([n]) => !n.endsWith(".png")).map(([, f]) => f.toString("utf8"));
    const report = files.get("report.html")!.toString("utf8").replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, "data:");
    const me = userInfo().username;
    for (const text of [...texts.filter((x) => !x.startsWith("<!doctype")), report]) {
      assert.doesNotMatch(text, /(?<![A-Za-z])[A-Za-z]:[\\/]/, "a Windows path");
      assert.ok(!text.toLowerCase().includes(t.dir.toLowerCase()));
      if (me.length >= 3) assert.ok(!new RegExp(`\\b${me}\\b`, "i").test(text), "the user name");
    }
  } finally {
    await service.close();
    db.close();
    try { t.cleanup(); } catch { /* a browser may still be letting go of its files; var/test is disposable */ }
  }
});
