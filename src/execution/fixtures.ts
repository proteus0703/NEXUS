/**
 * Deterministic fixture agents (NEXUS-05). THE REASONING IS SIMULATED: no model is called and nothing is decided by
 * intelligence. What they do on this computer is real: they write files, run the application's tests, start its server
 * and use it in a browser, all through an ExecutionSession with the permissions of their role.
 *
 * They know one application, the built-in greeting test application, and say so for anything else.
 */
import { simulatedChecks } from "../simulated.ts";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentAdapter, AgentRequest, AgentResponse, Role } from "../agents.ts";
import type { Evidence, Finding, ImplementationAssignment, ImplementationReport, RequirementText, ReviewFindings, VerificationResult } from "../documents.ts";
import { NexusError } from "../errors.ts";
import type { BrowserSession, ExecutionSession } from "./types.ts";

export const GREETING_REQUIREMENTS = [
  { id: "R-1", text: "Submitting a name shows a greeting that contains it." },
  { id: "R-2", text: "Submitting a blank name shows 'Please enter a name.' instead of a greeting." },
  { id: "R-3", text: "The application's automated tests pass." },
];

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "demo", "apps", "greeting");

/** The files of one stage of the test application, by workspace-relative path. */
export function template(stage: "scaffold" | "first" | "corrected"): Record<string, string> {
  const base = join(TEMPLATES, stage);
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[relative(base, path).replaceAll("\\", "/")] = readFileSync(path, "utf8");
    }
  };
  walk(base);
  return out;
}

const supported = (requirements: RequirementText[]): boolean =>
  requirements.length === GREETING_REQUIREMENTS.length && GREETING_REQUIREMENTS.every((r, i) => requirements[i]?.text === r.text);

const UNSUPPORTED = "The deterministic adapter can build and check only the built-in greeting application. It does not pretend to do other work.";
const WORKSPACE = "workspace:";
const completed = (output: unknown): AgentResponse => ({ status: "completed", turns: 1, output });
const blocked = (reason: string): AgentResponse => ({ status: "blocked", turns: 1, reason: reason.slice(0, 500) });
/** Refused before anything was done: the engine counts no attempt and no run for it. */
const refused = (reason: string): AgentResponse => ({ ...blocked(reason), turns: 0, unattempted: true });
/** What a program NEXUS would not start is refused with. */
const NOT_STARTED: readonly string[] = ["ISOLATION_UNAVAILABLE", "LIMIT_REACHED"];

/** Opens the run's session and closes it again, whatever happens. */
export type OpenSession = (request: AgentRequest) => Promise<ExecutionSession>;

async function architect(req: AgentRequest, session: ExecutionSession): Promise<AgentResponse> {
  if (req.step === "ARCHITECTURE_ASSESSMENT") {
    const { snapshot, workspaceRoot } = req.input;
    const files = session.listFiles();
    const plan: ImplementationAssignment = {
      schema: "nexus.implementation-assignment/1", assignmentId: req.assignmentId, projectId: req.projectId,
      requirementsSnapshot: { id: snapshot.id, version: snapshot.version, digest: snapshot.digest },
      summary: `Plan for the greeting application, from a deterministic fixture (simulated reasoning). The workspace holds ${files.length} file(s).`,
      tasks: snapshot.requirements.map((r) => ({ id: `T-${r.id}`, description: r.text, requirementIds: [r.id] })),
      workspace: { root: workspaceRoot, allowedPaths: ["src/", "test/"] },
    };
    return completed(plan);
  }
  if (req.step === "VERIFICATION_BRIEFING") return completed({ schema: "nexus.review-brief/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId, instructions: "Verify every requirement against what is there." });
  if (req.step !== "ARCHITECT_ASSESSMENT") return blocked(`the architect does not handle ${req.step}`);
  // What was reviewed must still be what is there: the report names the workspace content it was made from.
  const now = `${WORKSPACE}${await session.digestAsync()}`;
  // As the Architect would: what the review found against a requirement is unmet, and nothing else is.
  const review = (req.input as { review?: { verdict?: string; findings?: Array<{ severity: string; requirementIds: string[] }> } | null }).review;
  const found = new Set(review?.verdict === "fail" ? (review.findings ?? []).filter((f) => f.severity === "blocking").flatMap((f) => f.requirementIds) : []);
  const current = req.input.report.requirementCoverage.some((c) => c.evidence.some((e) => e.ref === now));
  const met = (id: string): boolean => current && !found.has(id);
  const same = current && found.size === 0 && review?.verdict !== "fail";
  const result: VerificationResult = {
    schema: "nexus.verification-result/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId,
    overall: same ? "pass" : "fail",
    results: req.input.requirements.map((r) => ({ requirementId: r.id, result: met(r.id) ? "met" as const : "unmet" as const, ...(met(r.id) ? {} : { cause: "implementation" as const }), evidence: [{ kind: "note" as const, ref: now }] })),
    ...(req.context.delivery ? { delivery: { result: current ? "met" as const : "unmet" as const, ...(current ? {} : { cause: "implementation" as const }), evidence: [{ kind: "note" as const, ref: now }] } } : {}),
  };
  return completed(result);
}

async function submit(browser: BrowserSession, origin: string, name: string): Promise<{ text: string; state: "ok" | "error" }> {
  await browser.goto(`${origin}/`);
  await browser.type("#name", name);
  await browser.click("#go");
  await browser.waitFor('#result[data-state="ok"], #result[data-state="error"]');
  const ok = (await browser.text('#result[data-state="ok"]')) !== null;
  return { text: (await browser.text("#result")) ?? "", state: ok ? "ok" : "error" };
}

async function implementer(req: AgentRequest, session: ExecutionSession, headless: boolean): Promise<AgentResponse> {
  if (req.step !== "IMPLEMENTATION" && req.step !== "CORRECTION") return blocked(`the implementer does not handle ${req.step}`);
  const files = req.step === "CORRECTION" ? { ...template("first"), ...template("corrected") } : template("first");
  for (const [path, content] of Object.entries(files)) session.writeFile(path, content);

  const tests = await session.run({ tool: "node-test", files: ["test/greet.test.js"] });
  if (tests.outcome !== "succeeded") return blocked(`the application's tests did not pass: ${tests.outcome}`);

  // Start the application and use it once, as a developer would before handing over.
  const server = await session.startServer({ script: "src/server.js" });
  const browser = await session.openBrowser({ headless, wait: true });
  try {
    const seen = await submit(browser, server.origin, "Ada");
    await browser.screenshot(`implementer: greeting after ${req.step.toLowerCase()}`);
    if (seen.state !== "ok") return blocked(`the application did not greet: ${seen.text}`);
  } finally {
    await browser.close();
    await server.stop();
  }

  // Keep the history. A machine without git still works; the history is then simply missing.
  try {
    if ((await session.git({ op: "status" })).outcome !== "succeeded") await session.git({ op: "init" });
    await session.git({ op: "commit", message: req.step === "CORRECTION" ? "Correct review findings" : "Implement the greeting page" });
  } catch (e) {
    if (!(e instanceof NexusError) || e.code !== "COMMAND_REFUSED") throw e;
  }

  const state: Evidence = { kind: "note", ref: `${WORKSPACE}${await session.digestAsync()}` };
  const report: ImplementationReport = {
    schema: "nexus.implementation-report/1", assignmentId: req.assignmentId, sessionId: req.sessionId, status: "completed",
    summary: `${req.step === "CORRECTION" ? "Corrected" : "Built"} the greeting page. Files written, tests run and the page used on this computer by a deterministic fixture (simulated reasoning).`,
    changes: Object.keys(files).map((path) => ({ path, description: "written by the deterministic fixture" })),
    requirementCoverage: req.context.requirements.map((r) => ({ requirementId: r.id, status: "implemented" as const, evidence: [state, { kind: "test" as const, ref: "test/greet.test.js" }] })),
  };
  if (req.step === "CORRECTION") {
    report.findingResponses = req.input.blockingFindings.map((f) => ({ findingId: f.id, response: "fixed" as const, rationale: "The name is trimmed before it is judged; a test covers it." }));
  }
  if (req.context.delivery) {
    report.delivery = {
      kind: "service", summary: "A greeting page served by a small Node.js server.", reach: "this-computer",
      prerequisites: ["Node.js 24"], install: [], launch: ["In the project folder run: node src/server.js", "Open the address it prints."],
      use: ["Type a name and press the button to be greeted."], limitations: ["Written by a deterministic fixture, not by a model."],
    };
  }
  return completed(report);
}

/** Checks the candidate by using it. Each verdict comes from what was observed, not from a script. */
async function reviewer(req: AgentRequest, session: ExecutionSession, headless: boolean): Promise<AgentResponse> {
  if (req.step !== "INDEPENDENT_REVIEW") return blocked(`the reviewer does not handle ${req.step}`);
  const findings: Finding[] = [];
  const find = (requirementIds: string[], description: string, ref: string): void => {
    findings.push({ id: `F-${findings.length + 1}`, severity: "blocking", requirementIds, description: description.slice(0, 500), evidence: [{ kind: "note", ref }] });
  };

  const seen = `${WORKSPACE}${await session.digestAsync()}`;
  if (!req.input.report.requirementCoverage.some((c) => c.evidence.some((e) => e.ref === seen))) {
    find(["R-3"], "The files under review are not the ones the implementer reported.", seen);
  }
  let tests;
  // The review's first program. Refused by NEXUS, it never ran, so nothing was reviewed.
  try { tests = await session.run({ tool: "node-test", files: ["test/greet.test.js"] }); }
  catch (e) {
    if (e instanceof NexusError && NOT_STARTED.includes(e.code)) return refused(`${e.code}: ${e.message}`.slice(0, 500));
    throw e;
  }
  if (tests.outcome !== "succeeded") find(["R-3"], `The application's tests did not pass (${tests.outcome}).`, "command:node-test");

  const server = await session.startServer({ script: "src/server.js" });
  const browser = await session.openBrowser({ headless, wait: true });
  try {
    await browser.setViewport(1280, 800);
    const named = await submit(browser, server.origin, "Ada");
    const namedShot = await browser.screenshot("reviewer: a name was submitted");
    if (named.state !== "ok" || !named.text.includes("Ada")) find(["R-1"], `Submitting "Ada" showed ${JSON.stringify(named.text)}.`, `evidence:${namedShot.id}`);

    const spaces = await submit(browser, server.origin, "   ");
    const blankShot = await browser.screenshot("reviewer: a name of only spaces was submitted");
    if (spaces.state !== "error" || spaces.text !== "Please enter a name.") {
      find(["R-2"], `Submitting a name of only spaces showed ${JSON.stringify(spaces.text)} instead of "Please enter a name."`, `evidence:${blankShot.id}`);
    }

    await browser.setViewport(360, 740);
    await submit(browser, server.origin, "Ada");
    await browser.screenshot("reviewer: phone width");

    const errors = browser.console().filter((c) => c.level === "error");
    if (errors.length > 0) find(["R-1"], `The browser console reported: ${errors[0]!.text}`, "console");
    await browser.saveLogs("reviewer");
  } finally {
    await browser.close();
    await server.stop();
  }

  const review: ReviewFindings = {
    schema: "nexus.review-findings/1", assignmentId: req.assignmentId, sessionId: req.sessionId, candidateId: req.input.candidateId,
    verdict: findings.length === 0 ? "pass" : "fail", findings, checks: simulatedChecks(req.input.requirements, findings),
  };
  return completed(review);
}

const ACTS: Record<Role, (req: AgentRequest, session: ExecutionSession, headless: boolean) => Promise<AgentResponse>> = { architect, implementer, reviewer };

export function fixtureAgent(agentId: string, role: Role, open: OpenSession, headless: (projectId: string) => boolean = () => true): AgentAdapter {
  return {
    agentId, role, kind: "simulated",
    async run(req) {
      if (!supported(req.context.requirements)) return refused(UNSUPPORTED);
      // A refused permission or a failed tool is a blocked step the owner can look at, not a crashed agent.
      const answer = (e: unknown, as: typeof blocked): AgentResponse => {
        if (e instanceof NexusError) return as(`${e.code}: ${e.message}`);
        throw e;
      };
      let session: ExecutionSession;
      try { session = await open(req); } catch (e) { return answer(e, refused); }
      try {
        return await ACTS[role](req, session, headless(req.projectId));
      } catch (e) {
        return answer(e, blocked);
      } finally {
        await session.close();
      }
    },
  };
}
