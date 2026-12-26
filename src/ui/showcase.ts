/**
 * Sample text for the showcase demonstration (NEXUS-04). The agents are still the simulated ones: this wraps them and
 * replaces only the readable text of their synthetic reports, so that the conversations can be judged visually. It calls
 * no model, CLI or network, writes no file, and every code sample says that it is a sample. Verification evidence is left
 * exactly as the simulated agents produce it.
 */
import { simulatedChecks } from "../simulated.ts";
import type { AgentAdapter, AgentRequest, AgentResponse, Role } from "../agents.ts";
import type { ImplementationAssignment, ImplementationReport, ReviewFindings } from "../documents.ts";

const NOTICE = "*Sample text from a simulated agent. No file was written.*";

interface Sample { file: string; test: string; first: string; corrected: string; summary: string }

const code = (body: string): string => `\`\`\`ts\n${body}\n\`\`\``;

const greet = (check: string): string => code(`export function run(name: string): number {
  if (${check}) {
    console.error("A name is required.");
    return 1;
  }
  console.log(\`Hello, \${name.trim()}!\`);
  return 0;
}`);

const farewell = (check: string): string => code(`export function farewell(name: string): string {
  if (${check}) throw new Error("A name is required.");
  return \`Goodbye, \${name.trim()}. See you soon!\`;
}`);

const table = code(`export function renderTable(rows: string[][]): string {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => r[i]?.length ?? 0))) ?? [];
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ")).join("\\n");
}`);

const short = (file: string, summary: string, body: string): Sample => ({ file: `src/${file}.ts`, test: `test/${file}.test.ts`, first: code(body), corrected: code(body), summary });

const OTHERS: Record<string, Sample> = {
  "DEMO-3": short("search", "Matching ignores case, and an empty query returns nothing.", `export function search(names: string[], query: string): string[] {
  const wanted = query.trim().toLowerCase();
  return wanted === "" ? [] : names.filter((n) => n.toLowerCase().includes(wanted));
}`),
  "DEMO-4": short("settings", "A missing setting is named in the error.", `export function need(settings: Map<string, string>, name: string): string {
  const value = settings.get(name);
  if (value === undefined) throw new Error(\`Missing setting: \${name}\`);
  return value;
}`),
  "DEMO-5": short("rotate", "A file over the limit is rotated once.", `export const shouldRotate = (bytes: number, limit: number): boolean => bytes > limit;`),
};
/** For work the owner creates: says only that a report would go here. */
const GENERIC = short("feature", "A sample of what an implementation report could look like for this work.", `export function run(input: string): string {
  return input.trim();
}`);

function sampleFor(projectId: string, title: string): Sample {
  const other = OTHERS[projectId];
  if (other) return other;
  if (projectId !== "DEMO-1" && projectId !== "DEMO-2") return GENERIC;
  if (projectId === "DEMO-2") {
    return { file: "src/table.ts", test: "test/table.test.ts", first: table, corrected: table, summary: "Each column is padded to its widest cell, so no row is dropped or misaligned." };
  }
  if (title.startsWith("Farewell")) {
    return { file: "src/farewell.ts", test: "test/farewell.test.ts", first: farewell("name === \"\""), corrected: farewell("name.trim() === \"\""), summary: "The farewell reuses the same name rule as the greeting." };
  }
  return { file: "src/greet.ts", test: "test/greet.test.ts", first: greet("name === \"\""), corrected: greet("name.trim() === \"\""), summary: "One function prints the greeting and returns the exit code." };
}

class Narrated implements AgentAdapter {
  readonly agentId: string;
  readonly role: Role;
  readonly kind: string;
  #inner: AgentAdapter;
  #titleOf: (projectId: string, assignmentId: string) => string;

  constructor(inner: AgentAdapter, titleOf: (projectId: string, assignmentId: string) => string) {
    this.agentId = inner.agentId;
    this.role = inner.role;
    this.kind = inner.kind;
    this.#inner = inner;
    this.#titleOf = titleOf;
  }

  async run(req: AgentRequest): Promise<AgentResponse> {
    const response = await this.#inner.run(req);
    const title = this.#titleOf(req.projectId, req.assignmentId);
    return narrate(req, response, title);
  }
}

const isDocument = (v: unknown, schema: string): boolean => typeof v === "object" && v !== null && "schema" in v && v.schema === schema;

/** Rewrites readable text only. A response that is not the expected document (for example a seeded failure) is left alone. */
function narrate(req: AgentRequest, response: AgentResponse, title: string): AgentResponse {
  if (response.status !== "completed") return response;
  const sample = sampleFor(req.projectId, title);
  if (req.step === "ARCHITECTURE_ASSESSMENT" && isDocument(response.output, "nexus.implementation-assignment/1")) {
    const plan = response.output as ImplementationAssignment;
    const summary = `Plan for **${title}**. Each requirement gets one small task, and all changes stay inside \`src/\` and \`test/\`.`;
    return { ...response, output: { ...plan, summary } satisfies ImplementationAssignment };
  }
  if ((req.step === "IMPLEMENTATION" || req.step === "CORRECTION") && isDocument(response.output, "nexus.implementation-report/1")) {
    const report = response.output as ImplementationReport;
    const correcting = req.step === "CORRECTION";
    const lead = correcting ? "The name is now trimmed before it is checked, so a name of only spaces is refused." : sample.summary;
    const output: ImplementationReport = {
      ...report,
      summary: `${lead}\n\n${correcting ? sample.corrected : sample.first}\n\n${NOTICE}`,
      changes: [{ path: sample.file, description: correcting ? "refuse a name made only of spaces" : "the feature" }, { path: sample.test, description: "cases for the feature" }],
      requirementCoverage: report.requirementCoverage.map((c) => ({ ...c, evidence: [{ kind: "file" as const, ref: sample.file }] })),
      findingResponses: report.findingResponses?.map((f) => ({ ...f, rationale: "Trimmed the name before the empty check." })),
    };
    if (output.findingResponses === undefined) delete output.findingResponses;
    return { ...response, output };
  }
  if (req.step === "INDEPENDENT_REVIEW" && req.projectId === "DEMO-1" && isDocument(response.output, "nexus.review-findings/1")) {
    const review = response.output as ReviewFindings;
    const requirement = req.input.requirements.find((r) => r.id === "R-3")?.id;
    const findings = review.findings.map((f) => ({
      ...f, requirementIds: requirement ? [requirement] : f.requirementIds,
      description: "A name made of only spaces passes the empty check, so it is not refused. Trim the name before checking it.",
    }));
    return { ...response, output: { ...review, findings, checks: simulatedChecks(req.input.requirements, findings) } satisfies ReviewFindings };
  }
  return response;
}

/** The same adapters, speaking in readable samples. */
export function narrated(agents: AgentAdapter[], titleOf: (projectId: string, assignmentId: string) => string): AgentAdapter[] {
  return agents.map((a) => new Narrated(a, titleOf));
}
