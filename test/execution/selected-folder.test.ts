// Requirement A: a project folder the owner selects, anywhere on this computer, is used where it is. Nothing of it is copied, moved,
// created or reorganised; its version control and installed dependencies are not looked into; it is remembered; and a folder that is not
// there is refused in plain words, with no other folder used in its place. Disposable folders only; no provider and no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NexusError } from "../../src/errors.ts";
import { listFolders, lookAtFolder } from "../../src/execution/selected.ts";
import { namedStreamsOutside } from "../../src/execution/streams.ts";
import { digestTree, inPassedOver, inPassedOverDirectory, isSelectedRoot, listTree } from "../../src/execution/workspace.ts";
import { owner, setup } from "./helpers.ts";

/** An existing codebase: sources, a repository with history, and installed dependencies. */
function codebase(dir: string, name = "my-app"): string {
  const root = join(dir, name);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".git", "objects", "ab"), { recursive: true });
  mkdirSync(join(root, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# My app\n");
  writeFileSync(join(root, "src", "index.js"), "export const one = 1;\n");
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(root, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  writeFileSync(join(root, ".git", "objects", "ab", "cdef"), "history");
  writeFileSync(join(root, "node_modules", "left-pad", "index.js"), "module.exports = () => '';\n");
  return root;
}

/** Every file under `root` with its bytes and its time of last change: what "left as it was" is checked against. */
function everything(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const visit = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name), rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) { found.set(`${rel}/`, "folder"); visit(full, `${rel}/`); }
      else found.set(rel, `${readFileSync(full).toString("hex")} @${statSync(full).mtimeMs}`);
    }
  };
  visit(root, "");
  return found;
}

const refusal = async (work: () => unknown): Promise<NexusError> => {
  try { await work(); } catch (e) { assert.ok(e instanceof NexusError, String(e)); return e; }
  return assert.fail("it was not refused");
};

test("an existing codebase is used where it is: nothing is copied, moved, created or changed, and its repository is not looked into", async () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    const before = everything(root);
    const used = await t.host.registerSelectedWorkspace("P1", root);
    assert.equal(used.toLowerCase(), root.toLowerCase(), "the folder itself, not a copy");
    assert.equal(t.host.workspaceOf("P1"), used);
    assert.equal(t.host.isSelected("P1"), true);
    assert.ok(isSelectedRoot(used));
    assert.deepEqual(everything(root), before, "every file, the repository and the dependencies are as they were");
    assert.deepEqual(readdirSync(join(t.root, "workspaces")), [], "nothing was made in NEXUS's own workspace folder");
    // What NEXUS reads of it: the work, not the repository and not the dependencies.
    assert.deepEqual([...(await t.host.workspaceFiles("P1")).keys()].sort(), ["README.md", "src/index.js"]);
    assert.deepEqual(listTree(used), ["README.md", "src/index.js"]);
    const digest = await t.host.workspaceDigest("P1");
    writeFileSync(join(root, ".git", "index"), "the owner committed something");
    writeFileSync(join(root, "node_modules", "left-pad", "more.js"), "x");
    assert.equal(await t.host.workspaceDigest("P1"), digest, "the owner's own commits and installs are not changes to the work");
    writeFileSync(join(root, "src", "index.js"), "export const one = 2;\n");
    assert.notEqual(await t.host.workspaceDigest("P1"), digest, "a change to the work is seen");
    // Taking it away leaves the folder as it is, and the names are treated as everywhere else again.
    const kept = everything(root);
    t.host.unregisterWorkspace("P1");
    assert.equal(t.host.workspaceOf("P1"), null);
    assert.equal(isSelectedRoot(used), false);
    assert.deepEqual(everything(root), kept);
  } finally { await t.cleanup(); }
});

test("NEXUS's own workspaces are as they were: git data is still refused there, and a selected folder is never one of them", async () => {
  const t = setup();
  try {
    const managed = t.host.createWorkspace("P1", { "a.txt": "a" });
    assert.equal(t.host.isSelected("P1"), false);
    assert.equal(isSelectedRoot(managed), false);
    mkdirSync(join(managed, ".git"));
    writeFileSync(join(managed, ".git", "HEAD"), "x");
    const e = await refusal(() => t.host.openSession(owner("P1")));
    assert.equal(e.code, "WORKSPACE_REFUSED");
    assert.match(e.message, /git data is not allowed inside a workspace/);
    // One of NEXUS's own folders is not taken as a selected one, by its path either.
    const again = join(t.root, "workspaces", "other");
    mkdirSync(again);
    assert.match((await refusal(() => t.host.registerSelectedWorkspace("P2", again))).message, /one of NEXUS's own workspace folders/);
    assert.equal(t.host.workspaceOf("P2"), null);
  } finally { await t.cleanup(); }
});

test("a folder that cannot be used is refused in plain words, and nothing is registered in its place", async () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    const said = async (path: string) => { const e = await refusal(() => t.host.registerSelectedWorkspace("P1", path)); assert.equal(t.host.workspaceOf("P1"), null, path); return e; };
    let e = await said(join(t.dir, "not-there"));
    assert.equal(e.code, "FOLDER_MISSING");
    assert.match(e.message, /There is no folder at .*not-there\. It may have been moved, renamed or deleted\./);
    e = await said(join(root, "README.md"));
    assert.equal(e.code, "NOT_A_FOLDER");
    assert.match(e.message, /is a file, not a folder/);
    assert.equal((await said("projects\\my-app")).code, "PATH_INVALID");
    assert.equal((await said("")).code, "PATH_INVALID");
    assert.equal((await said("\\\\server\\share\\app")).code, "PATH_INVALID");
    if (process.platform === "win32") {
      const free = "ZYXWVUTSRQ".split("").find((letter) => !existsSync(`${letter}:\\`));
      if (free) {
        e = await said(`${free}:\\Projects\\my-app`);
        assert.equal(e.code, "DRIVE_UNAVAILABLE");
        assert.match(e.message, new RegExp(`Drive ${free}: is not available on this computer right now`));
      }
      // Reached through a link: refused, and the real place is named.
      const link = join(t.dir, "linked");
      symlinkSync(root, link, "junction");
      e = await said(link);
      assert.equal(e.code, "FOLDER_IS_LINK");
    }
    // NEXUS's own records, and the folder that holds them.
    assert.match((await said(t.root)).message, /where NEXUS keeps its own records/);
    assert.match((await said(t.dir)).message, /where NEXUS keeps its own records/);
    // A link inside the folder: the inspection every workspace passes.
    if (process.platform === "win32") {
      const holed = codebase(t.dir, "holed");
      symlinkSync(root, join(holed, "src", "elsewhere"), "junction");
      e = await said(holed);
      assert.equal(e.code, "WORKSPACE_REFUSED");
      assert.match(e.message, /cannot be used as it is: a symbolic link or junction: src\/elsewhere/);
      assert.equal(isSelectedRoot(holed), false, "a folder that was not taken is not left marked");
    }
    // Two projects cannot work in the same files.
    await t.host.registerSelectedWorkspace("P2", root);
    for (const path of [root, join(root, "src")]) {
      e = await refusal(() => t.host.registerSelectedWorkspace("P3", path));
      assert.match(e.message, /is, holds or is inside the folder of another project/);
    }
    assert.equal(t.host.workspaceOf("P3"), null);
  } finally { await t.cleanup(); }
});

test("the selection is remembered across a restart, and a folder that goes missing is said to be missing: no other is used", async () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    const used = await t.host.registerSelectedWorkspace("P1", root);
    await t.host.close();
    const host = t.open();
    assert.equal(host.workspaceOf("P1"), used, "the same folder after a restart");
    assert.equal(host.isSelected("P1"), true);
    let session = await host.openSession(owner("P1"));
    assert.equal(session.root, used, "the implementer works in the folder itself");
    assert.deepEqual(session.listFiles(), ["README.md", "src/index.js"]);
    await session.close();
    // The folder is moved away (as a drive that is unplugged would take it).
    const away = join(t.dir, "moved-away");
    renameSync(root, away);
    const e = await refusal(() => host.openSession(owner("P1")));
    assert.equal(e.code, "WORKSPACE_REFUSED");
    assert.match(e.message, /There is no folder at .*my-app\. It may have been moved, renamed or deleted\./);
    assert.equal(host.workspaceOf("P1"), used, "the record still names the folder the owner chose");
    assert.deepEqual(readdirSync(join(t.root, "workspaces")), [], "no folder was made to stand in for it");
    assert.equal(existsSync(root), false, "and none was made at its place");
    // Put back, it is used again as it is.
    renameSync(away, root);
    session = await host.openSession(owner("P1"));
    assert.equal(session.root, used);
    await session.close();
  } finally { await t.cleanup(); }
});

test("each role keeps its access in a selected folder, and NEXUS's own programs and git stay out of it", async () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    const used = await t.host.registerSelectedWorkspace("P1", root);
    const before = everything(root);
    // Architect: reads, writes nothing.
    const architect = await t.host.openSession(owner("P1", "architect"));
    assert.equal(architect.readFile("README.md"), "# My app\n");
    assert.throws(() => architect.writeFile("plan.md", "x"), (e: NexusError) => e.code === "PERMISSION_DENIED");
    await architect.close();
    // Reviewer: a read-only copy of the work, without the repository and the dependencies; the folder itself is not its to write.
    const reviewer = await t.host.openSession(owner("P1", "reviewer"));
    assert.notEqual(reviewer.root, used);
    assert.deepEqual(reviewer.listFiles(), ["README.md", "src/index.js"]);
    assert.equal(existsSync(join(reviewer.root, ".git")), false);
    assert.equal(existsSync(join(reviewer.root, "node_modules")), false);
    assert.throws(() => reviewer.writeFile("src/index.js", "x"), (e: NexusError) => e.code === "PERMISSION_DENIED");
    await reviewer.close();
    assert.deepEqual(new Map([...everything(root)].filter(([path]) => !path.startsWith(".nexus/"))), before, "reading and reviewing changed nothing of the owner's");
    // Implementer: writes the work, in the folder itself; not the repository, not the dependencies.
    const implementer = await t.host.openSession(owner("P1", "implementer"));
    assert.equal(implementer.root, used);
    implementer.writeFile("src/two.js", "export const two = 2;\n");
    assert.equal(readFileSync(join(root, "src", "two.js"), "utf8"), "export const two = 2;\n");
    for (const path of [".git/config", ".git/hooks/pre-commit", "node_modules/left-pad/index.js", "packages/a/node_modules/x.js"]) {
      assert.throws(() => implementer.writeFile(path, "x"), (e: NexusError) => e.code === "PATH_REFUSED", path);
    }
    assert.throws(() => implementer.writeFile("../outside.txt", "x"), (e: NexusError) => e.code === "PATH_REFUSED");
    // NEXUS's confined terminal and its own git are not brought into the owner's folder.
    let e = await refusal(() => implementer.run({ tool: "node-script", script: "src/index.js" }));
    assert.equal(e.code, "COMMAND_REFUSED");
    assert.match(e.message, /does not run in a project folder you selected/);
    for (const op of [{ op: "init" as const }, { op: "commit" as const, message: "x" }, { op: "switch" as const, name: "other" }]) {
      e = await refusal(() => implementer.git(op));
      assert.equal(e.code, "COMMAND_REFUSED");
      assert.match(e.message, /its version control is yours, and NEXUS leaves it as it is/);
    }
    await implementer.close();
    const after = everything(root);
    assert.equal(after.get("src/two.js")?.startsWith(Buffer.from("export const two = 2;\n").toString("hex")), true);
    after.delete("src/two.js");
    assert.deepEqual(new Map([...after].filter(([path]) => !path.startsWith(".nexus/"))), before, "but for the one file written, the folder, its repository and its dependencies are as they were");
    assert.equal(existsSync(join(t.root, "git", "P1.git")), false, "no repository of NEXUS's own was made for it");
  } finally { await t.cleanup(); }
});

test("a selected folder is held to its own limits, counted without what NEXUS does not look into", async () => {
  const t = setup({ maxSelectedFiles: 6, maxWorkspaceFiles: 2 });
  try {
    const root = codebase(t.dir);
    // Three entries of the work (README.md, src, src/index.js); the repository and the dependencies hold more and are not counted.
    for (let i = 0; i < 20; i++) writeFileSync(join(root, "node_modules", "left-pad", `f${i}.js`), "x");
    await t.host.registerSelectedWorkspace("P1", root);
    t.host.unregisterWorkspace("P1");
    for (let i = 0; i < 4; i++) writeFileSync(join(root, "src", `more${i}.js`), "x");
    const e = await refusal(() => t.host.registerSelectedWorkspace("P1", root));
    assert.equal(e.code, "WORKSPACE_REFUSED");
    assert.match(e.message, /cannot be used as it is: more than 6 entries\. Counted without version-control data and installed dependencies/);
  } finally { await t.cleanup(); }
});

test("a path the owner types is looked at as it is, and Browse lists only the names of folders on this computer", () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    const look = lookAtFolder(`  ${root}\\  `);
    assert.equal(look.ok, true);
    assert.equal(look.ok && look.path.toLowerCase(), root.toLowerCase());
    for (const given of [undefined, 7, "", "   ", "a\0b"]) assert.equal(lookAtFolder(given).ok, false);
    const listing = listFolders(root);
    assert.equal(listing.problem, null);
    assert.deepEqual(listing.folders, [".git", "node_modules", "src"], "folders only: README.md is not listed");
    assert.equal(listing.parent?.toLowerCase(), t.dir.toLowerCase());
    assert.ok(listing.drives.length > 0);
    const top = listFolders("");
    assert.equal(top.path, null);
    assert.deepEqual(top.folders, []);
    const missing = listFolders(join(t.dir, "nope"));
    assert.match(missing.problem ?? "", /There is no folder at/);
    assert.deepEqual(missing.folders, []);
  } finally { void t.cleanup(); }
});

test("named data streams are still looked for in a selected folder, but not in what NEXUS does not look into", () => {
  const folder = "C:\\Work\\my-app";
  const listing = [
    " Volume in drive C has no label.", "", ` Directory of ${folder}`, "",
    "21/12/2026  10:00                12 README.md", "                                  26 README.md:Zone.Identifier:$DATA",
    "", ` Verzeichnis von ${folder}\\src`, "", "21/12/2026  10:00                 5 a.js", "                                   7 a.js:hidden:$DATA",
    "", ` Directory of ${folder}\\node_modules\\left-pad`, "", "                                   9 index.js:Zone.Identifier:$DATA",
    "", ` Directory of ${folder}\\.git`, "", "                                   9 HEAD:x:$DATA",
  ].join("\r\n");
  assert.deepEqual(namedStreamsOutside(listing, folder), ["README.md:Zone.Identifier", "src/a.js:hidden"]);
  assert.equal(inPassedOver("packages/a/node_modules/x"), true);
  assert.equal(inPassedOver("src/git/notes.md"), false);
  assert.equal(inPassedOver(".github/workflows/ci.yml"), false, "only the exact names");
});

test("the digest of a selected folder is the digest of its work: equal to that of a copy without the repository", async () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    const plain = join(t.dir, "plain");
    mkdirSync(join(plain, "src"), { recursive: true });
    writeFileSync(join(plain, "README.md"), "# My app\n");
    writeFileSync(join(plain, "src", "index.js"), "export const one = 1;\n");
    const used = await t.host.registerSelectedWorkspace("P1", root);
    assert.equal(digestTree(used), digestTree(plain));
  } finally { await t.cleanup(); }
});

// Owner disposition D1: the exclusions are of directories. A file that merely has one of the names is part of the work.
test("D1: only real directories of the excluded names are passed over; a file of such a name is read, compared and writable like any other", async () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    writeFileSync(join(root, "venv"), "a file, not an environment\n");
    writeFileSync(join(root, "src", "node_modules"), "a file called node_modules\n");
    mkdirSync(join(root, "src", "__pycache__"));
    writeFileSync(join(root, "src", "__pycache__", "x.pyc"), "cache");
    const used = await t.host.registerSelectedWorkspace("P1", root);
    assert.deepEqual(listTree(used), ["README.md", "src/index.js", "src/node_modules", "venv"], "the two files are of the work; the directories are not");
    const digest = await t.host.workspaceDigest("P1");
    writeFileSync(join(root, "venv"), "changed\n");
    assert.notEqual(await t.host.workspaceDigest("P1"), digest, "a change to such a file is seen");
    const second = await t.host.workspaceDigest("P1");
    writeFileSync(join(root, "src", "__pycache__", "y.pyc"), "more cache");
    assert.equal(await t.host.workspaceDigest("P1"), second, "a change inside an excluded directory is outside the comparison");
    // Writing: the file may be written; nothing is written into a directory of such a name, there or still to be made.
    assert.equal(inPassedOverDirectory(used, "venv"), false);
    assert.equal(inPassedOverDirectory(used, "src/node_modules"), false);
    assert.equal(inPassedOverDirectory(used, "node_modules"), true, "the directory itself");
    assert.equal(inPassedOverDirectory(used, "src/__pycache__/z.pyc"), true);
    assert.equal(inPassedOverDirectory(used, "new/.venv/pyvenv.cfg"), true, "one that the write would make");
    const implementer = await t.host.openSession(owner("P1", "implementer"));
    implementer.writeFile("venv", "written by the implementer\n");
    assert.equal(readFileSync(join(root, "venv"), "utf8"), "written by the implementer\n");
    assert.throws(() => implementer.writeFile("src/__pycache__/z.pyc", "x"), (e: NexusError) => e.code === "PATH_REFUSED");
    assert.throws(() => implementer.writeFile("new/.venv/pyvenv.cfg", "x"), (e: NexusError) => e.code === "PATH_REFUSED");
    assert.equal(existsSync(join(root, "new")), false);
    await implementer.close();
    t.host.unregisterWorkspace("P1");
    // A FILE called .git (a worktree or submodule pointer) is not passed over: it is git data, refused as in every workspace.
    const pointer = codebase(t.dir, "pointer");
    rmSync(join(pointer, ".git"), { recursive: true });
    writeFileSync(join(pointer, ".git"), "gitdir: ../elsewhere\n");
    const e = await refusal(() => t.host.registerSelectedWorkspace("P2", pointer));
    assert.equal(e.code, "WORKSPACE_REFUSED");
    assert.match(e.message, /git data is not allowed inside a workspace: \.git/);
    // A stream on a file of such a name, in a folder that is looked at, is still found.
    const folder = "C:\\Work\\app";
    assert.deepEqual(namedStreamsOutside([` Directory of ${folder}`, "", "   5 venv:hidden:$DATA", "", ` Directory of ${folder}\\venv2\\node_modules`, "", "   5 a.js:hidden:$DATA"].join("\r\n"), folder), ["venv:hidden"]);
    assert.equal(inPassedOver("venv2/node_modules"), true);
  } finally { await t.cleanup(); }
});

// Owner disposition D4: what cannot be run in a selected folder is said to be not run, and so not verified.
test("D4: a command NEXUS cannot run in a selected folder is refused as not run and not verified, for tests as for scripts; the reviewer's copy is unaffected", async () => {
  const t = setup();
  try {
    const root = codebase(t.dir);
    await t.host.registerSelectedWorkspace("P1", root);
    const implementer = await t.host.openSession(owner("P1", "implementer"));
    for (const command of [{ tool: "node-test" as const }, { tool: "node-test" as const, files: ["src/index.js"] }, { tool: "node-script" as const, script: "src/index.js" }]) {
      const e = await refusal(() => implementer.run(command));
      assert.equal(e.code, "COMMAND_REFUSED");
      assert.match(e.message, /Nothing was run, so whatever this command or test was to show is NOT verified: report it as not run, never as passed\./);
    }
    const e = await refusal(() => implementer.startServer({ script: "src/index.js" }));
    assert.equal(e.code, "COMMAND_REFUSED");
    // The refusals are on the record of the run, where the owner can read them.
    const refusals = t.host.records({ projectId: "P1" }).filter((r) => r.kind === "refusal" && /NOT verified/.test(r.summary));
    assert.equal(refusals.length, 4);
    await implementer.close();
    // Reading git is still there; changing it is not (D4: the mutation restrictions stay).
    const reviewer = await t.host.openSession(owner("P1", "reviewer"));
    assert.equal((await refusal(() => reviewer.git({ op: "commit", message: "x" }))).code, "PERMISSION_DENIED");
    await reviewer.close();
  } finally { await t.cleanup(); }
});
