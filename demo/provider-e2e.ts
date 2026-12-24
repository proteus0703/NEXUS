// NEXUS-07 demonstration: the real engine with all three roles behind a SYNTHETIC provider program. No model, vendor
// program, credential or outside network is used, and the owner is a synthetic credential. Records stay in var/demo-provider.
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { answer, SYNTHETIC_OWNER } from "../testkit/rig.ts";
import { nexusWorld, P, type World } from "../testkit/provider/world.ts";

const base = join(dirname(fileURLToPath(import.meta.url)), "..", "var", "demo-provider");
rmSync(base, { recursive: true, force: true });

let failed = 0;
const check = (ok: boolean, what: string): void => {
  if (!ok) failed += 1;
  console.log(`   ${ok ? "ok  " : "FAIL"} ${what}`);
};
const state = (w: World, id: string): string => w.engine.get(P, id)!.state;
const refusals = (w: World, runId: string): string => w.store.calls(runId).filter((c) => c.outcome === "refused").map((c) => `${c.tool} ${c.code}`).join(", ");

async function scenario(name: string, title: string, body: (w: World) => Promise<void>): Promise<void> {
  console.log(`\n${title}`);
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  const w = await nexusWorld(dir);
  try { await body(w); }
  catch (e) { check(false, `ended with an error: ${(e as Error).message}`); }
  finally { await w.cleanup(); }
}

async function toImplementation(w: World): Promise<string> {
  await w.approve();
  const a = w.create();
  w.engine.start(P, a.id);
  await w.engine.runToWait(P, a.id);
  answer(w.engine, P, a.id);
  return a.id;
}

console.log("NEXUS provider demonstration");
console.log("SYNTHETIC provider program and SYNTHETIC owner. Nothing here shows compatibility with any vendor.");
console.log("The program is confined by NEXUS and by Node's permission model, not by the operating system.");

await scenario("workflow", "From requirements to an accepted candidate", async (w) => {
  const before = w.connections.explain(w.connection);
  console.log("   Readiness before the owner has done anything:");
  for (const s of before.steps.filter((x) => !x.passed)) console.log(`      not yet: ${s.title}. ${s.next ?? ""}`);
  await w.approve();
  check(w.connections.explain(w.connection).ready, "the connection is checked and approved by the owner for exactly this configuration");

  const a = w.create();
  w.engine.start(P, a.id);
  let s = await w.engine.runToWait(P, a.id);
  check(s.state === "REQUIREMENTS_APPROVAL" && s.plan!.tasks.length === 3, "1. the Architect received the requirements and returned a structured plan");
  answer(w.engine, P, a.id);
  check(state(w, a.id) === "IMPLEMENTATION", "2. the owner approved the plan");
  s = await w.engine.runToWait(P, a.id);
  const history = w.engine.history(P, a.id)!;
  const [, built, review, corrected, verified, assessed] = w.store.runs();
  check(w.store.calls(built!.runId).some((c) => c.tool === "write_file" && c.outcome === "done"), "3. the Implementer used NEXUS's tools");
  check(review!.workspaceDigest === built!.workspaceDigest && w.store.calls(review!.runId).every((c) => c.tool !== "write_file"), "4. the Reviewer received an independent, read-only copy of that candidate");
  check(history.findings.some((f) => f.findingId === "F-1" && f.severity === "blocking"), "5. the Reviewer reported a finding: a name of only spaces is greeted");
  check(corrected!.workspaceDigest !== built!.workspaceDigest, "6. the Implementer produced a correction");
  check(verified!.status === "completed" && (history.runs[4]!.output as { verdict: string }).verdict === "pass", "7. the Reviewer verified it");
  check(assessed!.status === "completed" && s.state === "AWAITING_OWNER_APPROVAL", "8. the Architect verified the requirements");
  answer(w.engine, P, a.id);
  check(state(w, a.id) === "ACCEPTED", "9. the owner accepted the candidate");
  const kept = JSON.stringify([w.engine.history(P, a.id), w.store.runs(), w.store.approvals(w.connection.id)]);
  await w.restart();
  const recovered = [...w.engine.recover(), ...w.store.recover()];
  check(recovered.length === 0 && JSON.stringify([w.engine.history(P, a.id), w.store.runs(), w.store.approvals(w.connection.id)]) === kept, "10. evidence and decisions are the same after a restart");
  const usage = w.store.usage(P);
  console.log(`   note ${w.store.runs().length} provider runs, ${usage.inputTokens} input and ${usage.outputTokens} output tokens as the synthetic program counts them`);
});

await scenario("authorization", "Invalid authorization", async (w) => {
  await w.connections.check(w.connection);
  const a = w.create();
  w.engine.start(P, a.id);
  const s = await w.engine.runToWait(P, a.id);
  check(s.state === "BLOCKED" && w.started() === 1, "without the owner's approval no provider is started");
  console.log(`   note ${s.blockReason}`);
});

await scenario("token", "A wrong token", async (w) => {
  await w.approve();
  w.scenarios.architect = "bad-token";
  const a = w.create();
  w.engine.start(P, a.id);
  await w.engine.runToWait(P, a.id);
  const run = w.store.runs().at(-1)!;
  const events = w.store.tokenEvents(run.runId);
  check(state(w, a.id) === "BLOCKED" && events.some((e) => e.type === "refused" && e.reason === "token wrong"), "every request with it is refused, and the refusal recorded");
  check(w.store.calls(run.runId).every((c) => c.seq === 0), "no tool was reached");
});

await scenario("cancellation", "Cancellation", async (w) => {
  const id = await toImplementation(w);
  w.scenarios.implementer = "hang";
  const step = w.engine.step(P, id);
  await w.providerRunning();
  const run = w.store.runs().at(-1)!;
  w.engine.halt(SYNTHETIC_OWNER, "demonstration");
  check(w.store.tokenEvents(run.runId).at(-1)!.type === "revoked", "the emergency halt revoked the run's token before it returned");
  const result = await step;
  check(result.discarded === true && state(w, id) === "HALTED" && w.store.run(run.runId)!.status === "cancelled", "the run is cancelled and its result discarded");
  check(!w.supervisor.list().some((p) => p.kind === "tool"), "the provider process is gone");
});

await scenario("termination", "Unexpected provider termination", async (w) => {
  const id = await toImplementation(w);
  w.scenarios.implementer = "crash";
  const s = await w.engine.runToWait(P, id);
  check(s.state === "BLOCKED", "the step is blocked, not retried by itself");
  console.log(`   note ${s.blockReason}`);
  delete w.scenarios.implementer;
  answer(w.engine, P, id);
  await w.engine.runToWait(P, id);
  check(state(w, id) === "AWAITING_OWNER_APPROVAL", "the owner's retry completes it");
});

await scenario("rejected", "Rejected operations", async (w) => {
  const id = await toImplementation(w);
  w.scenarios.implementer = "escape";
  await w.engine.step(P, id);
  const written = w.store.runs().at(-1)!.runId;
  check(refusals(w, written) === "read_file PATH_REFUSED, write_file PATH_REFUSED", `paths outside the workspace are refused: ${refusals(w, written)}`);
  w.scenarios.reviewer = "overreach";
  await w.engine.step(P, id);
  check(state(w, id) === "BLOCKED" && refusals(w, w.store.runs().at(-1)!.runId) === "write_file TOOL_NOT_ALLOWED", "a Reviewer that tries to write is stopped");
  check(w.engine.history(P, id)!.securityEvents.some((e) => e.type === "PROVIDER_TOOL_NOT_ALLOWED"), "and the assignment's history records it as a security event");
});

console.log(failed === 0 ? "\nEvery check passed." : `\n${failed} check(s) failed.`);
console.log("This shows the integration with a synthetic provider only. No live provider is connected or authorised.");
process.exit(failed === 0 ? 0 : 1);
