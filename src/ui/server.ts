/**
 * Local operational UI server (node:http only, no dependency).
 *
 * Defences: binds 127.0.0.1 only and refuses any other host argument (remote access, where the owner switched it on, is a
 * proxy to that address or a second listener that speaks HTTPS only: src/auth/remote.ts); checks the Host header (DNS rebinding); every mutating
 * request needs the per-process token in X-NEXUS-UI-Token (constant-time comparison), a same-origin Origin if one is sent,
 * Content-Type application/json and a body of at most 64 KiB; static files come from a fixed allow-list; JSON only, never cached;
 * no CORS headers; a strict CSP. The browser never holds the owner credential.
 *
 * Access-key mode (NEXUS-05), required whenever agents can run programs here: a process an agent starts can reach this
 * server too, so the token is not put into the page. It exists only in the address printed to the owner's terminal, and
 * every API request, reading included, must carry it.
 */
import { KeepAwake, keepAwakeWanted } from "../host/keep-awake.ts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { classify, type RemoteAccess } from "../auth/remote.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../db.ts";
import type { Engine } from "../engine.ts";
import { NexusError } from "../errors.ts";
import { UiActions, ROUTES, type Body, type RouteName } from "./actions.ts";
import { checkGate } from "./gate.ts";
import { Scheduler } from "../workspace/scheduler.ts";
import { readPreferences, startOnboarding } from "./preferences.ts";
import { buildConfig } from "./projects.ts";
import { disabledModel, type ExecutionService } from "../execution/service.ts";
import { assignmentRequirements, buildAssignmentModel, buildOverview, type ModelContext } from "./readmodel.ts";
import { buildEvidencePackageAsync } from "../export/package.ts";
import { keyFolderOf } from "../export/signing.ts";
import { describeFailure } from "./diagnostics.ts";
import { LIMIT_RANGES } from "../isolation/limits.ts";
import { createAuthHttp, DEVICE_HEADER, SESSION_HEADER } from "../auth/http.ts";
import { createChannels, openIdentity, SEALED_HEADER } from "../auth/channel.ts";
import { confirmationFor } from "./confirmation.ts";
import { hostRights } from "../host/elevation.ts";
import { AuthError, type OwnerAuth } from "../auth/service.ts";
import type { SetupReport } from "../setup/report.ts";
import type { ProviderService } from "../runner/service.ts";

export const DEFAULT_PORT = 4780;
export const LOOPBACK = "127.0.0.1";
const MAX_BODY = 64 * 1024;
const DRAIN_CAP = 1024 * 1024;
const TOKEN_HEADER = "x-nexus-ui-token";
const TOKEN_PLACEHOLDER = "__NEXUS_UI_TOKEN__";
/** The navigation button of the provider screen: hidden in the page, shown only by a server that has providers. */
const PROVIDER_BUTTON = 'id="nav-provider-runs" class="side-item" hidden';
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "ui", "public");

/** The complete static allow-list. Nothing else is ever read from disk. */
const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/auth.js": { file: "auth.js", type: "text/javascript; charset=utf-8" },
  "/auth.css": { file: "auth.css", type: "text/css; charset=utf-8" },
  "/view.js": { file: "view.js", type: "text/javascript; charset=utf-8" },
  "/conversation.js": { file: "conversation.js", type: "text/javascript; charset=utf-8" },
  "/dom.js": { file: "dom.js", type: "text/javascript; charset=utf-8" },
  "/delivery.js": { file: "delivery.js", type: "text/javascript; charset=utf-8" },
  "/execution-view.js": { file: "execution-view.js", type: "text/javascript; charset=utf-8" },
  "/execution.js": { file: "execution.js", type: "text/javascript; charset=utf-8" },
  "/expert.js": { file: "expert.js", type: "text/javascript; charset=utf-8" },
  "/layout.js": { file: "layout.js", type: "text/javascript; charset=utf-8" },
  "/markdown.js": { file: "markdown.js", type: "text/javascript; charset=utf-8" },
  "/normal.js": { file: "normal.js", type: "text/javascript; charset=utf-8" },
  "/config-editor.js": { file: "config-editor.js", type: "text/javascript; charset=utf-8" },
  "/picker.js": { file: "picker.js", type: "text/javascript; charset=utf-8" },
  "/sheets.js": { file: "sheets.js", type: "text/javascript; charset=utf-8" },
  "/sidebar.js": { file: "sidebar.js", type: "text/javascript; charset=utf-8" },
  "/workspace.js": { file: "workspace.js", type: "text/javascript; charset=utf-8" },
  "/activity.js": { file: "activity.js", type: "text/javascript; charset=utf-8" },
  "/activity-view.js": { file: "activity-view.js", type: "text/javascript; charset=utf-8" },
  "/chat.js": { file: "chat.js", type: "text/javascript; charset=utf-8" },
  "/compose.js": { file: "compose.js", type: "text/javascript; charset=utf-8" },
  "/controls.js": { file: "controls.js", type: "text/javascript; charset=utf-8" },
  "/export.js": { file: "export.js", type: "text/javascript; charset=utf-8" },
  "/providers.js": { file: "providers.js", type: "text/javascript; charset=utf-8" },
  "/providers-runs.js": { file: "providers-runs.js", type: "text/javascript; charset=utf-8" },
  "/wizard.js": { file: "wizard.js", type: "text/javascript; charset=utf-8" },
  "/windows.js": { file: "windows.js", type: "text/javascript; charset=utf-8" },
  "/window-geometry.js": { file: "window-geometry.js", type: "text/javascript; charset=utf-8" },
  "/search.js": { file: "search.js", type: "text/javascript; charset=utf-8" },
  "/channel.js": { file: "channel.js", type: "text/javascript; charset=utf-8" },
  "/session.js": { file: "session.js", type: "text/javascript; charset=utf-8" },
  "/style.css": { file: "style.css", type: "text/css; charset=utf-8" },
} as const;

/** Screenshots are shown from blob: URLs the page makes itself, so only a server with local execution allows any image. */
const policy = (images: boolean): string =>
  `default-src 'none'; script-src 'self'; style-src 'self';${images ? " img-src blob:;" : ""} connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

export interface UiServerOptions {
  engine: Engine; db: Db; port?: number; host?: string; scheduler?: Scheduler; requireAccessKey?: boolean; execution?: ExecutionService;
  /** The demonstration's synthetic owner credential. Not used when `auth` is given. */
  credential?: string;
  /** Operational mode: every /api/ request needs a signed-in owner, and high-impact ones the password again. */
  auth?: OwnerAuth;
  setup?: () => SetupReport;
  /** The stand-in provider infrastructure (--providers). Without it its routes answer as absent. */
  providers?: ProviderService;
  /** Remote access (requirement B1). Absent: this computer only. Needs owner sign-in. */
  remote?: RemoteAccess;
  /** How a delivered folder or page is shown on this computer; absent: the desktop's own way. A test gives its own. */
  openOnHost?: (path: string) => void;
}
/** openUrl is the address to give the owner; in access-key mode it carries the key. */
export interface UiServer {
  url: string; openUrl: string; host: string; port: number; token: string; close(): Promise<void>;
  /** Where NEXUS's own HTTPS listener is, when it has one. */
  remote: { address: string; port: number } | null;
}

class HttpFailure extends Error {
  status: number; code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function statusFor(code: string): number {
  if (code === "GATE_CLOSED" || code === "UNAUTHENTICATED" || code === "PRINCIPAL_NOT_PERMITTED" || code === "PERMISSION_DENIED") return 403;
  if (code.endsWith("_NOT_FOUND")) return 404;
  if (code === "INVALID_INPUT" || code === "INVALID_DECISION" || code === "INVALID_REQUEST") return 400;
  return 409;
}

export async function createUiServer(opts: UiServerOptions): Promise<UiServer> {
  const host = opts.host ?? LOOPBACK;
  if (host !== LOOPBACK) throw new NexusError("UI_HOST_REFUSED", `the operational UI binds ${LOOPBACK} only; ${JSON.stringify(host)} is refused`);
  const requestedPort = opts.port ?? DEFAULT_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) throw new NexusError("INVALID_INPUT", "port must be an integer between 0 and 65535");
  if (!opts.auth && (typeof opts.credential !== "string" || opts.credential === "")) throw new NexusError("INVALID_INPUT", "the server needs the synthetic owner credential from the demonstration environment");
  if (opts.auth && (!opts.requireAccessKey || opts.credential !== undefined)) throw new NexusError("INVALID_INPUT", "owner sign-in needs access-key mode and takes no synthetic credential");
  if (opts.execution && !opts.requireAccessKey) throw new NexusError("INVALID_INPUT", "local execution needs access-key mode: programs run by agents can reach this server");
  if (opts.providers && !opts.execution) throw new NexusError("INVALID_INPUT", "provider runs need local execution");
  if (opts.remote && !opts.auth) throw new NexusError("INVALID_INPUT", "remote access needs owner sign-in");
  const start = checkGate(opts.engine, opts.db);
  if (!start.ok) throw new NexusError("GATE_CLOSED", `the operational UI will not start: ${start.reasons.join("; ")}`);

  const token = randomBytes(32).toString("hex");
  const tokenDigest = digest(token);
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const [path, f] of Object.entries(STATIC_FILES)) {
    let body = readFileSync(join(PUBLIC_DIR, f.file));
    if (f.file === "index.html") {
      const html = body.toString("utf8");
      if (!html.includes(TOKEN_PLACEHOLDER)) throw new Error("index.html lacks the token placeholder");
      const shown = opts.providers ? html.replace(PROVIDER_BUTTON, PROVIDER_BUTTON.replace(" hidden", "")) : html;
      body = Buffer.from(shown.replaceAll(TOKEN_PLACEHOLDER, opts.requireAccessKey ? "" : token), "utf8");
    }
    files.set(path, { body, type: f.type });
  }

  const scheduler = opts.scheduler ?? new Scheduler(opts.engine);
  const actions = new UiActions(opts.engine, opts.db, opts.credential ?? "", scheduler, opts.execution, opts.providers, opts.openOnHost);
  const headers = { "Content-Security-Policy": policy(opts.execution !== undefined), ...SECURITY_HEADERS };
  const keepAwake = new KeepAwake({ enabled: () => keepAwakeWanted(opts.db), working: () => !opts.engine.isHalted() && opts.engine.runningRuns() > 0 });
  const ctx: ModelContext = { engine: opts.engine, db: opts.db, inFlight: actions.inFlight, confirmable: actions.confirmable, queued: () => scheduler.held() };
  const confirming = { engine: opts.engine, db: opts.db, execution: opts.execution, providers: opts.providers };
  let port = 0;
  // Only an installation with nothing of the owner's in it is new: a password made again leaves the rest as it was.
  const registered = (): void => {
    if (opts.providers && !opts.providers.hasOwnConnections() && opts.engine.registry.listProjects().length === 0) startOnboarding(opts.db);
  };
  const signIn = opts.auth ? createAuthHttp(opts.auth, { launchKey: token, headers, remote: opts.remote, registered }) : undefined;

  // Only where there is something of the owner's to keep from another program on this port.
  const channels = opts.requireAccessKey ? createChannels(openIdentity(keyFolderOf(opts.db))) : undefined;

  /** Whether what a sealed request carried is a credential NEXUS knows. It only decides whose room remembers the request. */
  const credentialed = (sent: IncomingMessage["headers"] | Record<string, string | string[] | undefined>): boolean => {
    const one = (name: string): string | undefined => (typeof sent[name] === "string" ? sent[name] as string : undefined);
    const key = one(TOKEN_HEADER);
    if (key !== undefined && timingSafeEqual(digest(key), tokenDigest)) return true;
    if (!opts.auth) return false;
    if (opts.auth.deviceOf(one(DEVICE_HEADER)) !== null) return true;
    try { opts.auth.session(one(SESSION_HEADER), { touch: false }); return true; }
    catch (e) { if (e instanceof AuthError) return false; throw e; }
  };

  const originAllowed = (o: string): boolean => o === `http://${LOOPBACK}:${port}` || o.toLowerCase() === `http://localhost:${port}`;

  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void => {
    res.writeHead(status, { ...headers, "Content-Type": type, "Content-Length": Buffer.byteLength(body), ...extra });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, value: unknown, extra: Record<string, string> = {}): void => send(res, status, "application/json; charset=utf-8", JSON.stringify(value), extra);
  const fail = (res: ServerResponse, status: number, code: string, message: string, extra: Record<string, string> = {}): void => json(res, status, { ok: false, error: { code, message } }, extra);

  /** Reads at most MAX_BODY bytes. A larger body is drained (bounded) so the client can still read the 413. */
  const readBody = (req: IncomingMessage): Promise<Buffer> => new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > DRAIN_CAP) { reject(new HttpFailure(413, "BODY_TOO_LARGE", "request body is too large")); return; }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
      else if (size > DRAIN_CAP) { reject(new HttpFailure(413, "BODY_TOO_LARGE", "request body is too large")); req.destroy(); }
    });
    req.on("end", () => { if (size > MAX_BODY) reject(new HttpFailure(413, "BODY_TOO_LARGE", `request body exceeds ${MAX_BODY} bytes`)); else resolve(Buffer.concat(chunks)); });
    req.on("error", (e) => reject(e));
  });

  const onGet = async (req: IncomingMessage, res: ServerResponse, pathname: string, query: URLSearchParams): Promise<void> => {
    const file = files.get(pathname);
    if (file) { send(res, 200, file.type, file.body); return; }
    if (pathname.startsWith("/api/")) signIn?.requireSession(req);
    if (pathname === "/api/setup" && opts.setup) { json(res, 200, { ok: true, result: opts.setup() }); return; }
    if (pathname === "/api/overview") {
      const overview = buildOverview(ctx);
      overview.keepAwake = keepAwake.status();
      json(res, 200, { ok: true, result: opts.providers ? opts.providers.showOnOverview(overview) : overview });
      return;
    }
    if (pathname === "/api/preferences") { json(res, 200, { ok: true, result: { preferences: readPreferences(opts.db) } }); return; }
    if (pathname === "/api/config") {
      const config = buildConfig(opts.db);
      // The application: the earlier synthetic catalogue, its connections and its presets are not there to be chosen, so they are not sent. They
      // stay stored as they were. A role's connection comes from /api/providers.
      json(res, 200, { ok: true, result: opts.providers?.realProvidersOnly === true ? { ...config, providers: [], connections: [], presets: [] } : config });
      return;
    }
    if (pathname === "/api/assignment-requirements") {
      const model = assignmentRequirements(opts.engine, opts.db, query.get("project") ?? "", query.get("id") ?? "");
      if (!model) throw new HttpFailure(404, "ASSIGNMENT_NOT_FOUND", "assignment not found");
      json(res, 200, { ok: true, result: model });
      return;
    }
    if (pathname === "/api/execution") {
      const project = query.get("project");
      if (project !== null && !opts.engine.registry.getProject(project)) throw new HttpFailure(404, "PROJECT_NOT_FOUND", "project not found");
      const interrupted = project !== null && opts.engine.listAssignments(project).some((a) => a.state === "INTERRUPTED" || a.interruptedRunId !== null);
      const model = opts.execution ? opts.execution.describe(project, interrupted) : disabledModel(project);
      // A workspace a switch left holding both branches is the owner's to decide, so it is part of what is shown.
      if (opts.execution && model.project) {
        const found = await opts.execution.host.unfinishedSwitch(model.project.id);
        model.project.unfinishedSwitch = found && { from: found.from, to: found.to, differing: found.differing.slice(0, 10), kept: found.kept.slice(0, 10) };
      }
      json(res, 200, { ok: true, result: opts.providers ? opts.providers.annotate(model) : model });
      return;
    }
    if (pathname === "/api/providers" && opts.providers) {
      const projects = opts.engine.registry.listProjects().map((p) => ({ id: p.id, name: p.name }));
      json(res, 200, { ok: true, result: opts.providers.describe(projects, query.get("project")) });
      return;
    }
    if (pathname === "/api/provider-run" && opts.providers) {
      const id = query.get("id");
      if (!id || id.length > 100) throw new HttpFailure(400, "INVALID_INPUT", "a run is required");
      json(res, 200, { ok: true, result: opts.providers.runDetail(id) });
      return;
    }
    if (pathname === "/api/evidence") {
      const project = query.get("project");
      const id = query.get("id");
      if (!project || !id || project.length > 100 || id.length > 100) throw new HttpFailure(400, "INVALID_INPUT", "project and id are required");
      if (!opts.execution) throw new HttpFailure(404, "NOT_FOUND", "not found");
      const file = opts.execution.evidenceFile(project, id);
      send(res, 200, file.type, file.data);
      return;
    }
    if (pathname === "/api/execution-limits") {
      if (!opts.execution) throw new HttpFailure(404, "NOT_FOUND", "not found");
      const projectId = query.get("project") ?? undefined;
      const assignmentId = query.get("assignment") ?? undefined;
      if (projectId !== undefined && !opts.engine.registry.getProject(projectId)) throw new HttpFailure(404, "PROJECT_NOT_FOUND", "project not found");
      if (assignmentId !== undefined && (projectId === undefined || !opts.engine.get(projectId, assignmentId))) throw new HttpFailure(404, "ASSIGNMENT_NOT_FOUND", "assignment not found");
      json(res, 200, { ok: true, result: { ...opts.execution.limits({ projectId, assignmentId }), ranges: LIMIT_RANGES } });
      return;
    }
    if (pathname === "/api/export") {
      const project = query.get("project");
      if (!project || project.length > 100) throw new HttpFailure(400, "INVALID_INPUT", "a project is required");
      const timeZone = query.get("timeZone");
      // Pictures cannot be redacted: they leave only when asked for by exactly this, and the confirmation says so.
      const screenshots = query.get("screenshots") === "include";
      if (signIn) {
        const need = confirmationFor(confirming, "export", { project, timeZone, ...(screenshots ? { screenshots } : {}) })!;
        signIn.requireStepUp(req, need.action, need.target, need);
      }
      // Made a little at a time: NEXUS goes on answering meanwhile, the emergency halt above all.
      const pack = await buildEvidencePackageAsync({ db: opts.db, projectId: project, executionService: opts.execution, providerSource: opts.providers, timeZone: timeZone ?? undefined, includeScreenshots: screenshots, keyDir: keyFolderOf(opts.db), secrets: [token, ...(opts.credential ? [opts.credential] : [])] });
      send(res, 200, "application/zip", pack.bytes, { "Content-Disposition": `attachment; filename="${pack.fileName}"`, "X-NEXUS-Manifest-SHA256": pack.manifest.digest });
      return;
    }
    if (pathname === "/api/assignment") {
      const project = query.get("project");
      const id = query.get("id");
      if (!project || !id || project.length > 300 || id.length > 300) throw new HttpFailure(400, "INVALID_INPUT", "project and id are required");
      const model = buildAssignmentModel(ctx, project, id);
      if (!model) throw new HttpFailure(404, "ASSIGNMENT_NOT_FOUND", `assignment ${id} not found in project ${project}`);
      json(res, 200, { ok: true, result: opts.providers ? opts.providers.showOnAssignment(model) : model });
      return;
    }
    throw new HttpFailure(404, "NOT_FOUND", "not found");
  };

  /** What every state-changing request must show (same origin, the token, a JSON object within bounds), and its body. */
  const readPost = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    // With owner accounts, who may ask and from where is judged by the sign-in's own guard, before this.
    if (signIn) signIn.access(req);
    else {
      const origin = req.headers.origin;
      if (origin !== undefined && !originAllowed(origin)) throw new HttpFailure(403, "ORIGIN_REFUSED", "cross-origin requests are refused");
      const site = req.headers["sec-fetch-site"];
      if (site !== undefined && site !== "same-origin" && site !== "none") throw new HttpFailure(403, "ORIGIN_REFUSED", "cross-site requests are refused");
      const given = req.headers[TOKEN_HEADER];
      if (typeof given !== "string" || given === "") throw new HttpFailure(403, "TOKEN_REQUIRED", "the UI token is required");
      if (!timingSafeEqual(digest(given), tokenDigest)) throw new HttpFailure(403, "TOKEN_INVALID", "the UI token is not valid");
    }
    const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") throw new HttpFailure(415, "UNSUPPORTED_MEDIA_TYPE", "application/json is required");
    const raw = await readBody(req);
    let parsed: unknown;
    try { parsed = JSON.parse(raw.toString("utf8")); } catch { throw new HttpFailure(400, "INVALID_JSON", "the body is not valid JSON"); }
    if (!isRecord(parsed)) throw new HttpFailure(400, "INVALID_JSON", "the body must be a JSON object");
    return parsed;
  };

  /**
   * Operational mode, with the access key already checked: an emergency halt is never behind a password, so an owner who
   * has been signed out or locked out can still give it. It halts and does nothing else; the body is not used.
   */
  const onEmergencyHalt = async (req: IncomingMessage, res: ServerResponse, auth: OwnerAuth): Promise<void> => {
    await readPost(req);
    await actions.handle("halt", { reason: "emergency halt given without signing in" }, auth.stopGrant(opts.engine.haltInfo() === null));
    json(res, 200, { ok: true, result: { halted: true } });
  };

  const onPost = async (req: IncomingMessage, res: ServerResponse, route: RouteName, remote: boolean): Promise<void> => {
    // Opening puts a window on NEXUS's own desktop: a browser elsewhere cannot see it and may not ask for it.
    if (remote && route === "delivery-open") throw new HttpFailure(403, "HOST_ONLY", "this opens a folder or a page on the computer NEXUS runs on: do it there");
    const parsed = await readPost(req);
    let grant: unknown;
    // The session was required already (onRequest). What the application does not have is refused before any password is asked for it.
    actions.refuseInApplication(route, parsed satisfies Body);
    if (signIn) {
      // No await from here to the action: what was checked against the confirmation is what the action finds. An action
      // that examines a folder awaits after that, and looks again at what it acts on.
      const need = confirmationFor(confirming, route, parsed);
      grant = (need ? signIn.requireStepUp(req, need.action, need.target, need) : signIn.requireSession(req)).credential;
    }
    const result = await actions.handle(route, parsed satisfies Body, grant) ?? null; // every success carries a result
    json(res, 200, { ok: true, result });
  };

  const onRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Which names this server answers to, and from where: loopback only, unless remote access was switched on.
    const from = classify(req, opts.remote ?? null);
    if (!from.ok) throw new HttpFailure(403, from.code, from.message);
    // A browser that reached NEXUS from elsewhere is told to keep using HTTPS.
    if (from.remote) res.setHeader("Strict-Transport-Security", "max-age=86400");
    const url = req.url ?? "";
    if (!url.startsWith("/")) throw new HttpFailure(400, "BAD_REQUEST", "request target must be an origin-form path");
    const q = url.indexOf("?");
    const pathname = q < 0 ? url : url.slice(0, q);
    const query = new URLSearchParams(q < 0 ? "" : url.slice(q + 1));
    const method = req.method ?? "";
    // The page's sealed requests (auth/channel.ts): first the two things that say nothing of anybody, then the unsealing.
    if (channels && method === "GET" && pathname === "/api/identity") { json(res, 200, { ok: true, result: { identity: channels.pin } }); return; }
    if (channels && method === "POST" && pathname === "/api/channel") {
      // JSON only: another site's page cannot send it without asking first, which is not answered.
      if ((req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") throw new HttpFailure(415, "UNSUPPORTED_MEDIA_TYPE", "application/json is required");
      let started;
      try { started = channels.start(String((JSON.parse((await readBody(req)).toString("utf8")) as { pub?: unknown }).pub), from.origin); }
      catch { throw new HttpFailure(400, "INVALID_INPUT", "a public key is required"); }
      json(res, 200, { ok: true, result: started });
      return;
    }
    if (channels && req.headers[SEALED_HEADER] !== undefined) {
      const opened = await channels.unseal(req, res, from.origin, credentialed);
      if (!opened) throw new HttpFailure(409, "CHANNEL_UNKNOWN", "start the channel again; nothing was done");
      req = opened as unknown as IncomingMessage;
    }
    if (opts.requireAccessKey && !signIn && pathname.startsWith("/api/")) {
      const given = req.headers[TOKEN_HEADER];
      if (typeof given !== "string" || !timingSafeEqual(digest(given), tokenDigest)) {
        throw new HttpFailure(403, "ACCESS_KEY_REQUIRED", "open the address NEXUS printed in its terminal; it carries the access key");
      }
    }
    if (signIn && await signIn.handle(req, res, url)) return;
    // The page asks every server whether it has owner accounts. The demonstration has none, and says so.
    if (!signIn && method === "GET" && pathname === "/api/auth/status") { json(res, 200, { ok: true, result: { accounts: false } }); return; }
    if (opts.auth && method === "POST" && pathname === "/api/emergency-halt") { await onEmergencyHalt(req, res, opts.auth); return; }
    // Signed out, a request is refused before its body is read.
    if (signIn && method === "POST" && pathname.startsWith("/api/")) signIn.requireSession(req);
    if (method !== "GET" && method !== "POST") throw Object.assign(new HttpFailure(405, "METHOD_NOT_ALLOWED", "only GET and POST are served"), { allow: "GET, POST" });
    const isGetRoute = files.has(pathname) || pathname === "/api/overview" || pathname === "/api/assignment" || pathname === "/api/preferences" || pathname === "/api/config" || pathname === "/api/execution" || pathname === "/api/evidence" || pathname === "/api/export" || pathname === "/api/setup" || pathname === "/api/providers" || pathname === "/api/provider-run" || (pathname === "/api/execution-limits" && req.method === "GET");
    const route = pathname.startsWith("/api/") ? ROUTES.find((r) => `/api/${r}` === pathname) : undefined;
    if (method === "GET") {
      if (route && !isGetRoute) throw Object.assign(new HttpFailure(405, "METHOD_NOT_ALLOWED", "use POST"), { allow: "POST" });
      await onGet(req, res, pathname, query);
      return;
    }
    if (!route) {
      if (isGetRoute) throw Object.assign(new HttpFailure(405, "METHOD_NOT_ALLOWED", "use GET"), { allow: "GET" });
      throw new HttpFailure(404, "NOT_FOUND", "not found");
    }
    await onPost(req, res, route, from.remote);
  };

  const serve = (req: IncomingMessage, res: ServerResponse): void => {
    onRequest(req, res).catch((e: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (signIn?.sendError(res, e)) return;
      if (e instanceof HttpFailure) {
        const allow = (e as { allow?: unknown }).allow;
        fail(res, e.status, e.code, e.message, typeof allow === "string" ? { Allow: allow } : {});
      } else if (e instanceof NexusError) fail(res, statusFor(e.code), e.code, e.message);
      else {
        const d = describeFailure(e);
        console.error(`NEXUS internal error ${d.reference}: ${d.kind} at ${d.at.join(" < ") || "an unknown place"}`);
        fail(res, 500, "INTERNAL", `internal error (reference ${d.reference}: ${d.kind} at ${d.at.slice(0, 2).join(" < ") || "an unknown place"})`);
      }
    });
  };
  const server: Server = createServer(serve);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  const direct = opts.remote?.direct ?? null;
  const secure = direct ? createTlsServer({ cert: direct.cert, key: direct.key, minVersion: "TLSv1.2" }, (req, res) => serve(Object.assign(req, { direct: true }), res)) : null;
  if (secure) { secure.requestTimeout = 30_000; secure.headersTimeout = 15_000; }

  // Looked at once, so that every package made by this server can say what rights NEXUS had. It never throws.
  await hostRights();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, LOOPBACK, () => { server.off("error", reject); resolve(); });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string" || addr.address !== LOOPBACK) {
    server.close();
    throw new Error("the server did not bind to the loopback address; refusing to continue");
  }
  port = addr.port;
  opts.execution?.reserve(port);
  let listening: { address: string; port: number } | null = null;
  if (secure && direct) {
    await new Promise<void>((resolve, reject) => {
      secure.once("error", reject);
      secure.listen(direct.port, direct.address, () => { secure.off("error", reject); resolve(); });
    }).catch((e: unknown) => { server.close(); throw e; });
    listening = { address: direct.address, port: (secure.address() as { port: number }).port };
    opts.execution?.reserve(listening.port);
  }
  keepAwake.start();
  return {
    remote: listening,
    url: `http://${LOOPBACK}:${port}/`, openUrl: `http://${LOOPBACK}:${port}/${channels ? `#key=${token}&id=${channels.pin}` : ""}`, host: LOOPBACK, port, token,
    close: async () => {
      keepAwake.close();
      await Promise.all([server, secure].map((s) => (s ? new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections(); }) : undefined)));
    },
  };
}
