// Deleting files, and saying which NEXUS may delete by itself, take the password every time, whatever the confirmation mode (AE-1).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeRigs, operationalRig } from "./operational-rig.ts";

after(closeRigs);
const file = (path: string, c = "a") => ({ path, sha256: c.repeat(64) });

test("with ordinary confirmations both still ask for the password, show exactly what, and a confirmation fits only what was shown", async () => {
  const rig = await operationalRig({ confirmEvery: false });
  await rig.signIn();
  const projectId = (await rig.post("project-create", { name: "Cleanup", requirements: "A thing." })).body.result.projectId;

  const folders = await rig.confirmed("artifact-folders", { projectId, folders: ["coverage"] });
  assert.match(folders.summary.join("\n"), /coverage/);
  assert.equal((await rig.post("artifact-folders", { projectId, folders: ["var"] }, folders.header)).status, 403, "a confirmation for one folder is not one for another");
  assert.equal((await rig.perform("artifact-folders", { projectId, folders: ["coverage"] })).status, 200);

  const body = { projectId, assignmentId: "A-1", files: [file("var/one.bin"), file("var/two.bin", "b")] };
  const shown = await rig.confirmed("remove-generated-files", body);
  for (const f of body.files) assert.match(shown.summary.join("\n"), new RegExp(`${f.path}.*${f.sha256.slice(0, 12)}`));
  for (const other of [{ ...body, assignmentId: "A-2" }, { ...body, files: [file("var/one.bin")] }, { ...body, files: [file("var/one.bin", "c"), body.files[1]] }]) {
    const header = (await rig.confirmed("remove-generated-files", body)).header;
    assert.equal((await rig.post("remove-generated-files", other, header)).body.error?.code, "STEP_UP_REQUIRED", JSON.stringify(other));
  }
  for (const files of [[null], "var/one.bin", [], Array.from({ length: 21 }, (_, i) => file(`var/${i}`)), [{ path: 7, sha256: "x" }], [file(`var/${"x".repeat(300)}`)]]) {
    const r = await rig.post("remove-generated-files", { ...body, files });
    assert.deepEqual([r.status, r.body.error?.code], [400, "INVALID_INPUT"], JSON.stringify(files).slice(0, 60));
  }
});

test("purging development files asks for the password too, and shows exactly what goes and what is recovered", async () => {
  const rig = await operationalRig({ confirmEvery: false });
  await rig.signIn();
  const projectId = (await rig.post("project-create", { name: "Purge", requirements: "A thing." })).body.result.projectId;
  const body = { projectId, files: [{ path: ".nexus/temp", bytes: 2048 }, { path: ".nexus/cache", bytes: 1 }] };
  const shown = await rig.confirmed("project-purge", body);
  assert.match(shown.summary.join("\n"), /recovering about 2\.0 KiB[\s\S]*\.nexus\/temp \(2\.0 KiB\)[\s\S]*\.nexus\/cache \(1 bytes\)/);
  const other = { ...body, files: [{ path: ".nexus/temp", bytes: 4096 }] };
  assert.equal((await rig.post("project-purge", other, shown.header)).body.error?.code, "STEP_UP_REQUIRED");
});

// LQ-2: ending an unfinished assignment is a rejection, and asks for the password as one does.
test("ending an unfinished assignment asks for the password, fits only that assignment, and is then recorded as rejected", async () => {
  const rig = await operationalRig({ confirmEvery: false });
  await rig.signIn();
  const projectId = (await rig.post("project-create", { name: "Ending", requirements: "A thing." })).body.result.projectId;
  const made = async (title: string) => {
    const id = (await rig.post("assignments", { projectId, title, requirements: "greet(name) returns a greeting." })).body.result.assignmentId;
    const paused = await rig.post("pause", { projectId, assignmentId: id });
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    return id;
  };
  const one = await made("one"), two = await made("two");
  const body = { projectId, assignmentId: one, verdict: "reject" };
  const shown = await rig.confirmed("decision", body);
  assert.match(shown.summary.join("\n"), /End "one".*not accepted/s);
  assert.equal((await rig.post("decision", { ...body, assignmentId: two }, shown.header)).body.error?.code, "STEP_UP_REQUIRED", "a confirmation for one is not one for another");
  assert.equal(rig.env.engine.get(projectId, one)!.state, "PAUSED");
  assert.equal((await rig.perform("decision", body)).body.result.state, "REJECTED");
  assert.equal(rig.env.engine.get(projectId, two)!.state, "PAUSED");
});
