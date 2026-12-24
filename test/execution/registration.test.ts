// Which folders can become a project's workspace, and the permission settings. No processes are started here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExecutionHost } from "../../src/execution/host.ts";
import { ROLE_CEILING } from "../../src/execution/types.ts";
import { setup } from "./helpers.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("the execution root must lie inside the repository's var folder, and nothing is created otherwise", async () => {
  const s = setup();
  const outside = join(REPO, "nexus-exec-outside");
  for (const root of [REPO, join(REPO, "var"), join(REPO, "var", "..", "nexus-exec-outside"), outside]) {
    assert.throws(() => new ExecutionHost({ root }), { code: "WORKSPACE_REFUSED" }, root);
  }
  assert.equal(existsSync(outside), false);
  mkdirSync(join(s.dir, "elsewhere"));
  symlinkSync(join(REPO, "testkit"), join(s.dir, "sneaky"), "junction");
  try {
    assert.throws(() => new ExecutionHost({ root: join(s.dir, "sneaky", "exec") }), { code: "WORKSPACE_REFUSED" });
    assert.equal(existsSync(join(REPO, "testkit", "exec")), false);
  } finally { rmdirSync(join(s.dir, "sneaky")); } // removes the junction only: nothing may linger that points at real source
  await s.cleanup();
});

test("createWorkspace writes the files under workspaces/<project> and registers the folder", async () => {
  const s = setup();
  const path = s.host.createWorkspace("P1", { "src/a.js": "export const a = 1;", "README.md": "hello" });
  assert.equal(path, join(s.root, "workspaces", "P1"));
  assert.equal(readFileSync(join(path, "src", "a.js"), "utf8"), "export const a = 1;");
  assert.equal(s.host.workspaceOf("P1"), path);
  assert.equal(s.host.workspaceOf("P2"), null);
  assert.equal(s.open().workspaceOf("P1"), path, "registrations persist");
  await s.cleanup();
});

test("createWorkspace refuses a bad file path or project id and leaves nothing behind", async () => {
  const s = setup();
  assert.throws(() => s.host.createWorkspace("P1", { "ok.txt": "x", "../escape.txt": "x" }), { code: "PATH_REFUSED" });
  assert.throws(() => s.host.createWorkspace("P2", { ".git/config": "x" }), { code: "PATH_REFUSED" });
  assert.throws(() => s.host.createWorkspace("../P3"), { code: "PATH_REFUSED" });
  assert.equal(existsSync(join(s.root, "workspaces", "P1")), false);
  assert.equal(existsSync(join(s.root, "escape.txt")), false);
  assert.equal(s.host.workspaceOf("P1"), null);
  s.host.createWorkspace("P4");
  assert.throws(() => s.host.createWorkspace("P4"), { code: "WORKSPACE_REFUSED" });
  assert.throws(() => s.host.createWorkspace("p4"), { code: "WORKSPACE_REFUSED" }, "ids that differ only in case would share folders");
  await s.cleanup();
});

test("only a real folder under workspaces can be registered", async () => {
  const s = setup();
  const workspaces = join(s.root, "workspaces");
  mkdirSync(join(workspaces, "good"), { recursive: true });
  writeFileSync(join(workspaces, "file.txt"), "x");
  mkdirSync(join(s.dir, "real"));
  mkdirSync(join(s.root, "other"));
  symlinkSync(join(s.dir, "real"), join(workspaces, "link"), "junction");
  mkdirSync(join(s.dir, "real", "inner"));
  for (const path of [
    REPO, join(s.dir, "real"), s.root, workspaces, join(s.root, "other"), join(workspaces, "missing"), join(workspaces, "file.txt"),
    join(workspaces, "link"), join(workspaces, "link", "inner"), join(workspaces, "good", "..", "..", "other"), "relative/folder", "good",
  ]) {
    assert.throws(() => s.host.registerWorkspace("P1", path), { code: "WORKSPACE_REFUSED" }, path);
    assert.equal(s.host.inspectWorkspace(path).ok, false, path);
  }
  assert.deepEqual(s.host.inspectWorkspace(join(workspaces, "good")), { ok: true, problems: [] });
  assert.equal(s.host.registerWorkspace("P1", join(workspaces, "good")), join(workspaces, "good"));
  await s.cleanup();
});

test("a folder that fails inspection is refused, with the reasons", async () => {
  const s = setup();
  const workspaces = join(s.root, "workspaces");
  mkdirSync(join(workspaces, "a", "deep"), { recursive: true });
  mkdirSync(join(workspaces, "b", ".git"), { recursive: true });
  mkdirSync(join(workspaces, "c"));
  writeFileSync(join(s.dir, "o.txt"), "o");
  symlinkSync(s.dir, join(workspaces, "a", "deep", "j"), "junction");
  linkSync(join(s.dir, "o.txt"), join(workspaces, "c", "h.txt"));
  for (const name of ["a", "b", "c"]) {
    assert.ok(s.host.inspectWorkspace(join(workspaces, name)).problems.length > 0, name);
    assert.throws(() => s.host.registerWorkspace("P1", join(workspaces, name)), { code: "WORKSPACE_REFUSED" }, name);
  }
  assert.equal(s.host.workspaceOf("P1"), null);
  assert.ok(s.host.records({ projectId: "P1" }).some((r) => r.kind === "refusal" && r.outcome === "WORKSPACE_REFUSED"));
  await s.cleanup();
});

test("registrations do not overlap, and a project has one workspace", async () => {
  const s = setup();
  const workspaces = join(s.root, "workspaces");
  mkdirSync(join(workspaces, "a", "inner"), { recursive: true });
  mkdirSync(join(workspaces, "ab"));
  s.host.registerWorkspace("P1", join(workspaces, "a"));
  for (const path of [join(workspaces, "a"), join(workspaces, "A"), join(workspaces, "a", "inner")]) {
    assert.throws(() => s.host.registerWorkspace("P2", path), { code: "WORKSPACE_REFUSED" }, path);
  }
  assert.throws(() => s.host.registerWorkspace("P1", join(workspaces, "ab")), { code: "WORKSPACE_REFUSED" });
  s.host.registerWorkspace("P2", join(workspaces, "ab"));
  s.host.unregisterWorkspace("P1");
  s.host.registerWorkspace("P3", join(workspaces, "a", "inner"));
  assert.throws(() => s.host.registerWorkspace("P1", join(workspaces, "a")), { code: "WORKSPACE_REFUSED" }, "a parent of a registration");
  await s.cleanup();
});

test("selectableFolders lists the folders under workspaces that no registration covers", async () => {
  const s = setup();
  s.host.createWorkspace("P1");
  mkdirSync(join(s.root, "workspaces", "free"));
  writeFileSync(join(s.root, "workspaces", "note.txt"), "x");
  symlinkSync(s.dir, join(s.root, "workspaces", "j"), "junction");
  assert.deepEqual(s.host.selectableFolders(), [join(s.root, "workspaces", "free")]);
  s.host.unregisterWorkspace("P1");
  assert.equal(s.host.workspaceOf("P1"), null);
  assert.deepEqual(s.host.selectableFolders(), [join(s.root, "workspaces", "P1"), join(s.root, "workspaces", "free")]);
  await s.cleanup();
});

test("permissions start at the role ceiling and settings only take away from it, persistently", async () => {
  const s = setup();
  assert.deepEqual(s.host.permissions("P1"), ROLE_CEILING);
  s.host.restrict("P1", "implementer", { terminal: "verify" });
  s.host.restrict("P1", "implementer", { browser: false });
  s.host.restrict("P1", "architect", { workspace: "none" });
  const expected = { workspace: "write", terminal: "verify", browser: false };
  assert.deepEqual(s.host.permissions("P1").implementer, expected);
  assert.deepEqual(s.open().permissions("P1").implementer, expected, "settings persist");
  assert.equal(s.host.permissions("P1").architect.workspace, "none");
  assert.deepEqual(s.host.permissions("P2"), ROLE_CEILING, "settings belong to one project");
  s.host.restrict("P1", "implementer", { terminal: "develop" });
  assert.equal(s.host.permissions("P1").implementer.terminal, "develop", "a restriction can be lifted, up to the ceiling");
  await s.cleanup();
});

test("a setting above the ceiling, or not a permission at all, is refused and changes nothing", async () => {
  const s = setup();
  for (const [role, change] of [
    ["architect", { workspace: "write" }], ["architect", { terminal: "verify" }], ["architect", { browser: true }],
    ["reviewer", { workspace: "write" }], ["reviewer", { terminal: "develop" }],
    ["implementer", { workspace: "admin" }], ["implementer", { network: true }], ["owner", { browser: false }],
  ] as const) {
    assert.throws(() => s.host.restrict("P1", role as "reviewer", change as object), { code: "PERMISSION_DENIED" }, `${role} ${JSON.stringify(change)}`);
  }
  assert.deepEqual(s.host.permissions("P1"), ROLE_CEILING);
  await s.cleanup();
});
