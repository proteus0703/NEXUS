// Several projects at once: separate folders, processes, limits, records and evidence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ProcessSupervisor } from "../../src/execution/process.ts";
import { owner, setup } from "./helpers.ts";

const WHERE = `import { test } from "node:test"; import { readFileSync } from "node:fs";\ntest("who", () => console.log("I am " + readFileSync("name.txt", "utf8")));`;
const FOREVER = `setInterval(() => {}, 1000);`;
const files = (name: string) => ({ "package.json": `{"type":"module"}`, "name.txt": name, "who.test.js": WHERE, "forever.js": FOREVER });

test("concurrent runs of two projects see only their own folder, output and records", async () => {
  const s = setup();
  s.host.createWorkspace("P1", files("first"));
  s.host.createWorkspace("P2", files("second"));
  const one = await s.host.openSession(owner("P1"));
  const two = await s.host.openSession(owner("P2"));
  const [a, b] = await Promise.all([one.run({ tool: "node-test" }), two.run({ tool: "node-test" })]);
  assert.match(a.stdout, /I am first/);
  assert.match(b.stdout, /I am second/);
  assert.doesNotMatch(a.stdout, /second/);
  assert.notEqual(one.root, two.root);
  assert.equal(one.evidence().length, 1);
  assert.equal(two.evidence().length, 1);
  assert.notEqual(one.evidence()[0]!.id, two.evidence()[0]!.id);
  assert.throws(() => s.host.readEvidence("P2", one.evidence()[0]!.id), { code: "PERMISSION_DENIED" });
  assert.ok(s.host.records({ projectId: "P1" }).every((r) => r.projectId === "P1"));
  assert.throws(() => one.readFile("../P2/name.txt"), { code: "PATH_REFUSED" });
  await assert.rejects(one.run({ tool: "node-script", script: "../P2/forever.js" }), { code: "PATH_REFUSED" });
  await s.cleanup();
});

test("one project reaching its process limit does not take from another", async () => {
  const supervisor = new ProcessSupervisor({ maxPerProject: 1 });
  const s = setup({ supervisor });
  s.host.createWorkspace("P1", files("first"));
  s.host.createWorkspace("P2", files("second"));
  const one = await s.host.openSession(owner("P1"));
  const two = await s.host.openSession(owner("P2"));
  const held = one.run({ tool: "node-script", script: "forever.js" });
  await assert.rejects(one.run({ tool: "node-test" }), { code: "LIMIT_REACHED" });
  assert.equal((await two.run({ tool: "node-test" })).outcome, "succeeded");
  assert.equal(s.host.records({ projectId: "P1", kind: "process" }).at(-1)!.outcome, "LIMIT_REACHED");
  await one.close();
  assert.equal((await held).outcome, "cancelled");
  assert.equal(supervisor.list().length, 0);
  await s.cleanup();
});
