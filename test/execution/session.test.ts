// What a session may do with files, per role, and when a session cannot be opened at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROLE_CEILING } from "../../src/execution/types.ts";
import { owner, setup } from "./helpers.ts";

const FILES = { "src/a.js": "export const a = 1;\n", "README.md": "hello\n" };

function project(options: Parameters<typeof setup>[0] = {}) {
  const s = setup(options);
  const ws = s.host.createWorkspace("P1", FILES);
  return { ...s, ws };
}

test("an implementer reads, writes and deletes in the workspace itself, and each change is recorded", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  assert.equal(session.root, s.ws);
  assert.deepEqual(session.permissions, ROLE_CEILING.implementer);
  const before = session.digest();
  assert.deepEqual(session.listFiles(), ["README.md", "src/a.js"]);
  assert.equal(session.readFile("src\\a.js"), FILES["src/a.js"]);
  session.writeFile("new/deep/b.txt", "B");
  assert.equal(readFileSync(join(s.ws, "new", "deep", "b.txt"), "utf8"), "B");
  session.writeFile("README.md", "changed");
  session.deleteFile("src/a.js");
  assert.equal(existsSync(join(s.ws, "src", "a.js")), false);
  assert.notEqual(session.digest(), before);
  const records = s.host.records({ projectId: "P1", runId: "RUN-P1-implementer" });
  assert.deepEqual(records.map((r) => r.kind), ["session", "file-write", "file-write", "file-delete"]);
  assert.equal(records[0]!.outcome, "running");
  assert.equal(records[0]!.endedAt, null);
  for (const r of records) assert.deepEqual([r.projectId, r.assignmentId, r.role], ["P1", "A-1", "implementer"]);
  assert.match(records[1]!.summary, /new\/deep\/b\.txt/);
  await session.close();
  const ended = s.host.records({ kind: "session" })[0]!;
  assert.equal(ended.outcome, "closed");
  assert.notEqual(ended.endedAt, null);
  assert.equal(existsSync(join(s.root, "runs", "RUN-P1-implementer")), false);
  await s.cleanup();
});

test("an architect reads only: writes and deletes are refused and recorded", async () => {
  const s = project();
  const session = await s.host.openSession(owner("P1", "architect"));
  assert.equal(session.readFile("README.md"), "hello\n");
  assert.throws(() => session.writeFile("x.txt", "x"), { code: "PERMISSION_DENIED" });
  assert.throws(() => session.deleteFile("README.md"), { code: "PERMISSION_DENIED" });
  assert.equal(existsSync(join(s.ws, "x.txt")), false);
  assert.equal(readFileSync(join(s.ws, "README.md"), "utf8"), "hello\n");
  assert.equal(s.host.records({ kind: "refusal" }).filter((r) => r.outcome === "PERMISSION_DENIED" && r.role === "architect").length, 2);
  await s.cleanup();
});

test("a reviewer gets its own copy of the workspace and cannot change it through the session", async () => {
  const s = project();
  const session = await s.host.openSession(owner("P1", "reviewer"));
  assert.notEqual(session.root, s.ws);
  assert.ok(session.root.startsWith(join(s.root, "runs", "RUN-P1-reviewer")));
  assert.deepEqual(session.listFiles(), ["README.md", "src/a.js"]);
  assert.throws(() => session.writeFile("README.md", "x"), { code: "PERMISSION_DENIED" });
  assert.throws(() => session.deleteFile("README.md"), { code: "PERMISSION_DENIED" });
  writeFileSync(join(s.ws, "README.md"), "changed under the reviewer");
  assert.equal(session.readFile("README.md"), "hello\n", "the copy is what was there when the session opened");
  assert.equal(s.host.records({ kind: "refusal" }).length, 2);
  const root = session.root;
  await session.close();
  assert.equal(existsSync(root), false);
  const changes = s.host.records({ kind: "workspace-changed" });
  assert.equal(changes.length, 1);
  assert.equal(changes[0]!.role, "reviewer");
  assert.equal(changes[0]!.outcome, "changed");
  await s.cleanup();
});

test("an unchanged workspace leaves no change record when the reviewer is done", async () => {
  const s = project();
  const session = await s.host.openSession(owner("P1", "reviewer"));
  await session.close();
  assert.equal(s.host.records({ kind: "workspace-changed" }).length, 0);
  await s.cleanup();
});

test("bad paths, folders, missing files and links planted after opening are refused", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  mkdirSync(join(s.dir, "outside"));
  writeFileSync(join(s.dir, "outside", "secret.txt"), "SECRET");
  for (const path of ["../execution.db", join(s.dir, "outside", "secret.txt"), "src/../../x", ".git/config", "README.md:ads", "README.md.", "NUL"]) {
    assert.throws(() => session.readFile(path), { code: "PATH_REFUSED" }, path);
    assert.throws(() => session.writeFile(path, "x"), { code: "PATH_REFUSED" }, path);
    assert.throws(() => session.deleteFile(path), { code: "PATH_REFUSED" }, path);
  }
  for (const path of ["src", "missing.txt", "README.md/child"]) {
    assert.throws(() => session.readFile(path), { code: "PATH_REFUSED" }, path);
    assert.throws(() => session.deleteFile(path), { code: "PATH_REFUSED" }, path);
  }
  assert.throws(() => session.writeFile("src", "x"), { code: "PATH_REFUSED" });
  symlinkSync(join(s.dir, "outside"), join(s.ws, "j"), "junction");
  linkSync(join(s.dir, "outside", "secret.txt"), join(s.ws, "h.txt"));
  for (const path of ["j/secret.txt", "h.txt"]) {
    assert.throws(() => session.readFile(path), { code: "PATH_REFUSED" }, path);
    assert.throws(() => session.writeFile(path, "overwritten"), { code: "PATH_REFUSED" }, path);
    assert.throws(() => session.deleteFile(path), { code: "PATH_REFUSED" }, path);
  }
  assert.throws(() => session.writeFile("j/new.txt", "x"), { code: "PATH_REFUSED" });
  assert.equal(readFileSync(join(s.dir, "outside", "secret.txt"), "utf8"), "SECRET");
  assert.equal(existsSync(join(s.dir, "outside", "new.txt")), false);
  assert.ok(s.host.records({ kind: "refusal" }).some((r) => r.outcome === "PATH_REFUSED"));
  await s.cleanup();
});

test("a file beyond the size limit is neither written nor read", async () => {
  const s = project({ maxFileBytes: 100 });
  const session = await s.host.openSession(owner());
  assert.throws(() => session.writeFile("big.txt", "x".repeat(101)), { code: "LIMIT_REACHED" });
  writeFileSync(join(s.ws, "big.txt"), "x".repeat(101));
  assert.throws(() => session.readFile("big.txt"), { code: "LIMIT_REACHED" });
  await s.cleanup();
});

/** The workspace is still one a session can be opened on: what the writes left passes the inspection. */
async function stillAccepted(s: ReturnType<typeof project>): Promise<void> {
  await (await s.host.openSession(owner("P1", "architect", "RUN-after"))).close();
}

test("a write whose name or depth the inspection would refuse afterwards is refused before anything is written", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  for (const path of [`${"d/".repeat(32)}x`, "git~1000000", "src/GIT~123456/x"]) {
    assert.throws(() => session.writeFile(path, "x"), { code: "PATH_REFUSED" }, path);
  }
  assert.equal(existsSync(join(s.ws, "d")), false, "no folder of a refused write is left");
  session.writeFile(`${"d/".repeat(31)}x`, "as deep as a workspace may be");
  await stillAccepted(s);
  await s.cleanup();
});

test("a write past the workspace's own count or size of files is refused, and one that adds nothing is not", async () => {
  const s = project({ maxWorkspaceFiles: 6, maxWorkspaceBytes: 100 }); // already there: README.md, src, src/a.js
  const session = await s.host.openSession(owner());
  const used = Buffer.byteLength(FILES["README.md"]) + Buffer.byteLength(FILES["src/a.js"]);
  assert.throws(() => session.writeFile("big.txt", "x".repeat(101 - used)), { code: "LIMIT_REACHED" });
  assert.equal(existsSync(join(s.ws, "big.txt")), false);
  session.writeFile("big.txt", "x".repeat(100 - used)); // exactly at the size limit
  assert.throws(() => session.writeFile("one/more.txt", "x"), { code: "LIMIT_REACHED" });
  session.writeFile("big.txt", "x".repeat(50)); // shrinking
  session.writeFile("new/b.txt", ""); // entries: README.md, src, src/a.js, big.txt, new, new/b.txt
  assert.throws(() => session.writeFile("c.txt", ""), { code: "LIMIT_REACHED" }, "a seventh entry");
  assert.throws(() => session.writeFile("x/y/z.txt", ""), { code: "LIMIT_REACHED" });
  assert.equal(existsSync(join(s.ws, "x")), false);
  session.writeFile("README.md", "replaced"); // no new entry
  assert.ok(s.host.records({ kind: "refusal" }).some((r) => r.outcome === "LIMIT_REACHED"), "the refusals are on record");
  await stillAccepted(s);
  await s.cleanup();
});

test("no session without a workspace that passes inspection now", async () => {
  const s = project();
  await assert.rejects(s.host.openSession(owner("P2")), { code: "WORKSPACE_REFUSED" });
  symlinkSync(s.dir, join(s.ws, "j"), "junction");
  await assert.rejects(s.host.openSession(owner()), { code: "WORKSPACE_REFUSED" });
  await assert.rejects(s.host.openSession(owner("P1", "reviewer")), { code: "WORKSPACE_REFUSED" });
  rmSync(join(s.ws, "j"), { recursive: true });
  renameSync(s.ws, join(s.dir, "moved"));
  symlinkSync(join(s.dir, "moved"), s.ws, "junction");
  await assert.rejects(s.host.openSession(owner()), { code: "WORKSPACE_REFUSED" }, "the folder was replaced by a junction");
  assert.equal(s.host.activeSessions().length, 0);
  assert.ok(s.host.records({ kind: "refusal", projectId: "P1" }).length >= 3);
  await s.cleanup();
});

test("owners that are not well formed, a run already open, too many sessions and an aborted signal are refused", async () => {
  const s = project({ maxSessionsPerProject: 2 });
  await assert.rejects(s.host.openSession({ ...owner(), runId: "../../x" }), { code: "PATH_REFUSED" });
  await assert.rejects(s.host.openSession({ ...owner(), assignmentId: "a/b" }), { code: "PATH_REFUSED" });
  await assert.rejects(s.host.openSession({ ...owner(), role: "admin" as "implementer" }), { code: "PERMISSION_DENIED" });
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(s.host.openSession(owner(), { signal: aborted.signal }), { code: "EXECUTION_CANCELLED" });
  const first = await s.host.openSession(owner());
  await assert.rejects(s.host.openSession(owner()), { code: "LIMIT_REACHED" }, "the same run twice");
  await s.host.openSession(owner("P1", "reviewer"));
  await assert.rejects(s.host.openSession(owner("P1", "architect")), { code: "LIMIT_REACHED" });
  await first.close();
  await s.host.openSession(owner("P1", "architect"));
  await s.cleanup();
});

test("after close everything is refused, and closing twice is harmless", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  await session.close();
  await session.close();
  const closed = { code: "SESSION_CLOSED" };
  assert.throws(() => session.digest(), closed);
  assert.throws(() => session.listFiles(), closed);
  assert.throws(() => session.readFile("README.md"), closed);
  assert.throws(() => session.writeFile("x", "x"), closed);
  assert.throws(() => session.deleteFile("README.md"), closed);
  assert.throws(() => session.evidence(), closed);
  await assert.rejects(session.run({ tool: "node-test" }), closed);
  await assert.rejects(session.startServer({ script: "src/a.js" }), closed);
  await assert.rejects(session.git({ op: "status" }), closed);
  await assert.rejects(session.openBrowser(), closed);
  await s.cleanup();
});

test("restrictions apply to new sessions and to the ones already open", async () => {
  const s = project();
  const session = await s.host.openSession(owner());
  s.host.restrict("P1", "implementer", { workspace: "read" });
  assert.equal(session.permissions.workspace, "read");
  assert.throws(() => session.writeFile("x", "x"), { code: "PERMISSION_DENIED" });
  s.host.restrict("P1", "implementer", { workspace: "none" });
  assert.throws(() => session.readFile("README.md"), { code: "PERMISSION_DENIED" });
  assert.throws(() => session.listFiles(), { code: "PERMISSION_DENIED" });
  await session.close();
  s.host.restrict("P1", "implementer", { workspace: "write" });
  const again = await s.host.openSession(owner());
  again.writeFile("x", "x");
  await s.cleanup();
});
