// NEXUS-09C.3 (independent review, F-1): while a switch has left the workspace holding files of both branches, nothing is
// run or changed in it, in sessions that were already open as much as in new ones, until the owner chooses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { owner, setup, until } from "./helpers.ts";

const SERVER = "require('node:http').createServer((q, r) => r.end()).listen(0, '127.0.0.1', function () { console.log(`http://127.0.0.1:${this.address().port}\\n`); });";
const BOTH = /holds files of both/;
const names = Array.from({ length: 600 }, (_, i) => `f${i}`);

test("D-3: a mixed workspace stops every session's programs, writes and commits until the owner chooses", { timeout: 300_000 }, async () => {
  const s = setup();
  try {
    const ws = s.host.createWorkspace("P1", { "package.json": "{}", "ok.cjs": "console.log('ran');\n", "server.cjs": SERVER, "a.test.cjs": "require('node:test').test('a', () => {});\n" });
    const session = await s.host.openSession(owner());
    const all = (text: string): void => { for (const n of names) writeFileSync(join(ws, n), text); };
    const ok = async (op: Parameters<typeof session.git>[0]): Promise<void> => { const r = await session.git(op); assert.equal(r.outcome, "succeeded", r.stderr); };
    const read = (name: string): string => { try { return readFileSync(join(ws, name), "utf8"); } catch { return ""; } };
    all("main\n");
    await ok({ op: "init" });
    await ok({ op: "commit", message: "main" });
    await ok({ op: "branch-create", name: "other" });
    await ok({ op: "switch", name: "other" });
    all("other\n");
    await ok({ op: "commit", message: "other" });
    // Open before anything goes wrong: another run of the implementer, and a reviewer.
    const second = await s.host.openSession(owner("P1", "implementer", "RUN-SECOND"));
    const reviewer = await s.host.openSession(owner("P1", "reviewer", "RUN-REVIEW"));
    await second.startServer({ script: "server.cjs" });
    const servers = (): string[] => s.host.records({ projectId: "P1", kind: "process" }).filter((r) => r.summary.startsWith("server ")).map((r) => r.outcome);
    assert.deepEqual(servers(), ["running"]);

    // The store of kept copies stops being usable once the switch is part way.
    const keep = join(s.root, "switch-kept", "P1");
    let queued: Promise<unknown> | null = null, over = false;
    const watch = (): void => {
      if (over || queued) return;
      if (names.some((n, i) => i % 25 === 0 && read(n) === "main\n")) {
        try {
          renameSync(keep, `${keep}-away`);
          writeFileSync(keep, "retention unavailable");
          // A program asked for while the switch is still being written.
          queued = second.run({ tool: "node-script", script: "ok.cjs" }).then(() => "ran", (e: Error) => e.message);
        } catch { /* the next turn */ }
      }
      if (!queued) setImmediate(watch);
    };
    setImmediate(watch);
    await assert.rejects(session.git({ op: "switch", name: "main" }), /could not be put back/);
    over = true;
    assert.match(String(await queued), BOTH, "a program that was waiting for the switch is not started");
    assert.ok(names.some((n) => read(n) === "main\n") && names.some((n) => read(n) === "other\n"), "the workspace holds both");
    await until(() => !servers().includes("running"), 30_000);

    const before = names.map(read);
    for (const open of [session, second, reviewer]) {
      await assert.rejects(open.run({ tool: "node-test", files: ["a.test.cjs"] }), BOTH);
      await assert.rejects(open.startServer({ script: "server.cjs" }), BOTH);
      assert.ok(open.listFiles().includes("ok.cjs"), "reading goes on");
      assert.equal((await open.git({ op: "status" })).outcome, "succeeded");
    }
    for (const open of [session, second]) {
      await assert.rejects(open.git({ op: "commit", message: "mixture" }), BOTH);
      await assert.rejects(open.git({ op: "switch", name: "other" }), BOTH);
      assert.throws(() => open.writeFile("new.txt", "x"), BOTH);
      assert.throws(() => open.deleteFile("f0"), BOTH);
    }
    await assert.rejects(s.host.openSession(owner("P1", "implementer", "RUN-NEW")), BOTH);
    assert.deepEqual(names.map(read), before);

    await s.host.resolveSwitch("P1", "other");
    second.writeFile("new.txt", "x");
    assert.equal((await second.run({ tool: "node-script", script: "ok.cjs" })).outcome, "succeeded");
    await session.close(); await second.close(); await reviewer.close();
  } finally { await s.cleanup(); }
});
