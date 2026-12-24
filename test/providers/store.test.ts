// The durable record of provider connections and runs. SYNTHETIC content only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../../src/db.ts";
import { ProviderStore, type RunStart } from "../../src/runner/store.ts";
import type { ToolRecord } from "../../src/providers/types.ts";
import { tempDir } from "../../testkit/tmp.ts";

const AT = "2026-12-19T12:00:00.000Z";
const LATER = "2026-12-26T12:00:00.000Z";
const DIGEST = `sha256:${"a".repeat(64)}`;

function withStore(body: (store: ProviderStore, path: string) => void): void {
  const t = tempDir("store-");
  const path = join(t.dir, "providers.db");
  const store = new ProviderStore(path, () => AT);
  try { body(store, path); } finally { store.close(); t.cleanup(); }
}
const start = (patch: Partial<RunStart> = {}): RunStart => ({
  runId: "RUN-1", projectId: "P1", assignmentId: "A-1", sessionId: "SESS-1", role: "implementer", step: "IMPLEMENTATION",
  connectionId: "CONN-1", configuration: DIGEST, ...patch,
});
const call = (patch: Partial<ToolRecord> = {}): ToolRecord =>
  ({ runId: "RUN-1", seq: 1, tool: "write_file", subject: "src/a.ts", inputSha256: DIGEST, outcome: "done", code: "", at: AT, ...patch });
const approval = { id: "APR-1", connectionId: "CONN-1", configuration: DIGEST, connection: { id: "CONN-1" }, by: "owner-1", assurance: "synthetic", expiresAt: LATER };
const usage = { reports: 1, inputTokens: 10, outputTokens: 5, costUsdEstimate: 0.25 };

test("runs, tool requests, token events, approvals and evidence are there after reopening", () => {
  withStore((store, path) => {
    store.beginRun(start());
    store.record(call());
    store.noteToken("RUN-1", { type: "issued", reason: "" });
    store.finishRun("RUN-1", { status: "completed", code: "COMPLETED", reason: "completed", turns: 2, usage, workspaceDigest: "sha256:tree" });
    store.addApproval(approval);
    store.addEvidence("CONN-1", DIGEST, { authentication: { result: "passed", basis: "synthetic", detail: "d" } });
    store.close();

    const again = new ProviderStore(path, () => AT);
    try {
      const run = again.run("RUN-1")!;
      assert.deepEqual([run.status, run.code, run.turns, run.workspaceDigest, run.usage], ["completed", "COMPLETED", 2, "sha256:tree", usage]);
      assert.deepEqual(again.calls("RUN-1"), [call()]);
      assert.deepEqual(again.tokenEvents("RUN-1").map((e) => e.type), ["issued"]);
      assert.deepEqual(again.activeApproval("CONN-1", DIGEST, AT), { by: "owner", configuration: DIGEST, expiresAt: LATER });
      assert.equal(again.evidence("CONN-1", DIGEST)!.authentication!.result, "passed");
    } finally { again.close(); }
  });
});

test("an approval is for one configuration, ends when it expires and can be taken back", () => {
  withStore((store) => {
    store.addApproval(approval);
    assert.equal(store.activeApproval("CONN-1", `sha256:${"b".repeat(64)}`, AT), undefined);
    assert.equal(store.activeApproval("CONN-2", DIGEST, AT), undefined);
    assert.equal(store.activeApproval("CONN-1", DIGEST, LATER), undefined, "expired");
    store.revoke("APR-1", "owner-1", "no longer wanted");
    assert.equal(store.activeApproval("CONN-1", DIGEST, AT), undefined);
    assert.throws(() => store.revoke("APR-9", "owner-1", "x"), /no such approval/);
  });
});

test("evidence about another configuration is not this configuration's evidence", () => {
  withStore((store) => {
    store.addEvidence("CONN-1", DIGEST, { authentication: { result: "passed", basis: "synthetic", detail: "d" } });
    assert.equal(store.evidence("CONN-1", `sha256:${"b".repeat(64)}`), undefined);
    store.addEvidence("CONN-1", DIGEST, { authentication: { result: "failed", basis: "synthetic", detail: "later" } });
    assert.equal(store.evidence("CONN-1", DIGEST)!.authentication!.result, "failed", "the latest check is the one that counts");
  });
});

test("nothing recorded can be changed or removed, and a finished run stays finished", () => {
  withStore((store, path) => {
    store.beginRun(start());
    store.record(call());
    store.noteToken("RUN-1", { type: "issued", reason: "" });
    store.addApproval(approval);
    store.revoke("APR-1", "owner-1", "x");
    store.addEvidence("CONN-1", DIGEST, {});
    store.noteDecision({ action: "approve", connectionId: "CONN-1", outcome: "rejected", code: "UNAUTHENTICATED", principal: null });
    store.finishRun("RUN-1", { status: "failed", code: "TIMEOUT", reason: "r", turns: 0, usage });
    assert.throws(() => store.finishRun("RUN-1", { status: "completed", code: "COMPLETED", reason: "r", turns: 1, usage }), /finished|no unfinished run/);

    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA recursive_triggers = ON");
    try {
      for (const table of ["approvals", "revocations", "decisions", "evidence", "tool_calls", "token_events", "runs"]) {
        assert.throws(() => raw.exec(`DELETE FROM ${table}`), /append-only|cannot/, table);
      }
      for (const [table, column] of [["approvals", "expires_at"], ["revocations", "reason"], ["decisions", "outcome"], ["evidence", "facts_json"], ["tool_calls", "outcome"], ["token_events", "reason"]] as const) {
        assert.throws(() => raw.exec(`UPDATE ${table} SET ${column} = 'x'`), /append-only/, table);
      }
      assert.throws(() => raw.exec("UPDATE runs SET status = 'completed'"), /finished/);
      assert.throws(() => raw.exec("INSERT OR REPLACE INTO runs SELECT * FROM runs"), /append-only|finished/);
    } finally { raw.close(); }
  });
});

test("a run that was in flight when the process ended is marked interrupted, once", () => {
  withStore((store, path) => {
    store.beginRun(start());
    store.noteToken("RUN-1", { type: "issued", reason: "" });
    store.beginRun(start({ runId: "RUN-2" }));
    store.finishRun("RUN-2", { status: "completed", code: "COMPLETED", reason: "completed", turns: 1, usage });
    store.close();
    const again = new ProviderStore(path, () => LATER);
    try {
      assert.deepEqual(again.recover(), ["RUN-1"]);
      assert.deepEqual(again.recover(), []);
      assert.deepEqual([again.run("RUN-1")!.status, again.run("RUN-1")!.code, again.run("RUN-1")!.endedAt], ["interrupted", "INTERRUPTED", LATER]);
      assert.equal(again.run("RUN-2")!.status, "completed");
      // Its token was good only on a port that closed with the process: the record says so.
      assert.deepEqual(again.tokenEvents("RUN-1").map((e) => [e.type, e.reason]), [["issued", ""], ["revoked", "the process ended"]]);
      assert.deepEqual(again.tokenEvents("RUN-2"), []);
    } finally { again.close(); }
  });
});

test("the totals say how many ended runs reported no usage", () => {
  withStore((store) => {
    const none = { reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null };
    store.beginRun(start());
    store.finishRun("RUN-1", { status: "completed", code: "COMPLETED", reason: "", turns: 1, usage });
    store.beginRun(start({ runId: "RUN-2" }));
    store.finishRun("RUN-2", { status: "cancelled", code: "CANCELLED", reason: "", turns: 0, usage: none });
    store.beginRun(start({ runId: "RUN-3" })); // still going: it has not failed to report anything
    assert.deepEqual(store.usage("P1"), { runs: 3, reports: 1, inputTokens: 10, outputTokens: 5, costUsdEstimate: null, unreported: 1 });
  });
});

test("usage is totalled by project and by assignment, and an unknown cost stays unknown", () => {
  withStore((store) => {
    const finish = (runId: string, patch: Partial<RunStart>, cost: number | null): void => {
      store.beginRun(start({ runId, ...patch }));
      store.finishRun(runId, { status: "completed", code: "COMPLETED", reason: "", turns: 1, usage: { ...usage, costUsdEstimate: cost } });
    };
    finish("RUN-1", {}, 0.25);
    finish("RUN-2", { assignmentId: "A-2" }, 0.5);
    finish("RUN-3", { projectId: "P2" }, null);
    assert.deepEqual(store.usage("P1"), { runs: 2, reports: 2, inputTokens: 20, outputTokens: 10, costUsdEstimate: 0.75 });
    assert.deepEqual(store.usage("P1", "A-2"), { runs: 1, reports: 1, inputTokens: 10, outputTokens: 5, costUsdEstimate: 0.5 });
    assert.equal(store.usage("P2").costUsdEstimate, null);
    assert.deepEqual(store.usage("P3"), { runs: 0, reports: 0, inputTokens: 0, outputTokens: 0, costUsdEstimate: null });
  });
});

test("the record can show that it can be written and read back", () => {
  withStore((store) => {
    assert.deepEqual(store.selfCheck().result, "passed");
    assert.equal(store.selfCheck().basis, "observed");
  });
});

test("another database is not opened as a provider record, and another version is refused", () => {
  const t = tempDir("store-");
  try {
    const workflow = join(t.dir, "nexus.db");
    openDb(workflow).close();
    assert.throws(() => new ProviderStore(workflow), /not a provider record/);
    const other = join(t.dir, "providers.db");
    new ProviderStore(other).close();
    const raw = new DatabaseSync(other);
    raw.exec("UPDATE meta SET value = '99' WHERE key = 'provider_schema_version'");
    raw.close();
    assert.throws(() => new ProviderStore(other), /unsupported provider record version 99/);
  } finally { t.cleanup(); }
});

test("the candidate is what NEXUS found after the last completed implementer run of that assignment", () => {
  withStore((store) => {
    const run = (runId: string, patch: Partial<RunStart>, status: "completed" | "blocked", workspaceDigest?: string): void => {
      store.beginRun(start({ runId, ...patch }));
      store.finishRun(runId, { status, code: status.toUpperCase(), reason: "", turns: 1, usage, ...(workspaceDigest === undefined ? {} : { workspaceDigest }) });
    };
    assert.equal(store.candidateDigest("P1", "A-1"), null);
    run("RUN-1", {}, "completed", "sha256:one");
    run("RUN-2", {}, "blocked", "sha256:half");
    run("RUN-3", { role: "reviewer" }, "completed", "sha256:seen");
    run("RUN-4", { assignmentId: "A-2" }, "completed", "sha256:other");
    assert.equal(store.candidateDigest("P1", "A-1"), "sha256:one");
    run("RUN-5", {}, "completed", "sha256:two");
    assert.equal(store.candidateDigest("P1", "A-1"), "sha256:two");
  });
});
