// @ts-check
// Turns one conversation on screen into Markdown or plain text. Pure: the browser saves the result; no service is involved.
// It is given only the project's name, the assignment's title and that role's messages, so it cannot include configuration,
// connections or anything belonging to another project.

import { formatSize } from "./compose.js";
import { ROLE_NAME } from "./conversation.js";
import { formatTime } from "./view.js";

/** @typedef {import("./conversation.js").Item} Item */

/** @param {string} text */
const slug = (text) => text.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "untitled";

/** @param {Item["from"]} from */
const who = (from) => (from === "owner" ? "You" : from === "nexus" ? "NEXUS" : ROLE_NAME[from]);

/** @param {Item} item */
function sender(item) {
  if (item.kind === "handover") return `Handover from ${who(item.from)}: ${item.title}`;
  if (item.kind === "note") return "You, not delivered";
  if (item.kind === "system") return "NEXUS notice";
  return who(item.from);
}

/** @typedef {{ modelCalled: number, startedOnly: number, startRefused: number, unconfirmed: number, notRequested: number }} Shown */
/** @typedef {{ classification: string, real: number, synthetic: number, unresolved: number, shown?: Shown | null }} Execution */

/**
 * What an export from the application says of the project's recorded provider runs. The server classed each run from the record; this only
 * puts that into words, and says nothing it was not told. Two things are kept apart:
 * - whose a run was (a real provider's connection, NEXUS's scripted stand-in, or not classified), and
 * - what the record shows happened (`shown`, the classes the evidence record keeps). A run on a real provider's connection is not thereby a
 *   run of its program: one whose start was refused started nothing, and one with only a request on record is uncertain.
 * Without `shown`, nothing is said of whether any program started.
 * @param {Execution | null | undefined} e
 */
export function executionLine(e) {
  const WHERE = "Which run is which is in the run records (Provider runs, and the evidence package), not in this export.";
  const runs = (/** @type {number} */ n) => `${n} run${n === 1 ? "" : "s"}`;
  if (!e) return `How this project's runs were made was not sent with this conversation, so this export does not say. ${WHERE}`;
  if (e.classification === "none") return "No provider run is on record for this project: nothing in this conversation came from a model called through a provider.";
  const parts = [];
  const s = e.shown;
  if (e.real > 0 && !s) {
    parts.push(`${runs(e.real)} on a real provider's connection: what the record shows of them (whether the provider's program started, and whether a model was called) was not sent with this conversation, so this export does not say.`);
  } else if (s) {
    if (s.modelCalled > 0) parts.push(`Confirmed provider execution (${runs(s.modelCalled)}): the vendor's own program reported a turn, a tool use or token usage, so it ran and a model was called.`);
    if (s.startedOnly > 0) parts.push(`Provider program started, model call not shown (${runs(s.startedOnly)}): the vendor's program started, and no turn, tool use or token usage is on record. Whether a model was called cannot be told.`);
    if (s.startRefused > 0) parts.push(`Requested, start refused (${runs(s.startRefused)}): a request to a provider's program is on record and the program was not started. No model was called for ${s.startRefused === 1 ? "it" : "them"}.`);
    if (s.unconfirmed > 0) parts.push(`Uncertain execution (${runs(s.unconfirmed)}): a request to a provider's program is on record and nothing the program reported is. Whether it ran or called a model cannot be told.`);
    if (s.notRequested > 0) parts.push(`Refused before any request (${runs(s.notRequested)}): the run was on a real provider's connection and the provider was never asked. Nothing ran for ${s.notRequested === 1 ? "it" : "them"}.`);
    const told = s.modelCalled + s.startedOnly + s.startRefused + s.unconfirmed + s.notRequested;
    if (e.real > told) parts.push(`${runs(e.real - told)} on a real provider's connection of which nothing more was sent: whether the program started is not said here.`);
  }
  if (e.synthetic > 0) parts.push(`Historical synthetic execution (${runs(e.synthetic)}): made by a scripted stand-in of NEXUS's own, in an earlier version. No model was called for ${e.synthetic === 1 ? "it" : "them"} and ${e.synthetic === 1 ? "its" : "their"} figures are made up.`);
  if (e.unresolved > 0) parts.push(`Not classified (${runs(e.unresolved)}): the connection is on no record, so what made ${e.unresolved === 1 ? "it" : "them"} cannot be told. ${e.unresolved === 1 ? "It is" : "They are"} not counted as a real provider's and not as the stand-in's.`);
  if (e.real === 0 && e.unresolved === 0) parts.push("No run on a real provider's connection is on record for this project.");
  return `Provider runs on record for this project. ${parts.join(" ")} ${WHERE}`;
}

/**
 * @param {{ projectName: string, assignmentTitle: string, role: "architect" | "implementer" | "reviewer", items: Item[], format: "md" | "txt", local?: boolean, live?: boolean, product?: boolean, execution?: Execution | null, when?: (iso: string) => string }} input
 * `local` says the project's work really acted on this computer. `when` writes an instant, with its zone.
 * @returns {{ name: string, type: string, text: string }}
 */
export function exportConversation({ projectName, assignmentTitle, role, items, format, local = false, live = false, product = false, execution = null, when = (iso) => `${formatTime(iso)} UTC` }) {
  const md = format === "md";
  // The application: the heading claims nothing about any run. Which runs called a model, and which were played by NEXUS's own scripts before a
  // role had a provider connection, is in the records; this text does not relabel either kind.
  const head = product ? [
    md ? "# NEXUS conversation" : "NEXUS conversation",
    "",
    executionLine(execution),
    "",
    `Project: ${projectName}`,
    `Assignment: ${assignmentTitle}`,
    `Role: ${ROLE_NAME[role]}`,
    `Messages: ${items.length}`,
  ] : [
    live ? (md ? "# NEXUS conversation" : "NEXUS conversation") : md ? "# Simulated NEXUS conversation" : "Simulated NEXUS conversation",
    "",
    live ? "In this project a role is set to a real provider connection: a run of that role is made through the vendor's own program and may have called a model. This export does not show which runs did; the provider run records do. The other roles are simulated."
      : "SIMULATED: synthetic content from the NEXUS demonstration. No live agent wrote or received any of it.",
    ...(local && !live ? ["The reasoning was simulated. The files, programs and browser checks this conversation describes were real, on this computer."] : []),
    "",
    `Project: ${projectName}`,
    `Assignment: ${assignmentTitle}`,
    `Role: ${ROLE_NAME[role]}`,
    `Messages: ${items.length}`,
  ];
  const body = items.map((item) => {
    const line = `${when(item.at)}, ${sender(item)}`;
    const files = item.files?.length
      ? `\n\nAttachments (names only; the files were not delivered and are not included):\n${item.files.map((f) => `- ${f.name} (${formatSize(f.size)})`).join("\n")}`
      : "";
    return `${md ? "### " : "---- "}${line}\n\n${item.text}${files}`;
  });
  return {
    name: `nexus-${live || product ? "" : "simulated-"}${slug(projectName)}-${slug(assignmentTitle)}-${role}.${format}`,
    type: md ? "text/markdown" : "text/plain",
    text: `${head.join("\n")}\n\n${body.length ? body.join("\n\n") : "No messages in this conversation."}\n`,
  };
}
