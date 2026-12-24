// NEXUS-08: a package of a large record is made a little at a time, so that NEXUS goes on answering while it is made, the
// emergency halt above all. What is in the package is the record as it stood when the export began.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { buildEvidencePackage, buildEvidencePackageAsync, type ExecutionSource } from "../../src/export/package.ts";
import { rig, SYNTHETIC_OWNER } from "../../testkit/rig.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { unzip } from "./helpers.ts";

const now = (): Date => new Date("2026-12-20T12:00:00Z");
const turn = (): Promise<void> => new Promise((done) => { setImmediate(done); });

/** A small project kept in a file, with something in each part of the record that is read per assignment. */
async function project(t: { dir: string }, assignments: number) {
  const r = rig({ path: join(t.dir, `nexus-${assignments}.db`) });
  for (let i = 0; i < assignments; i++) {
    const a = r.create(`synthetic ${i}`);
    r.engine.start(r.projectId, a.id);
    await r.engine.runToWait(r.projectId, a.id);
  }
  return r;
}
const file = (bytes: Buffer, name: string): string => unzip(bytes).get(name)!.toString("utf8");

test("the package made a little at a time is, byte for byte, the one made at once", async () => {
  const t = tempDir("export-");
  try {
    const r = await project(t, 3);
    const options = { db: r.db, projectId: r.projectId, keyDir: t.dir, now };
    const atOnce = buildEvidencePackage(options);
    const sliced = await buildEvidencePackageAsync(options);
    assert.equal(sliced.fileName, atOnce.fileName);
    assert.ok(sliced.bytes.equals(atOnce.bytes), "the two archives differ");
    assert.equal(sliced.manifest.digest, atOnce.manifest.digest);
    r.db.close();
  } finally { t.cleanup(); }
});

test("a halt is taken while a package is being made, and the package is the record as it stood before", async () => {
  const t = tempDir("export-");
  try {
    const r = await project(t, 3);
    const before = buildEvidencePackage({ db: r.db, projectId: r.projectId, now });
    let over = false;
    const made = buildEvidencePackageAsync({ db: r.db, projectId: r.projectId, now }).finally(() => { over = true; });
    await turn();
    assert.equal(over, false, "the loop turned while the package was being made");
    r.engine.halt(SYNTHETIC_OWNER, "while exporting");
    const after = await made;
    assert.equal(file(after.bytes, "evidence.json"), file(before.bytes, "evidence.json"));
    assert.equal(after.manifest.record.chain!.head, before.manifest.record.chain!.head);
    assert.ok(file(buildEvidencePackage({ db: r.db, projectId: r.projectId, now }).bytes, "evidence.json").includes("while exporting"));
    r.db.close(); // nothing of the export's own holds the database open
  } finally { t.cleanup(); }
});

test("the files of the execution record are read a few at a time", async () => {
  const t = tempDir("export-");
  try {
    const r = await project(t, 1);
    const run = (r.db.prepare("SELECT id FROM agent_runs ORDER BY rowid LIMIT 1").get() as { id: string }).id;
    const turns: number[] = [];
    let turned = 0, watching = true;
    const watch = (): void => { turned++; if (watching) setImmediate(watch); };
    setImmediate(watch);
    const execution: ExecutionSource = {
      host: {
        root: join(t.dir, "execution"),
        records: () => [],
        evidence: () => Array.from({ length: 5 }, (_, i) => ({ id: `EVD-${i}`, kind: "command", label: "node-test", file: `evidence/${r.projectId}/${run}/${i}.txt`, bytes: 1, sha256: "0".repeat(64), createdAt: now().toISOString() })),
        readEvidence: (_p, id) => {
          turns.push(turned);
          for (const until = performance.now() + 30; performance.now() < until;); // a large file, slowly read
          return { item: {} as never, data: Buffer.from(id) };
        },
      },
    };
    await buildEvidencePackageAsync({ db: r.db, projectId: r.projectId, executionService: execution, now });
    watching = false;
    assert.equal(turns.length, 5);
    assert.equal(new Set(turns).size, 5, `the loop turned between the files: ${turns.join(" ")}`);
    r.db.close();
  } finally { t.cleanup(); }
});

// Reading each assignment's part of the record with queries of its own reads each table once for every assignment.
test("reading the record asks no more questions of a project with many assignments than of one with few", async () => {
  const t = tempDir("export-");
  try {
    const asked = async (assignments: number): Promise<number> => {
      const r = rig({ path: join(t.dir, `count-${assignments}.db`) });
      for (let i = 0; i < assignments; i++) r.create(`synthetic ${i}`);
      let count = 0;
      const prepare = r.db.prepare.bind(r.db);
      r.db.prepare = (sql: string) => { count++; return prepare(sql); };
      buildEvidencePackage({ db: r.db, projectId: r.projectId, now });
      r.db.close();
      return count;
    };
    assert.equal(await asked(12), await asked(2));
  } finally { t.cleanup(); }
});
