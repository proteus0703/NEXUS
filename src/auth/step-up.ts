/**
 * Which operations need the owner's password again (NEXUS-06).
 *
 * The rule: whatever widens what can happen or what it may cost, spends a decision that cannot be taken back, or sends
 * data out of NEXUS. Rejecting an assignment is such a decision (NEXUS-08).
 * Whatever only STOPS work (halt, pause, execution stop) never asks: an emergency control must not wait for a password.
 */

export const STEP_UP_ACTIONS = Object.freeze({
  "approval.confirm": "Accept a candidate (final approval)",
  "assignment.reject": "Reject an assignment (final)",
  "run.repeat": "Run a step again although its finished work is kept",
  "correction.extend": "Allow one more correction cycle",
  "team.change": "Change which models a project's team or a preset uses",
  "halt.clear": "Clear an emergency halt",
  "work.resume-all": "Resume all paused projects",
  "project.resume": "Resume a paused project",
  "project.archive": "Archive or restore a project",
  "execution.permissions": "Change what agents may do on this computer",
  "limits.change": "Change how much agents may run or spend",
  "resources.change": "Change what programs on this computer may use",
  "connection.change": "Approve, change or remove a provider connection",
  "credential.change": "Store or delete a provider credential",
  "evidence.export": "Export an evidence package",
  "workspace.resolve": "Keep a mixed workspace on a branch",
  "cost.reconcile": "Record what an unreported cost was",
  "delegation.grant": "Let agents run commands while you are away",
  "files.delete": "Delete files from a project folder",
  "files.cleanup-authority": "Change which generated files NEXUS may delete by itself",
} as const);

export type StepUpAction = keyof typeof STEP_UP_ACTIONS;

/**
 * The actions that still take the password each time (NEXUS-15, owner decision 5): those that cannot be taken back, and giving agents authority
 * that is used while nobody watches (delegation.ts). Accepting a candidate and
 * rejecting an assignment are final; an export leaves NEXUS; a credential that is deleted is gone; a recorded cost stays recorded. Every other
 * action above is an ordinary one: the owner who signed in with the password in this session is not asked for it again, and the action is
 * audited as before. A session ends by itself when it is idle or old (auth/service.ts), and then the sign-in asks for the password.
 */
export const ALWAYS_CONFIRMED: readonly StepUpAction[] = ["approval.confirm", "assignment.reject", "evidence.export", "credential.change", "cost.reconcile", "delegation.grant", "files.delete", "files.cleanup-authority"];
export const needsPasswordEachTime = (action: StepUpAction): boolean => ALWAYS_CONFIRMED.includes(action);
export interface StepUpNeed { action: StepUpAction; target: string | null }

export const isStepUpAction = (v: unknown): v is StepUpAction => typeof v === "string" && Object.hasOwn(STEP_UP_ACTIONS, v);

/** What a target may look like: an identifier, never free text. */
export const STEP_UP_TARGET = /^[A-Za-z0-9_.:-]{1,80}$/;

/** UI routes (src/ui/actions.ts) that need it: the action, and which field of the body names what it applies to. */
const BY_ROUTE: Readonly<Record<string, readonly [StepUpAction, string | null]>> = {
  "confirm": ["approval.confirm", "requestId"],
  // Which models do the work, and so what it may cost. Removing a preset changes no team and needs none of this.
  "team": ["team.change", "projectId"],
  "preset-apply": ["team.change", "projectId"],
  "preset-save": ["team.change", "id"],
  "clear-halt": ["halt.clear", null],
  "project-clear-halt": ["halt.clear", "projectId"],
  "resume-all": ["work.resume-all", null],
  "project-resume": ["project.resume", "projectId"],
  "project-archive": ["project.archive", "projectId"],
  "execution-role": ["execution.permissions", "projectId"],
  "execution-workspace": ["execution.permissions", "projectId"],
  // It decides what the next commit records (NEXUS-09C.4). The branch is part of what is confirmed.
  "execution-switch-resolve": ["workspace.resolve", "projectId"],
  // It lets chargeable work go on after a cost nobody reported (NEXUS-09C.4).
  "provider-cost-reconcile": ["cost.reconcile", "ref"],
  "limits": ["limits.change", null],
  "execution-limits": ["resources.change", "projectId"],
  "project-settings": ["limits.change", "projectId"],
  // How much effort, and so allowance or money, a run may take (NEXUS-10).
  "effort-settings": ["limits.change", "projectId"],
  "effort-escalate": ["limits.change", "assignmentId"],
  "connection-save": ["connection.change", "id"],
  "connection-remove": ["connection.change", "id"],
  // The stand-in provider (NEXUS-07). Confirming an approval widens what may run; so does giving a role a connection, which
  // is also which "model" does its work. Checking, asking and taking an approval back ask for nothing.
  "provider-approval-confirm": ["connection.change", "id"],
  // A live run is authorised separately from an approval (NEXUS-14), and as deliberately.
  "provider-live-authorise": ["connection.change", "id"],
  // One consent (NEXUS-15): acceptance, approval and the runs it is for. An ordinary action of the signed-in owner.
  "provider-consent": ["connection.change", "id"],
  "provider-role": ["team.change", "projectId"],
  // Direct role configuration makes the role's connection and sets the role to it in one act; where a provider's program is, is which program runs.
  "provider-role-configure": ["connection.change", "projectId"],
  "provider-program-location": ["connection.change", "providerId"],
  // A connection the owner makes or removes (NEXUS-08). What it may do is what a later approval is of.
  "provider-connection-save": ["connection.change", "id"],
  "provider-connection-remove": ["connection.change", "id"],
  "export": ["evidence.export", "project"],
  // NEXUS-08: a repeat may be charged again; a time limit decides how long a step may run and spend.
  "completed-work-run-again": ["run.repeat", "runId"],
  "time-limits": ["limits.change", "projectId"],
  "execution-policy": ["limits.change", "projectId"],
  "assignment-recover": ["limits.change", "assignmentId"],
  // Files that are deleted are gone, and authority to delete is used while nobody watches: the password each time.
  "artifact-folders": ["files.cleanup-authority", "projectId"],
  "remove-generated-files": ["files.delete", "assignmentId"],
  "project-purge": ["files.delete", "projectId"],
};

/** The confirmation a request to `route` needs, or null. The browser and the server both derive it from the same body. */
export function stepUpFor(route: string, body: Readonly<Record<string, unknown>>): StepUpNeed | null {
  const named = (value: unknown): string | null => (typeof value === "string" && STEP_UP_TARGET.test(value) ? value : null);
  // A project given a workspace is one whose agents may act on this computer; one given a preset's team starts with the
  // models that preset names. With neither, nothing is granted.
  const given = (value: unknown): boolean => typeof value === "string" && value !== "";
  if (route === "project-create") {
    if (given(body.workspace)) return { action: "execution.permissions", target: null };
    return given(body.presetId) ? { action: "team.change", target: null } : null;
  }
  // Allowing another correction cycle spends more on the same work, and a rejection is final. No other decision asks here
  // (acceptance asks at its second step). Saying the request is of another kind does not get round this: the broker
  // refuses a decision that does not match.
  if (route === "decision") {
    if (body.verdict === "reject") return { action: "assignment.reject", target: named(body.requestId) };
    return body.verdict === "approve" && body.requestedDecision === "extend_correction_limit" ? { action: "correction.extend", target: named(body.requestId) } : null;
  }
  // Delegated permissions: giving them, and allowing what was left to the owner, ask. Taking them back never does.
  if (route === "assignment-allow-escalated" || (route === "assignment-delegate" && body.on !== false)) return { action: "delegation.grant", target: named(body.assignmentId) };
  if (!Object.hasOwn(BY_ROUTE, route)) return null;
  const [action, field] = BY_ROUTE[route]!;
  let value = field === null ? null : body[field];
  // Limits of one assignment are their own target, so that a confirmation for the project's does not fit them.
  if (route === "execution-limits" && typeof value === "string" && typeof body.assignmentId === "string") value = `${value}:${body.assignmentId}`;
  return { action, target: named(value) };
}
