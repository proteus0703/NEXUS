/**
 * What NEXUS sends a provider for one step, and how the answer is brought back. The provider is never told where anything
 * is on this computer: the workspace root is ".", and a "." in its plan is turned back into the root before the engine
 * judges it. Any other root is left as it is, and the engine refuses it.
 */
import { isAssignmentRequirement } from "../requirements.ts";
import type { AgentRequest } from "../agents.ts";
import type { BlueprintDocs } from "./blueprint.ts";

const HERE = ".";
const ALWAYS = "NEXUS's tools are the only way to read, change or run anything. You approve nothing and decide nothing for the owner. Answer with one JSON document of the schema named in `answer`, and nothing else.";
/** Standard Mode (NEXUS-14): the provider's own tools do the work, in the working folder, under the provider's own permission prompts. */
const NATIVE = "Use your own tools to read, change and run things in the working folder \".\", and only there: change only the allowed paths. The program asks the owner, or refuses, for what it is not allowed to do: do not look for another way. You approve nothing and decide nothing for the owner. Answer with one JSON document of the schema named in `answer`, and nothing else.";
const STEPS: Record<AgentRequest["step"], [answer: string, instructions: string]> = {
  ARCHITECTURE_ASSESSMENT: ["nexus.implementation-assignment/1", "You are the Architect. Read what is there and plan the work: tasks that cover every requirement, and the paths the work may change."],
  IMPLEMENTATION: ["nexus.implementation-report/1", "You are the Implementer. Carry out the approved plan, changing only the allowed paths, run the tests and report what you changed."],
  CORRECTION: ["nexus.implementation-report/1", "You are the Implementer. Correct the blocking findings, run the tests and answer every finding."],
  INDEPENDENT_REVIEW: ["nexus.review-findings/1", "You are an independent Reviewer with a read-only copy. Judge it against the requirements. Do not take the report's word for anything."],
  ARCHITECT_ASSESSMENT: ["nexus.verification-result/1", "You are the Architect. Verify each requirement against what is there now."],
};

const SOURCES = "requirementSources says which requirements are the project's and which are this assignment's: the project's govern the project as a whole, the assignment's are this task's deliverables and acceptance criteria.";

/**
 * `blueprint`: the owner's requirement and blueprint documents, for the roles that are handed them (the Architect and the Reviewer). They
 * are given by their path inside the blueprint folder; where that folder is on this computer is not said, like everything else.
 */
// Said only where the assignment owes them (engine.ts, DELIVERY_KEY).
const DELIVERY: Partial<Record<AgentRequest["step"], string>> = {
  IMPLEMENTATION: "Also give `delivery`: how the owner installs, starts and uses what you built, as it is now. Say the kind of application, its prerequisites and dependencies, and its known limitations. Give `entry` only for a file of the workspace that is opened to use it (an .html page), and `address` only for an address of this computer (http://127.0.0.1) where it answers once started. `reach`: this-computer unless it is built to be served to other devices. State only what you have checked; NEXUS runs none of it.",
  CORRECTION: "Also give `delivery` again, complete and true of the work after your corrections: how the owner installs, starts and uses it, its prerequisites and its known limitations. Where the only finding is that these instructions are wrong and no file needs changing, `changes` may be an empty list.",
  INDEPENDENT_REVIEW: "The report's `delivery` says how the owner installs, starts and uses the work: check it against what is there, and make a blocking finding of anything in it that is wrong or missing.",
  ARCHITECT_ASSESSMENT: "Also verify the report's `delivery` instructions against what is there, and answer in `delivery` with result met or unmet and your evidence. Where it is unmet, say in an evidence item of kind note exactly what is wrong or missing: that is what the Implementer is given to correct. `overall` is pass only if it is met too.",
};

export function providerTask(req: AgentRequest, native = false, blueprint: BlueprintDocs | null = null): string {
  const input = req.step === "ARCHITECTURE_ASSESSMENT" ? { ...req.input, workspaceRoot: HERE }
    : req.step === "IMPLEMENTATION" ? { ...req.input, workspace: { ...req.input.workspace, root: HERE } }
    : req.input;
  const [answer, step] = STEPS[req.step];
  const owed = req.context.delivery === true ? DELIVERY[req.step] : undefined;
  const instructions = owed === undefined ? step : `${step} ${owed}`;
  const requirements = req.context.requirements;
  const own = requirements.filter(isAssignmentRequirement).map((r) => r.id);
  // Both sets are requirements and are covered alike; which is which is said beside them.
  const sources = own.length === 0 ? null : { project: requirements.filter((r) => !isAssignmentRequirement(r)).map((r) => r.id), assignment: own };
  return JSON.stringify({
    schema: "nexus.provider-task/1", role: req.role, step: req.step, instructions: `${instructions} ${native ? NATIVE : ALWAYS}${sources ? ` ${SOURCES}` : ""}`, answer, maxTurns: req.maxTurns,
    ids: { projectId: req.projectId, assignmentId: req.assignmentId, sessionId: req.sessionId },
    requirements, ...(sources ? { requirementSources: sources } : {}), allowedPaths: req.context.allowedPaths, input, ...(owed === undefined ? {} : { deliveryRequired: true }),
    ...(blueprint === null || req.step === "IMPLEMENTATION" || req.step === "CORRECTION" ? {} : { blueprint }),
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function fromProvider(req: AgentRequest, output: unknown): unknown {
  if (req.step !== "ARCHITECTURE_ASSESSMENT" || !isRecord(output) || !isRecord(output.workspace) || output.workspace.root !== HERE) return output;
  return { ...output, workspace: { ...output.workspace, root: req.context.workspaceRoot } };
}
