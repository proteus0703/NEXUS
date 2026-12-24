// NEXUS-08, C-N1b and C-N1c with the product's own server and owner routes: a process really ends during the stand-in's
// Implementer run (SYNTHETIC: no model). From the independent recheck's probes (Q1 and Q3).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import type { RunDetail } from "../../src/runner/model.ts";
import { unzip } from "../export/helpers.ts";
import { cleanupScratch, raw, scratchDir } from "./harness.ts";

const open = new Set<{ close(): Promise<void> }>();
const dirs = new Set<string>();
after(async () => {
  for (const s of [...open]) await s.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  await cleanupScratch();
});

/** A project whose Implementer run was in flight when its process ended, opened again. */
async function crashed() {
  const dir = scratchDir();
  dirs.add(dir);
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("../fixtures/provider-crash-child.ts", import.meta.url)), dir], { encoding: "utf8", timeout: 90_000 });
  assert.ok(child.stdout, child.stderr);
  const { projectId, assignmentId } = JSON.parse(child.stdout) as { projectId: string; assignmentId: string };
  const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
  const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
  const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
  const done = async (route: string, body: unknown): Promise<{ outcome?: string }> => {
    const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.json)}`);
    return (r.json as { result: { outcome?: string } }).result;
  };
  const s = { env, server, done, projectId, assignmentId, ws: env.execution!.host.workspaceOf(projectId)!, get: (path: string) => raw(server.port, "GET", path, { headers }), close: async () => { open.delete(s); await server.close(); await env.closeExecution(); env.close(); } };
  open.add(s);
  return s;
}
type Server = Awaited<ReturnType<typeof crashed>>;

/** The owner approves the assignment's open request. Through the engine, so that nothing is dispatched: these tests run each step themselves. */
async function answer(s: Server): Promise<void> {
  const r = s.env.engine.approvals.openRequest(s.projectId, s.assignmentId)!;
  const binding = { requestId: r.id, projectId: s.projectId, assignmentId: s.assignmentId, requirementsDigest: r.requirementsSnapshotDigest, candidateId: r.candidateId, requestedDecision: r.requestedDecision };
  const first = s.env.engine.approvals.submitDecision(s.env.credential, { ...binding, verdict: "approve" });
  if (first.outcome === "awaiting_confirmation") s.env.engine.approvals.confirmDecision(s.env.credential, { ...binding, token: first.confirmationToken });
}
const step = (s: Server, route = "run"): Promise<unknown> => s.done(route, { projectId: s.projectId, assignmentId: s.assignmentId });
const history = (s: Server) => s.env.engine.history(s.projectId, s.assignmentId)!;

test("C-N1b: a pause while the run that asks reads the workspace does not lose the question", async () => {
  const s = await crashed();
  writeFileSync(join(s.ws, "README.md"), "written outside the plan by the cut-off run\n");
  await answer(s);
  const host = s.env.execution!.host;
  const read = host.workspaceFiles.bind(host);
  let paused = false;
  host.workspaceFiles = async (project: string) => {
    const files = await read(project);
    if (!paused) { paused = true; await step(s, "pause"); }
    return files;
  };
  await step(s);
  const cut = history(s).runs.at(-1)!;
  assert.equal(cut.status, "discarded");
  // No mark on a discarded run may be taken for the question being on record. An earlier state of the engine's D10 work
  // put this one on it, so it is put here.
  s.env.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(`run_unattempted:${cut.id}`, "true");
  await step(s, "resume");
  await step(s);
  assert.equal(history(s).assignment.state, "BLOCKED");
  assert.match(history(s).assignment.blockReason!, /^.*UNSETTLED_CHANGES: .*README\.md/);
  assert.equal(history(s).runs.some((r) => r.status === "completed" && r.step === "IMPLEMENTATION"), false);
  assert.equal(s.env.engine.approvals.openRequest(s.projectId, s.assignmentId)?.requestedDecision, "retry_step");

  await answer(s); // the owner keeps the file
  await step(s);
  assert.deepEqual(history(s).securityEvents, []);
  assert.ok(history(s).runs.some((r) => r.step === "IMPLEMENTATION" && r.status === "completed"), history(s).assignment.blockReason ?? history(s).assignment.state);
});

test("C-N1c: the run that asks lists every file, on the page and in the evidence package", async () => {
  const s = await crashed();
  for (let i = 0; i < 30; i++) writeFileSync(join(s.ws, `build-output-file-number-${String(i).padStart(2, "0")}.log`), "noise\n");
  writeFileSync(join(s.ws, "zz-loader.js"), "the file that matters\n");
  await answer(s);
  await step(s);
  const run = s.env.providers!.store.runs({ projectId: s.projectId }).find((r) => r.code === "UNSETTLED_CHANGES")!;
  const detail = ((await s.get(`/api/provider-run?id=${run.runId}`)).json as { result: RunDetail }).result;
  assert.equal(detail.unsettled.length, 31);
  assert.ok(detail.unsettled.includes("zz-loader.js"));
  const zip = await s.get(`/api/export?project=${s.projectId}`);
  const evidence = JSON.parse(unzip(zip.bytes).get("evidence.json")!.toString("utf8")) as { providers: { runs: Array<{ runId: string; unsettled: string[] }> } };
  assert.ok(evidence.providers.runs.find((r) => r.runId === run.runId)!.unsettled.includes("zz-loader.js"));
});
