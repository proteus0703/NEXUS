// What an assignment asks for, beside what its project asks for. Both live in the same frozen snapshot, so the plan, the approvals and the reviews
// bind to them as they always have; the assignment's own are told apart by their ids. Pure.
import { NexusError } from "./errors.ts";
import type { Requirement } from "./registry.ts";

const PREFIX = "AR-";
export const isAssignmentRequirement = (r: { id: string }): boolean => r.id.startsWith(PREFIX);

const MAX_PARAGRAPHS = 50;
const MAX_PARAGRAPH = 2000;

/** The owner's multiline text, one requirement for each paragraph (paragraphs are set apart by an empty line). The words are kept as written. */
export function parseAssignmentText(text: unknown): Requirement[] {
  const bad = (message: string): never => { throw new NexusError("INVALID_INPUT", message); };
  if (typeof text !== "string") return bad("say what this assignment requires");
  const paragraphs = text.replace(/\r\n?/g, "\n").split(/\n[^\S\n]*\n/).map((p) => p.replace(/^\n+|\s+$/g, "")).filter((p) => p.trim() !== "");
  if (paragraphs.length === 0) return bad("say what this assignment requires");
  if (paragraphs.length > MAX_PARAGRAPHS) return bad(`give at most ${MAX_PARAGRAPHS} paragraphs of requirements`);
  if (paragraphs.some((p) => p.length > MAX_PARAGRAPH)) return bad(`a paragraph of requirements is at most ${MAX_PARAGRAPH} characters: split it with an empty line`);
  return paragraphs.map((p, i) => ({ id: `${PREFIX}${i + 1}`, text: p }));
}

/** The assignment's own requirements of a snapshot, as the text the owner edits. */
export const assignmentText = (requirements: readonly Requirement[]): string => requirements.filter(isAssignmentRequirement).map((r) => r.text).join("\n\n");
