/**
 * Adaptive reasoning effort (NEXUS-10; the owner's decision of 2026-12-20). Pure: a task is classified by its step, its
 * words and its correction cycle. No model is asked, so classifying costs nothing.
 *
 * The answer is what NEXUS would send to the program at the next run. No provider reports a reasoning setting back, so
 * nothing here is ever evidence that it took effect.
 */
import type { Role } from "../agents.ts";
import { NexusError } from "../errors.ts";
import type { AgentStep } from "../workflow.ts";

export const LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Level = (typeof LEVELS)[number];
export const isLevel = (v: unknown): v is Level => (LEVELS as readonly unknown[]).includes(v);
const rank = (level: Level): number => LEVELS.indexOf(level);
const lower = (a: Level, b: Level): Level => (rank(a) <= rank(b) ? a : b);

export const KIND_LEVEL = {
  reading: "low", documentation: "low", summary: "low", "predefined-tests": "low", administration: "low",
  research: "medium", coding: "medium", debugging: "medium", integration: "medium",
  "complex-debugging": "high", security: "high", architecture: "high", "data-integrity": "high",
  exceptional: "xhigh",
} as const satisfies Record<string, Level>;
export type TaskKind = keyof typeof KIND_LEVEL;

/** NEXUS's own automatic mode, as it is stored. A provider's own "auto" is another thing and keeps its name. */
export const AUTOMATIC = "automatic";

/**
 * What is classified: the step, the words of its requirements and findings, and how often it has been corrected. The
 * `context` is what else is known of the assignment (its title, the plan, the changes under review): it can raise the
 * level and never lowers it, so that a routine title does not make consequential requirements routine.
 */
export interface EffortTask { step: AgentStep | "CONNECTION_CHECK"; texts: readonly string[]; context?: readonly string[]; cycle: number }

/** Where a mistake is costly. Any one statement that speaks of these decides for the whole task. */
const CONSEQUENTIAL: ReadonlyArray<readonly [TaskKind, RegExp]> = [
  ["security", /\b(?:secur\w*|auth|authenticat\w*|authori[sz]\w*|passwords?|passwd|credentials?|secrets?|tokens?|encrypt\w*|decrypt\w*|permissions?|sandbox\w*|injection|vulnerab\w*|access(?: control)?|sign[- ]?(?:in|up)|log[- ]?(?:in|on)|accounts?|sessions?|cookies?|pins?|salt(?:ed|ing)?|hash\w*|(?:api|private|signing)[- ]?keys?|jwt|csrf|xss|cross[- ]site|tls|ssl|certificates?|signatures?|webhooks?|sql|sanitis\w*|sanitiz\w*|escap\w*|user input|upload\w*|rate[- ]limit\w*|admin\w*|brute[- ]force|reset[- ]link|privacy|private|personal (?:data|information)|salar(?:y|ies)|(?:who|only [\w ]{1,40}) (?:may|can)|must(?: not|n't) be able|other users?)\b/i],
  ["data-integrity", /\b(?:data (?:integrity|loss)|corrupt\w*|migrat\w*|transactions?|backups?|restor\w*|concurren\w*|race condition|delet\w*|drop(?:s|ped|ping)?|purg\w*|wip(?:e|es|ed|ing)|eras\w*|overwrit\w*|truncat\w*|database|schema|columns?|audit|append[- ]only|ledger|payments?|balances?|money|amounts?|invoices?|currenc\w*|cents?|withdraw\w*|refunds?|billing|roll\w*[- ]?back|same record|at the same time|arrive together|twice|production)\b/i],
  ["complex-debugging", /\b(?:deadlocks?|intermittent\w*|memory leaks?|crash\w*|non-?deterministic|heisenbug)\b/i],
  ["architecture", /\b(?:architect\w*|design decisions?|redesign\w*)\b/i],
];
/** A statement that asks for something to be built is not routine, whatever else it mentions. */
const BUILDS = /\b(?:implement\w*|add\w*|build\w*|creat\w*|functions?|api|endpoints?|features?|returns?|contains?|remov\w*|enforc\w*|writ(?:e|es|ing)|mov(?:e|es|ing)|stor(?:e|es|ing)|strip\w*|revok\w*|then|bugs?|fail\w*|errors?|wrong|broken)\b/i;
const ROUTINE: ReadonlyArray<readonly [TaskKind, RegExp]> = [
  ["documentation", /\b(?:documentation|readme|docs|changelog|typos?|spelling|comments?)\b|^\s*document\b/i],
  ["summary", /\bsummar\w*/i],
  ["predefined-tests", /\brun (?:the )?(?:existing |predefined )?tests?\b|\btests? pass(?:es)?\b/i],
  ["administration", /\b(?:rename\w*|tidy|housekeeping|inventory|reformat\w*)\b/i],
  ["reading", /^\s*(?:read|list)\b/i],
];
const ORDINARY: ReadonlyArray<readonly [TaskKind, RegExp]> = [
  ["research", /\b(?:research\w*|investigat\w*|compar\w*|evaluat\w*|analy[sz]\w*)\b/i],
  ["integration", /\bintegrat(?!ity)\w*/i],
  ["debugging", /\b(?:bugs?|debug\w*|fix\w*|errors?|fail\w*)\b/i],
];
const USUAL: Record<EffortTask["step"], TaskKind> = {
  ARCHITECTURE_ASSESSMENT: "research", IMPLEMENTATION: "coding", INDEPENDENT_REVIEW: "research",
  CORRECTION: "debugging", ARCHITECT_ASSESSMENT: "research", DELEGATION_DECISION: "research", CONTINUATION_DECISION: "research", VERIFICATION_BRIEFING: "research", CONNECTION_CHECK: "administration",
};
/** A longer statement is not judged routine. */
const ROUTINE_LENGTH = 2_000;
/** A statement is read to this length, so that hostile text cannot cost time; a longer one is not judged at all. */
const READ = 100_000;
/** The words the rules above can read are English. A sentence without one of these small words is taken not to be. */
const ENGLISH = /\b(?:a|an|the|and|or|of|to|in|on|for|with|is|are|be|it|its|that|this|each|every|not|must|when|from|by|at|as|all|any|no|only|if|then|what|which|who|how|can|may|will|should|does|do|has|have|me|my)\b/i;
/** Uncertainty: what cannot be judged is not taken to be harmless. */
function unjudged(text: string): boolean {
  return text.length > READ || /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Devanagari}\p{Script=Thai}]/u.test(text)
    || (text.trim().split(/\s+/).length >= 4 && !ENGLISH.test(text));
}

const hit = (rules: typeof ROUTINE, text: string): TaskKind | undefined => rules.find(([, pattern]) => pattern.test(text))?.[0];
/** What makes a statement costly to get wrong, if anything does; "unjudged" counts as security. */
const consequence = (text: string): TaskKind | undefined => hit(CONSEQUENTIAL, text.slice(0, READ)) ?? (unjudged(text) ? "security" : undefined);

function kindOf(text: string, step: EffortTask["step"]): TaskKind {
  return consequence(text) ?? (BUILDS.test(text) || text.length > ROUTINE_LENGTH ? undefined : hit(ROUTINE, text)) ?? hit(ORDINARY, text) ?? USUAL[step];
}

export function classify(task: EffortTask): { kind: TaskKind; level: Level; reason: string } {
  const found = [...task.texts.map((text) => kindOf(text, task.step)), ...(task.context ?? []).flatMap((text) => consequence(text) ?? [])];
  let kind = found.reduce<TaskKind>((best, k) => (rank(KIND_LEVEL[k]) > rank(KIND_LEVEL[best]) ? k : best), found[0] ?? USUAL[task.step]);
  let reason = found.length ? `the task reads as ${kind}` : `the step is usually ${kind}`;
  if (task.step === "CORRECTION" && task.cycle >= 2) {
    const next: TaskKind = kind === "security" || kind === "data-integrity" ? "exceptional" : "complex-debugging";
    if (rank(KIND_LEVEL[next]) > rank(KIND_LEVEL[kind])) {
      reason = `correction cycle ${task.cycle} of ${kind} work: ${next}`;
      kind = next;
    }
  }
  return { kind, level: KIND_LEVEL[kind], reason };
}

/** What the owner sets for a project. */
export interface EffortSettings {
  economy: boolean;
  ceiling: Level | null;
  roleCeilings: Partial<Record<Role, Level>>;
  /** AUTO goes above this only with the owner's approval. */
  approvalAbove: Level;
}
export const DEFAULT_EFFORT_SETTINGS: Readonly<EffortSettings> = Object.freeze({ economy: false, ceiling: null, roleCeilings: {}, approvalAbove: "high" });

const ROLES: readonly Role[] = ["architect", "implementer", "reviewer"];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const invalid = (message: string): never => { throw new NexusError("INVALID_INPUT", message); };

/** A change to the settings, from untrusted input. What is not named stays; `null` takes a ceiling away. */
export function parseEffortSettings(input: unknown, current: Readonly<EffortSettings>): EffortSettings {
  if (!isRecord(input) || Object.keys(input).some((k) => !["economy", "ceiling", "roleCeilings", "approvalAbove"].includes(k))) return invalid("effort settings are economy, ceiling, roleCeilings and approvalAbove");
  const level = (v: unknown, what: string): Level => (isLevel(v) ? v : invalid(`${what} is one of ${LEVELS.join(", ")}`));
  const next: EffortSettings = { ...current, roleCeilings: { ...current.roleCeilings } };
  if (input.economy !== undefined) next.economy = typeof input.economy === "boolean" ? input.economy : invalid("economy is on or off");
  if (input.ceiling !== undefined) next.ceiling = input.ceiling === null ? null : level(input.ceiling, "the project ceiling");
  if (input.approvalAbove !== undefined) next.approvalAbove = level(input.approvalAbove, "the level that needs approval");
  if (input.roleCeilings !== undefined) {
    if (!isRecord(input.roleCeilings) || Object.keys(input.roleCeilings).some((k) => !(ROLES as readonly string[]).includes(k))) return invalid("role ceilings are for the architect, implementer and reviewer");
    for (const role of ROLES) {
      const value = input.roleCeilings[role];
      if (value === null) delete next.roleCeilings[role];
      else if (value !== undefined) next.roleCeilings[role] = level(value, `the ${role}'s ceiling`);
    }
  }
  return next;
}

export interface EffortInput {
  /** The owner's choice for the role or connection: a level, AUTOMATIC, a provider's own "auto", or nothing. */
  configured: string | null;
  /** The settings the model takes, in its provider's words. */
  supported: readonly string[];
  /** Local inference (exempt.ts): the configured setting is left exactly as it is. */
  exempt: boolean;
  role: Role;
  task: EffortTask;
  settings: Readonly<EffortSettings>;
  /** Whether use could be charged. Since NEXUS-15 (owner decision 3) automatic effort applies to it too, within the ceilings; it still decides the local exemption. */
  chargeable?: boolean;
  /** The owner's approval for this assignment, if there is one. */
  grant: Level | null;
  /** For a child agent: the only things it takes from its parent. It is judged on its own task and model. */
  parent?: { economy: boolean; ceiling: Level | null };
}
export interface EffortDecision {
  mode: "auto" | "fixed" | "local-exempt";
  configured: string | null;
  /** What is to be sent to the program; null when nothing is. */
  applied: string | null;
  /** "refused": the model takes settings and none that is permitted: nothing is sent and no provider run starts. */
  status: "chosen" | "unsupported" | "exempt" | "refused";
  kind: TaskKind | null;
  /** What the choice was before approvals, ceilings and the model's own settings. */
  wanted: Level | null;
  /** Whether economy mode lowered it. */
  economy: boolean;
  awaitingApproval: Level | null;
  rationale: string[];
}

export function decideEffort(input: EffortInput): EffortDecision {
  const { configured, settings, parent } = input;
  const base = { configured, kind: null, wanted: null, economy: false, awaitingApproval: null };
  if (input.exempt) {
    return {
      ...base, mode: "local-exempt", status: "exempt", applied: configured === AUTOMATIC ? null : configured,
      rationale: ["local inference: its configured reasoning setting is left as it is"],
    };
  }
  const auto = configured === AUTOMATIC;
  const mode = auto ? "auto" as const : "fixed" as const;
  const supported = input.supported.filter(isLevel).sort((a, b) => rank(a) - rank(b));
  const ceilings = [[settings.ceiling, "project ceiling"], [settings.roleCeilings[input.role] ?? null, "role ceiling"], [parent?.ceiling ?? null, "parent's ceiling"]] as const;
  const nothing = (status: "unsupported" | "refused", why: string): EffortDecision => ({ ...base, mode, status, applied: null, rationale: [why] });
  if (configured === null) return nothing("unsupported", "no reasoning setting is configured: nothing is sent");
  if (configured === "auto" && input.supported.includes("auto")) {
    if (ceilings.some(([limit]) => limit !== null)) return nothing("refused", "the provider's own automatic setting cannot be held to your effort ceiling: name a setting or take the ceiling away");
    return { ...base, mode, status: "chosen", applied: "auto", rationale: ["the provider's own automatic setting, as you chose it"] };
  }
  if (supported.length === 0) return nothing("unsupported", "the model takes no reasoning setting NEXUS can choose: nothing is sent");

  const rationale: string[] = [];
  const found = auto ? classify(input.task) : null;
  const wanted: Level | null = found ? found.level : isLevel(configured) ? configured : null;
  if (wanted === null) return nothing("refused", `"${configured.slice(0, 40)}" is not a reasoning setting this model takes`);
  let level = wanted;
  rationale.push(found ? found.reason : `fixed by the owner at ${level}`);

  let economy = false;
  if (auto && (settings.economy || parent?.economy === true)) {
    // High-consequence work stays high; only an exceptional step above it, and ordinary work, come down.
    if (level === "medium") level = "low";
    else if (rank(level) > rank("high")) level = "high";
    economy = level !== wanted;
    if (economy) rationale.push(`economy mode: ${level}`);
  }

  let awaitingApproval: Level | null = null;
  if (auto && rank(level) > rank(settings.approvalAbove)) {
    const allowed = input.grant !== null && rank(input.grant) > rank(settings.approvalAbove) ? input.grant : settings.approvalAbove;
    if (rank(level) > rank(allowed)) {
      awaitingApproval = level;
      level = allowed;
      rationale.push(`${awaitingApproval} needs your approval: ${level} until then`);
    } else rationale.push(`above ${settings.approvalAbove} with your approval`);
  }

  let cap: Level | null = null;
  for (const [limit, named] of ceilings) {
    if (limit === null || (cap !== null && rank(limit) >= rank(cap))) continue;
    cap = limit;
    if (rank(level) > rank(limit)) rationale.push(`${named}: ${limit}`);
  }
  const lowered = cap !== null && rank(cap) < rank(level);
  if (cap !== null) level = lower(level, cap);

  const result = { configured, mode, kind: found?.kind ?? null, wanted, economy, awaitingApproval, rationale };
  // Never more than what was decided; and a setting of the owner's own is sent as it is or not at all, ceilings aside.
  const applied = supported.filter((v) => rank(v) <= rank(level)).at(-1);
  if (applied === undefined || (!auto && !lowered && applied !== level)) {
    rationale.push(auto || lowered ? `the model offers nothing at or below ${level}: nothing is sent` : `this model does not offer ${level}: nothing is sent`);
    return { ...result, status: "refused", applied: null };
  }
  if (applied !== level) rationale.push(`${level} is not offered by this model: ${applied}`);
  return { ...result, status: "chosen", applied };
}
