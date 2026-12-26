/**
 * What a confirmation is for (NEXUS-07, R10). A password given again approves one request exactly: its route, its action
 * and target, the values it carries and the state those values act on. The server works this out itself, once to ask and
 * again to act, and the two must be the same: a different value, or something changed in between, is a different digest.
 *
 * The words returned with it are what the owner is shown before typing the password. Everything here only reads.
 */
import { createHash } from "node:crypto";
import { runtimeWords } from "../providers/runtime.ts";
import { removalRequest } from "../runner/artifacts.ts";
import { purgeRequest, sizeText } from "../runner/storage.ts";
import { stepUpFor, type StepUpNeed } from "../auth/step-up.ts";
import { effortGrant, effortSettings } from "../effort/store.ts";
import type { Db } from "../db.ts";
import { configurationDigest, type Connection as ProviderConnection } from "../capabilities/connection.ts";
import { canonicalJson } from "../digest.ts";
import type { Engine } from "../engine.ts";
import { NexusError } from "../errors.ts";
import type { ExecutionService } from "../execution/service.ts";
import { redact } from "../redact.ts";
import type { ProviderService } from "../runner/service.ts";
import type { Role } from "../agents.ts";
import { formatDuration, maxStepMs } from "../steptime.ts";
import { chargeable, chargeableConnection, EFFORT_LABEL, modelById, PAID_CREDITS_NOTE, providerById } from "../workspace/catalogue.ts";
import { billingOf, DEFAULT_TEAM, isChargeable, listConnections, listPresets, readLimits, readProjectSettings, readTeam, ROLES } from "../workspace/config.ts";
import type { Billing, Connection, Team } from "../workspace/types.ts";

export interface Confirmation extends StepUpNeed { digest: string; summary: string[] }
export interface ConfirmationContext { engine: Engine; db: Db; execution?: ExecutionService; providers?: ProviderService }

type Body = Readonly<Record<string, unknown>>;
/** `state` is what the request would act on; it goes into the digest and is never sent. */
interface Described { state: unknown; summary: string[] }

const LINES = 24;
const LINE = 240;
/** One line of plain text: nothing that could break it up, turn it round or carry a credential. */
const line = (text: string): string => {
  const flat = redact(text.slice(0, 4 * LINE)).replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ");
  return flat.length > LINE ? `${flat.slice(0, LINE - 3)}...` : flat;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const shown = (v: unknown): string => (v === undefined || v === null ? "not set" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** "name: before -> after" for every key whose value would differ. */
function changes(before: object, after: Record<string, unknown>): string[] {
  const old = before as Record<string, unknown>;
  const out = Object.keys(after).sort().filter((k) => JSON.stringify(old[k]) !== JSON.stringify(after[k])).map((k) => `${k}: ${shown(old[k])} -> ${shown(after[k])}`);
  return out.length > 0 ? out : ["No value changes."];
}

const BILLING: Record<Billing, string> = { local: "local", subscription: "subscription", usage: "charged by use", credits: "paid credits", unknown: "billing unknown" };

/** How a requested choice would be billed, from input that has not been checked yet. */
const billed = (connections: Connection[], value: Record<string, unknown>): Billing =>
  billingOf(connections, { providerId: str(value.providerId), connectionId: str(value.connectionId), modelId: str(value.modelId), effort: null });

function choice(connections: Connection[], value: unknown): string {
  if (!isRecord(value)) return "nothing usable";
  const model = modelById(str(value.providerId), str(value.modelId));
  const connection = connections.find((c) => c.id === value.connectionId);
  const effort = typeof value.effort === "string" ? `, ${EFFORT_LABEL[value.effort] ?? value.effort} effort` : "";
  return `${model?.name ?? str(value.modelId)}${effort}, on "${connection?.name ?? str(value.connectionId)}" (${BILLING[billed(connections, value)]})`;
}

/** What a team would become, role by role and beside what it is, with the connections that decide what that means. */
function team(db: Db, next: unknown, current?: Team, records = true): { connections: Connection[]; summary: string[] } {
  const wanted = isRecord(next) ? next : {};
  const all = listConnections(db);
  const used = new Set<unknown>();
  const summary: string[] = [];
  let paid = false;
  for (const role of ROLES) {
    const after = wanted[role];
    const before = current?.[role];
    if (before) used.add(before.connectionId);
    if (!isRecord(after)) continue;
    used.add(after.connectionId);
    paid ||= modelById(str(after.providerId), str(after.modelId))?.billing === "credits";
    const same = before !== undefined && choice(all, before) === choice(all, after);
    summary.push(`${role}: ${choice(all, after)}${same ? ", unchanged" : before ? ` (was ${choice(all, before)})` : ""}`);
    const model = modelById(str(after.providerId), str(after.modelId));
    if (chargeable(billed(all, after))) {
      summary.push(records
        ? `${model?.name ?? str(after.modelId)} is chargeable. Confirming records your decision to select it for the ${role}; live execution stays refused in this version.`
        : `${model?.name ?? str(after.modelId)} is chargeable. Applying this preset to a project asks you again.`);
    }
  }
  if (paid) summary.push(PAID_CREDITS_NOTE);
  return { connections: all.filter((c) => used.has(c.id)), summary };
}

/** How many projects are named before the rest are counted: each keeps asking for itself, named here or not. */
const NAMED_PROJECTS = 12;
/** What runs on a connection and is chargeable once it pays by `method`: in the default team and in each project's. */
function chargeableBy(ctx: ConfirmationContext, current: Connection, method: unknown, endpoint: unknown): string[] {
  const fields = typeof endpoint === "string" ? { ...current.fields, endpoint } : current.fields;
  const all = listConnections(ctx.db).map((c) => (c.id === current.id ? { ...c, method: method as Connection["method"], fields } : c));
  const roles = (of: Team): string => ROLES.filter((role) => of[role].connectionId === current.id && isChargeable(all, of[role]))
    .map((role) => `${role} (${modelById(of[role].providerId, of[role].modelId)?.name ?? of[role].modelId}, ${BILLING[billingOf(all, of[role])]})`).join(", ");
  const projects = ctx.engine.registry.listProjects().flatMap((p) => {
    const named = roles(readTeam(ctx.db, p.id).team);
    return named ? [`Project "${p.name}": ${named}.`] : [];
  });
  const usual = roles(DEFAULT_TEAM);
  const rest = projects.length - NAMED_PROJECTS;
  return [...(usual ? [`The default team, which a new project gets: ${usual}.`] : []), ...projects.slice(0, NAMED_PROJECTS), ...(rest > 0 ? [`And ${rest} more project(s).`] : [])];
}

const list = (v: readonly string[]): string => (v.length ? v.join(", ") : "none");
/** Every value of a provider connection, in words. A value added to a connection does not compile until it is said here. */
const PROVIDER_VALUES: { [K in Exclude<keyof Required<ProviderConnection>, "id">]: (c: ProviderConnection) => string } = {
  adapterId: (c) => `Adapter: ${c.adapterId}.`,
  transport: (c) => `Transport: ${c.transport}${c.transport === "synthetic" ? " (no vendor is contacted)" : ""}.`,
  model: (c) => `Model: ${c.model}.`,
  runtime: (c) => `Version of the provider program: ${runtimeWords(c.runtime)}.`,
  effort: (c) => `Reasoning effort: ${c.effort === "automatic" ? "automatic, chosen for each run among the model's settings, within the project's ceilings" : c.effort ?? "not set"}.`,
  tools: (c) => `Tools it may ask NEXUS for: ${list(c.tools)}. What a role may do can only narrow these.`,
  billingAllowed: (c) => `Billing allowed: ${list(c.billingAllowed)}.`,
  programs: (c) => `Programs it may run: ${c.programs === "synthetic-fixtures" ? "the stand-in project's own. What they read and their network are restricted only from inside the program, not by the operating system"
    : c.programs === "native" ? "whatever the provider's own tools run, as your Windows account, under the provider's own permission prompts. Nothing is isolated by the operating system" : c.programs}.`,
  execution: (c) => `Execution: ${c.execution === "native" ? "Standard Mode. The provider's own tools act on this computer; NEXUS records and limits runs but does not confine them" : "only NEXUS's own tools"}.`,
  permissionMode: (c) => `Permission mode: ${c.permissionMode ?? "not named"}. The provider's own prompts stay in force in it; the program must report exactly this mode when it starts, or the run is ended.`,
  nativeTools: (c) => `Provider tools it may use: ${list(c.nativeTools ?? [])}. The provider still asks you, by its own prompts, for what it does not allow by itself; where you delegate permissions to an assignment, NEXUS answers those within what you delegated. A rule with a scope, such as Bash(npm test:*), is enforced by the provider: NEXUS checks and records the tool's name, not the scope.`,
  riskDisclosure: (c) => `Risks: ${c.riskDisclosure ? `this connection is bound to the Standard Mode disclosure ${c.riskDisclosure.slice(7, 19)}. Saving does not accept it: you type your acceptance when you approve the connection` : "none named"}.`,
  isolationBackend: (c) => `Isolation backend: ${c.isolationBackend ?? "none"}.`,
  providerEgress: (c) => `Where the provider program may send data: ${c.providerEgress === "unrestricted-accepted" ? "not restricted by the operating system, which you accept" : c.providerEgress}.`,
  limits: (c) => `Limits of one run: ${c.limits ? JSON.stringify(c.limits) : "none"}.`,
};

function describe(ctx: ConfirmationContext, route: string, body: Body): Described {
  const { engine, db, execution, providers } = ctx;
  // Only an export names its project "project". For any other route that key names nothing: it must not choose the words.
  const projectId = str(body.projectId) || (route === "export" ? str(body.project) : "");
  const project = projectId ? engine.registry.getProject(projectId) : undefined;
  const named = project ? `project "${project.name}"` : `project ${projectId || "(none)"}`;

  switch (route) {
    case "team": {
      const current = project ? readTeam(db, projectId) : null;
      const next = body.role === undefined ? body.team : { [str(body.role)]: body.config };
      const said = team(db, next, current?.team);
      return { state: { current, connections: said.connections }, summary: [`Change the team of ${named}.`, ...said.summary] };
    }
    case "preset-apply": {
      const preset = listPresets(db).find((p) => p.id === body.presetId) ?? null;
      const current = project ? readTeam(db, projectId) : null;
      const said = team(db, preset?.team, current?.team);
      return {
        state: { preset, current, connections: said.connections },
        summary: [preset ? `Apply the preset "${preset.name}" to ${named}.` : "That preset no longer exists.", ...said.summary],
      };
    }
    case "preset-save": {
      const existing = listPresets(db).find((p) => p.id === body.id) ?? null;
      const said = team(db, body.team, existing?.team, false);
      return {
        state: { existing, connections: said.connections },
        summary: [existing ? `Change the preset "${existing.name}", named "${str(body.name)}" from now on.` : `Save a new preset "${str(body.name)}".`,
          "Projects keep their teams until a preset is applied to them.", ...said.summary],
      };
    }
    case "confirm":
    case "decision": {
      if (body.requestId === undefined && body.verdict === "reject") {
        const a = project && typeof body.assignmentId === "string" ? engine.get(projectId, body.assignmentId) : null;
        return { state: a ? { state: a.state, runs: a.runCount, cycle: a.correctionCycle } : null, summary: a
          ? [`End "${a.title}" of ${named} unfinished. This is final: it is recorded as rejected, not accepted or complete.`, "Its files, candidates and records are kept. Nothing is run."]
          : ["There is no such assignment."] };
      }
      const request = engine.approvals.getRequest(str(body.requestId));
      if (!request) return { state: null, summary: ["That approval request is not known."] };
      const assignment = engine.get(request.projectId, request.assignmentId);
      const what = `"${assignment?.title ?? request.assignmentId}" in project "${engine.registry.getProject(request.projectId)?.name ?? request.projectId}"`;
      const state = {
        request: { id: request.id, status: request.status, decision: request.requestedDecision, requirements: request.requirementsSnapshotDigest, candidate: request.candidateId, digest: request.candidateDigest },
        assignment: assignment ? { state: assignment.state, cycle: assignment.correctionCycle, limit: assignment.maxCorrectionCycles } : null,
      };
      if (route === "decision" && body.verdict === "reject") {
        return { state, summary: [`Reject ${what}. This is final: it cannot be continued or accepted afterwards.`, "To stop work without ending it, use pause or halt instead. Neither asks for the password."] };
      }
      if (route === "decision") {
        const limit = assignment?.maxCorrectionCycles ?? assignment?.correctionCycle ?? 0;
        return { state, summary: [`Allow one more correction cycle for ${what}.`, `The limit goes from ${limit} to ${limit + 1}; ${assignment?.correctionCycle ?? 0} used so far. Each cycle runs agents again.`] };
      }
      return {
        state,
        summary: [`Accept the candidate ${request.candidateId ?? ""} of ${what}. This is final.`, `Candidate digest ${request.candidateDigest ?? "none"}.`],
      };
    }
    case "completed-work-run-again": {
      const assignmentId = str(body.assignmentId);
      const assignment = project ? engine.get(projectId, assignmentId) : null;
      const work = project ? engine.completedWork(projectId, assignmentId) : [];
      return {
        state: { work, assignment: assignment?.state ?? null },
        summary: [
          `Run the step again for "${assignment?.title ?? assignmentId}" of ${named}, although run ${str(body.runId)} had finished its work.`,
          "The work already done is set aside and not used. A chargeable model may be charged again for the same step.",
        ],
      };
    }
    case "time-limits": {
      const said = (ms: unknown): string => (typeof ms === "number" && Number.isFinite(ms) ? formatDuration(ms) : "not a limit");
      if (!projectId) {
        const max = maxStepMs(db);
        return { state: { max }, summary: [`The longest any step of any project may run: ${said(max)} -> ${said(body.maxMs)}.`] };
      }
      if (!project) return { state: null, summary: ["There is no such project."] };
      const limits = engine.timeLimits(projectId);
      const set: Record<string, unknown> = { ...limits.set };
      for (const key of ["project", ...ROLES]) if (body[key] !== undefined) set[key] = body[key] ?? undefined;
      const after = (role: Role): string => {
        const asked = set[role] ?? set.project ?? limits.projectMs;
        return typeof asked === "number" && asked > limits.maxMs ? `${said(limits.maxMs)} (the installation's maximum)` : said(asked);
      };
      return {
        state: { limits },
        summary: [`How long one step may run in ${named}.`, ...ROLES.map((role) => `${role}: ${said(limits.roles[role].ms)} -> ${after(role)}`)],
      };
    }
    case "clear-halt": {
      const halt = engine.haltInfo();
      return { state: { halt }, summary: [halt ? `Clear the halt of all projects, given ${halt.at}: ${halt.reason}` : "No halt of all projects is set; work still held by an earlier halt is released."] };
    }
    case "project-clear-halt": {
      const halt = engine.projectHaltInfo(projectId);
      return { state: { halt }, summary: [halt ? `Clear the halt of ${named}, given ${halt.at}: ${halt.reason}` : `No halt is set on ${named}; work still held by an earlier halt is released.`] };
    }
    case "resume-all": {
      const held = engine.registry.listProjects().filter((p) => engine.projectPauseInfo(p.id)?.scope === "global" && !engine.projectHaltInfo(p.id));
      return {
        state: { paused: held.map((p) => ({ id: p.id, pause: engine.projectPauseInfo(p.id) })) },
        summary: [`Resume ${held.length} project(s) paused together${held.length ? `: ${held.map((p) => p.name).join(", ")}` : "."}`],
      };
    }
    case "project-resume": {
      const pause = engine.projectPauseInfo(projectId);
      return { state: { pause }, summary: [`Resume ${named}${pause ? `, paused ${pause.at}` : ""}.`] };
    }
    case "project-archive": {
      const settings = project ? readProjectSettings(db, projectId) : null;
      return { state: { settings }, summary: [`${body.archived === true ? "Archive" : "Restore"} ${named}.`] };
    }
    case "project-settings": {
      const settings = project ? readProjectSettings(db, projectId) : null;
      const { projectId: _project, ...patch } = body;
      return { state: { settings }, summary: [`Limits of ${named}.`, ...changes(settings ?? {}, patch)] };
    }
    case "execution-policy": {
      if (!project) return { state: null, summary: ["There is no such project."] };
      const now = engine.executionPolicy(projectId);
      const said = (v: unknown): string => (v === null ? "no limit" : v === "default" ? "the project's own" : String(v));
      return { state: { now }, summary: [`Execution limits of ${named}.`, ...Object.entries(body).filter(([key]) => Object.hasOwn(now, key)).map(([key, value]) => `${key}: ${said(now[key as keyof typeof now])} -> ${said(value)}`)] };
    }
    case "assignment-recover": {
      const a = project && typeof body.assignmentId === "string" ? engine.get(projectId, body.assignmentId) : null;
      return { state: { at: a?.state ?? null }, summary: [a ? `Reopen ${a.id} of ${named}, which an execution limit ended. Nothing is run by this.` : "There is no such assignment."] };
    }
    case "artifact-folders": {
      if (!project) return { state: null, summary: ["There is no such project."] };
      const next = Array.isArray(body.folders) ? body.folders.map(String) : [];
      return { state: { now: engine.artifactFolders(projectId) }, summary: [
        `Folders of ${named} that generated files may be removed from: ${next.join(", ") || "none"}.`,
        "After a run that ran commands, NEXUS deletes the files that are new in these folders, lie outside the plan and were not written by a file tool. Nothing that was there before the run is deleted, and the folders stay watched.",
      ] };
    }
    case "remove-generated-files": {
      const files = removalRequest(body.files);
      return { state: { files }, summary: [`Delete these files from the folder of ${named}. None existed before the assignment's runs; they appeared during a run, and NEXUS cannot tell who made them. This cannot be undone.`,
        ...files.map((f) => `${f.path} (sha256 ${f.sha256.slice(0, 12)})`)] };
    }
    case "project-purge": {
      const files = purgeRequest(body.files);
      const total = files.reduce((n, f) => n + f.bytes, 0);
      return { state: { files }, summary: [`Delete NEXUS's development files from the folder of ${named}, recovering about ${sizeText(total)}. Source, delivery folder, version control and records stay. This cannot be undone.`,
        ...files.map((f) => `${f.path} (${sizeText(f.bytes)})`)] };
    }
    case "limits": {
      const limits = readLimits(db);
      return { state: { limits }, summary: ["Limits of all projects.", ...changes(limits, { ...body })] };
    }
    case "execution-limits": {
      const level = { ...(projectId ? { projectId } : {}), ...(typeof body.assignmentId === "string" ? { assignmentId: body.assignmentId } : {}) };
      const set: Record<string, unknown> = execution && (!projectId || project) ? { ...execution.limits(level).set } : {};
      const next = isRecord(body.limits) ? body.limits : {};
      // The settings of a level are replaced, so one that is left out is taken away.
      const after = Object.fromEntries([...new Set([...Object.keys(set), ...Object.keys(next)])].map((k) => [k, next[k]]));
      const where = !projectId ? "all projects" : `${named}${level.assignmentId ? `, assignment ${level.assignmentId}` : ""}`;
      return { state: { set }, summary: [`What programs on this computer may use, for ${where}.`, ...changes(set, after)] };
    }
    case "execution-role": {
      const role = ROLES.find((r) => r === body.role);
      const current = execution && project && role ? { ...execution.roleSettings(projectId, role), ...execution.host.permissions(projectId)[role] } : {};
      const { projectId: _project, role: _role, ...change } = body;
      return { state: { current, workspace: project?.workspaceRoot ?? null }, summary: [`What the ${role ?? "(unknown)"} of ${named} may do on this computer.`, ...changes(current, change)] };
    }
    case "execution-switch-resolve":
      return { state: { switch: execution?.host.mixedRecord(projectId) ?? null }, summary: [`Keep the workspace of ${named} as it is and record it on the branch "${str(body.branch)}".`, "No file is changed. The next commit records what the files hold now, from both branches."] };
    case "execution-workspace": {
      const what = body.action === "create" ? "Give a new workspace folder to" : body.action === "use" ? `Give the folder "${str(body.folder)}" to`
        : body.action === "select" ? `${body.createFolder === true ? "Make the new folder" : "Use the existing folder"} ${str(body.path)} on the computer NEXUS runs on, where it is, as the project folder of` : "Take the workspace away from";
      return { state: { workspace: project?.workspaceRoot ?? null }, summary: [`${what} ${named}. Agents act in a project's workspace on this computer.`] };
    }
    case "project-create": {
      const wanted = str(body.workspace);
      const folder = wanted.startsWith("folder:") ? `the existing folder "${wanted.slice(7)}"`
        : wanted === "path" ? `${body.createFolder === true ? "a new folder made at" : "your existing folder"} ${str(body.path)}, on the computer NEXUS runs on. It is used where it is: nothing is copied or moved` : "a new workspace folder";
      const preset = listPresets(db).find((p) => p.id === body.presetId) ?? null;
      const said = team(db, preset?.team);
      return {
        state: { preset, connections: said.connections },
        summary: [`Create the project "${str(body.name)}".`, ...(wanted ? [`It is given ${folder}. Agents act in it on this computer.`] : []),
          ...(str(body.blueprint) ? [`Its requirement and blueprint documents are read from ${str(body.blueprint)}. Nothing in that folder is changed.`] : []),
          ...(body.testApp === true ? ["It starts as the test application: fixed scripts are its agents, and their programs run on this computer."] : []),
          ...(preset ? [`It starts with the team of the preset "${preset.name}".`, ...said.summary] : [])],
      };
    }
    case "connection-save": {
      const current = listConnections(db).find((c) => c.id === body.id) ?? null;
      const provider = providerById(str(body.providerId));
      const method = provider?.methods.find((m) => m.id === body.method);
      const fields = isRecord(body.fields) ? Object.entries(body.fields).filter(([, v]) => v !== "").map(([k, v]) => `${k}: ${shown(v)}`) : [];
      const address = isRecord(body.fields) ? body.fields.endpoint : undefined;
      const moved = current !== null && typeof address === "string" && address !== "" && address !== current.fields.endpoint;
      const paid = current && method && (method.id !== current.method || moved) ? chargeableBy(ctx, current, method.id, moved ? address : undefined) : [];
      return {
        state: { current, paid },
        summary: [current ? `Change the connection "${current.name}".` : "Add a provider connection.", `Name: ${str(body.name)}`,
          `Provider: ${provider?.name ?? str(body.providerId)}; method: ${method?.label ?? str(body.method)}`, ...fields,
          ...(paid.length ? ["With this change, what follows is chargeable. No run of it starts until you choose the model for that role again; confirming this records no such choice.", ...paid] : [])],
      };
    }
    case "connection-remove": {
      const current = listConnections(db).find((c) => c.id === body.id) ?? null;
      return { state: { current }, summary: [current ? `Remove the connection "${current.name}". Roles that use it will not run.` : `Remove the connection ${str(body.id)}.`] };
    }
    case "provider-connection-save": {
      if (!providers) return { state: null, summary: ["Providers are switched off."] };
      let drafted: ReturnType<typeof providers.draft>;
      try { drafted = providers.draft(body); }
      catch (e) { return { state: null, summary: [`This cannot be saved: ${(e as Error).message}`] }; }
      const { existing, connection, name } = drafted;
      return {
        state: { existing, connection, name },
        summary: [
          `${existing ? `Change the provider connection "${existing.name}"` : "Add a provider connection"}. ${connection.transport === "synthetic" ? "SYNTHETIC: NEXUS's own stand-in program; no model is called." : "This is a REAL provider. Saving starts nothing and calls no model; a run needs your consent to exactly this connection."}`,
          `Name: ${name}.`,
          ...Object.values(PROVIDER_VALUES).map((say) => say(connection)),
          connection.transport === "synthetic" ? (existing ? "Its approvals are taken back: it has to be checked and approved again." : "It can be used only after it is checked and approved.")
            : (existing ? "Your consent to it is taken back, and anything running on it is told to stop: you give consent again for what it now is." : "It can be used only after you give your consent to it."),
        ],
      };
    }
    case "provider-connection-remove": {
      const found = providers?.find(str(body.id)) ?? null;
      return {
        state: { found },
        summary: [found ? `Remove the provider connection "${found.name}". Its approvals are taken back, and roles set to it do not run.` : "There is no such provider connection."],
      };
    }
    case "provider-approval-confirm": {
      const offered = providers?.find(str(body.id));
      if (!providers || !offered) return { state: null, summary: ["There is no such provider connection."] };
      const c = offered.connection;
      const pending = providers.pending(c.id);
      const configuration = configurationDigest(c);
      const roles = engine.registry.listProjects().flatMap((p) => Object.entries(providers.roles(p.id)).filter(([, id]) => id === c.id).map(([role]) => `${role} of "${p.name}"`));
      return {
        state: { connection: c, pending, roles },
        summary: [
          `Approve the provider connection "${offered.name}" (${c.id}). ${c.transport === "synthetic" ? "SYNTHETIC: NEXUS's own stand-in program; no model is called." : "This is a real provider. Approving starts nothing: a run also needs your consent with a number of runs (Give consent, in Provider runs)."}`,
          ...Object.values(PROVIDER_VALUES).map((say) => say(c)),
          pending && pending.configuration === str(body.configuration) && pending.configuration === configuration
            ? `The approval ends ${pending.expiresAt} (UTC).` : "Nothing is waiting to be confirmed for this configuration.",
          `Configuration ${configuration}. A change to any value above needs a new approval.`,
          roles.length ? `Roles set to it, which will then run with it: ${roles.join(", ")}.` : "No role is set to it yet.",
        ],
      };
    }
    case "provider-live-authorise": {
      const offered = providers?.find(str(body.id));
      if (!providers || !offered) return { state: null, summary: ["There is no such provider connection."] };
      const c = offered.connection;
      return {
        state: { connection: c, runs: body.runs, hours: body.hours },
        summary: [
          `Authorise ${String(body.runs)} live run(s) of "${offered.name}" (${c.id}) for ${String(body.hours)} hour(s). This starts the vendor's own program, signed in as you, and it may use your subscription's allowance.`,
          ...Object.values(PROVIDER_VALUES).map((say) => say(c)),
          "The program acts as your Windows account under its own permission prompts. NEXUS does not confine it. The authorisation holds only for exactly this configuration, until it runs out or you take it back.",
        ],
      };
    }
    case "provider-role": {
      const role = ROLES.find((r) => r === body.role);
      const current = providers && project ? providers.roles(projectId) : null;
      const offered = providers?.find(str(body.connectionId));
      const who = `the ${role ?? "(unknown)"} of ${named}`;
      const adapter = execution && project && role ? execution.roleSettings(projectId, role).adapter : "simulated";
      const summary = offered
        ? [
          `Set ${who} to the provider connection "${offered.name}" (${offered.connection.transport === "synthetic" ? "SYNTHETIC: a program of NEXUS's own; no model is called" : "a REAL provider: each of this role's steps calls a model and uses one run of your consent"}).`,
          PROVIDER_VALUES.tools(offered.connection),
          offered.connection.transport === "synthetic" || offered.connection.execution === "native" ? "For each of this role's steps a separate program then runs on this computer and acts in the project's workspace." : "For each of this role's steps the model is asked, and reads or writes the project's files through NEXUS.",
          offered.connection.transport === "synthetic" ? "Until the connection is checked and approved, those steps wait." : "Until you have given your consent to the connection, those steps wait.",
          ...(chargeableConnection(offered.connection) ? [`It could be charged (${offered.connection.billingAllowed.join(", ")}). Confirming records your decision to use it for this role, as the connection is now.`] : []),
        ]
        : [str(body.connectionId) === "" ? `Set ${who} back to its execution adapter (${adapter}).` : "There is no such provider connection."];
      return { state: { current, connection: offered?.connection ?? null, adapter, workspace: project?.workspaceRoot ?? null }, summary };
    }
    case "provider-role-configure": {
      const role = ROLES.find((r) => r === body.role);
      const who = `the ${role ?? "(unknown)"} of ${named}`;
      return {
        state: { current: providers && project ? providers.roles(projectId) : null, role: role ?? null, providerId: str(body.providerId), modelId: str(body.modelId), effort: str(body.effort ?? ""), custom: body.customModel === true },
        summary: [
          `Configure ${who}: provider ${str(body.providerId)}, model ${str(body.modelId)}${body.effort ? `, reasoning ${str(body.effort)}` : ""}.`,
          "A new connection is made for this role alone. Saving starts nothing and calls no model; a run needs your consent to it. Pending requests to run in this project end.",
        ],
      };
    }
    case "provider-program-location": {
      return {
        state: { providerId: str(body.providerId), path: str(body.path), current: providers?.programLocation(str(body.providerId)) ?? null },
        summary: [
          str(body.path) === "" ? `Let NEXUS look for the program of ${str(body.providerId)} itself again.` : `Run ${str(body.providerId)} from ${str(body.path)}. That program runs as you.`,
          "Your consent to this provider's connections is taken back, and anything running on them is told to stop.",
        ],
      };
    }
    case "effort-settings": {
      const { projectId: _named, ...change } = body;
      const current = effortSettings(db, projectId);
      return { state: { current }, summary: [`Change how much reasoning effort AUTO may use in ${named}.`, `Now: ${JSON.stringify(current)}`, `Change: ${JSON.stringify(change)}`, "Higher effort uses more of an allowance or costs more."] };
    }
    case "effort-escalate": {
      const id = str(body.assignmentId);
      const current = effortGrant(db, projectId, id);
      return {
        state: { current },
        summary: [body.level === null ? `Take back the effort approval of assignment ${id} in ${named}.` : `Allow runs of assignment ${id} in ${named} to use ${str(body.level)} reasoning effort where AUTO calls for it.`, "Higher effort uses more of an allowance or costs more. No ceiling of yours is raised by this."],
      };
    }
    case "provider-cost-reconcile": {
      const same = (u: { kind: string; ref: string }): boolean => u.kind === body.kind && u.ref === body.ref;
      const open = ctx.providers?.store.unknownCosts().find(same);
      // With what is recorded already in the state, a confirmation is of no use once another entry has been made.
      const settled = open ? undefined : ctx.providers?.store.settledCosts().find(same);
      const found = open ?? settled;
      return {
        state: { found: found ?? null },
        summary: found ? [
          settled ? `Add USD ${str(String(body.additionalUsd))} to the USD ${settled.settledUsd} already recorded for the ${found.kind} ${found.ref} on connection ${found.connectionId}.`
            : `Record that the ${found.kind} ${found.ref} on connection ${found.connectionId} cost USD ${str(String(body.additionalUsd))} beyond what it reported${open!.reportedUsd === null ? "" : ` (USD ${open!.reportedUsd})`}.`,
          `It rests on: ${str(body.evidence)}`, `Reason: ${str(body.reason)}`,
          "This is your statement: NEXUS cannot check it with a provider. The amount counts against the limits. The entry cannot be changed or taken back; a later one can only add to it.",
        ] : ["There is no unknown cost of that run or check."],
      };
    }
    case "export": {
      const pictures = body.screenshots === true ? ["Include the screenshots. They are not checked or redacted: look at each before passing the package on."] : [];
      return { state: { name: project?.name ?? null }, summary: [`Export the record and evidence of ${named}${body.timeZone ? `, with times in ${str(body.timeZone)}` : ""}.`, ...pictures] };
    }
    default:
      return { state: null, summary: [] };
  }
}

/** Null where the request needs no confirmation. The request's values are those of `body`, all of them. */
export function confirmationFor(ctx: ConfirmationContext, route: string, body: Body): Confirmation | null {
  const need = stepUpFor(route, body);
  if (!need) return null;
  const { state, summary } = describe(ctx, route, body);
  let bytes: string;
  try {
    // A JSON round trip drops what was left undefined; canonical form makes the order of keys not matter.
    bytes = canonicalJson(JSON.parse(JSON.stringify({ route, action: need.action, target: need.target, state })) as unknown) + canonicalJson(body);
  } catch {
    throw new NexusError("INVALID_INPUT", "the request holds a value that cannot be confirmed");
  }
  return { ...need, digest: createHash("sha256").update(bytes, "utf8").digest("hex"), summary: summary.slice(0, LINES).map(line) };
}
