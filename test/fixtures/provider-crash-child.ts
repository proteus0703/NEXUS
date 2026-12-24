// Test fixture: a separate process that ends while a stand-in Implementer run is in flight, so that the run is never
// checked against the workspace. SYNTHETIC: the provider is NEXUS's own program and no model is called.
import { createDemoEnv } from "../../src/ui/demo-env.ts";
import { createUiServer } from "../../src/ui/server.ts";
import { raw } from "../ui/harness.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: provider-crash-child.ts <data folder>");

const env = await createDemoEnv({ dir, delayMs: 0, execution: true, providers: true });
const server = await createUiServer({ engine: env.engine, db: env.db, credential: env.credential, port: 0, scheduler: env.scheduler, execution: env.execution, providers: env.providers, requireAccessKey: true });
const headers = { "content-type": "application/json", "x-nexus-ui-token": server.token };
/** The fields read from the answer to a change, whichever route gave it. */
interface Result { projectId: string; assignmentId: string; configuration: string; outcome: string }
const post = async (route: string, body: unknown): Promise<Result> => {
  const r = await raw(server.port, "POST", `/api/${route}`, { headers, body: JSON.stringify(body) });
  if (r.status !== 200) throw new Error(`${route}: ${JSON.stringify(r.json)}`);
  return (r.json as { result: Result }).result;
};
const { example } = ((await raw(server.port, "GET", "/api/providers", { headers })).json as { result: { example: { name: string; requirements: string[] } } }).result;
const { projectId } = await post("project-create", { name: example.name, requirements: example.requirements.join("\n"), workspace: "new" });
await post("provider-role", { projectId, role: "architect", connectionId: "CONN-standin" });
await post("provider-role", { projectId, role: "implementer", connectionId: "CONN-standin" });
await post("provider-check", { id: "CONN-standin" });
const asked = await post("provider-approval-request", { id: "CONN-standin", days: 7 });
await post("provider-approval-confirm", { id: "CONN-standin", configuration: asked.configuration });
const { assignmentId } = await post("assignments", { projectId, title: "greet()", requirements: "greet(name) returns a greeting." });
await post("start", { projectId, assignmentId });
await post("run", { projectId, assignmentId });
const r = env.engine.approvals.openRequest(projectId, assignmentId)!;
const binding = { requestId: r.id, projectId, assignmentId, requirementsDigest: r.requirementsSnapshotDigest, candidateId: r.candidateId, requestedDecision: r.requestedDecision };
const supervisor = env.execution!.supervisor;
let provider = "";
const startProcess = supervisor.start.bind(supervisor);
supervisor.start = (spec) => { const h = startProcess(spec); if (JSON.stringify(spec.args).includes("synthetic-provider")) provider = h.id; return h; };
// Approving the plan starts the implementation by itself: the hook above is in place before it.
if ((await post("decision", { ...binding, verdict: "approve" })).outcome === "awaiting_confirmation") await post("confirm", binding);
// The provider program of the Implementer's run is running: the workspace was read, and will not be read again.
while (!supervisor.list().some((p) => p.id === provider)) await new Promise((done) => setTimeout(done, 1));
process.stdout.write(JSON.stringify({ projectId, assignmentId }), () => process.exit(0));
