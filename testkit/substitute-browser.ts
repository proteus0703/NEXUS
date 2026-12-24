// Test-kit only: a CONTROLLED SUBSTITUTE BROWSER, run with Node in place of a browser. It speaks the part of the DevTools
// protocol NEXUS uses over descriptors 3 and 4, and loads pages (substitute-page.ts) through the proxy it was given, so that
// NEXUS's side (launch, gate, interception, session, interaction, evidence, clean-up) can be exercised where no browser may
// be run. It is NOT a browser: no rendering, no page scripts, no sandbox. A test that passes against it proves what NEXUS
// does over the protocol and nothing about how any real browser behaves.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { Socket } from "node:net";
import { encodePng } from "./png.ts";
import { Page, type Fixture, type PageHooks } from "./substitute-page.ts";

export interface Behaviour {
  product?: string;
  /** "exit": ends at once. "silent": never answers. "garbage": says something that is no message. "no-tab": opens none. */
  start?: "exit" | "silent" | "garbage" | "no-tab";
  exitCode?: number;
  /** Written to stderr at start. */
  stderr?: string;
  /** Methods that are never answered. */
  deaf?: readonly string[];
  /** Starts this many further processes that carry the profile, as a browser's own processes do. */
  helpers?: number;
  /** A method that makes it take memory until it cannot, or has 512 MB, and then end. */
  hog?: string;
  /** What it reports of its network service's sandbox on chrome://sandbox; "absent": it names no such service. */
  network?: string;
  /** It takes this long, in milliseconds, to answer each reading of that report. */
  lag?: number;
  /** A method at which it asks for more memory than its cap, is refused, and does not answer: a browser at its memory cap. */
  fill?: string;
}

const flag = (name: string): string | undefined => process.argv.slice(2).filter((a) => a.startsWith(`--${name}=`)).pop()?.slice(name.length + 3);
const behaviour = JSON.parse(flag("substitute") ?? "{}") as Behaviour;
const gatePort = Number(flag("proxy-server")?.split(":").pop());
const profile = flag("user-data-dir") ?? ".";

if (behaviour.stderr) process.stderr.write(behaviour.stderr);
if (behaviour.start === "exit") process.exit(behaviour.exitCode ?? 1);
for (let i = 0; i < (behaviour.helpers ?? 0); i++) {
  // Working in the profile: its folder cannot be removed while this is alive.
  spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", `--user-data-dir=${profile}`], { stdio: "ignore", cwd: profile });
}

const input = new Socket({ fd: 3, readable: true, writable: false });
const output = new Socket({ fd: 4, readable: false, writable: true });
// Over a pipe, a browser ends when whoever drove it is gone.
input.on("close", () => process.exit(0));
output.on("error", () => process.exit(0));

const send = (message: Record<string, unknown>): void => { output.write(JSON.stringify(message) + "\0"); };

interface Tab {
  targetId: string;
  sessionId: string;
  url: string;
  page: Page;
  /** What the content policy of the loaded document was. */
  policy: string | null;
}
const tabs: Tab[] = [];
let serial = 0;

type Answer = { method: string; params: Record<string, unknown> };
/** Requests NEXUS has been asked about and has not yet answered, with the response body it may read. */
const paused = new Map<string, { answer(a: Answer): void; body: Buffer }>();
const streams = new Map<string, { body: Buffer; at: number }>();

function pause(tab: Tab, params: Record<string, unknown>, body: Buffer = Buffer.alloc(0)): Promise<Answer> {
  const requestId = `R${++serial}`;
  return new Promise((answer) => {
    paused.set(requestId, { answer, body });
    send({ method: "Fetch.requestPaused", sessionId: tab.sessionId, params: { requestId, ...params } });
  });
}

interface Response { status: number; statusText: string; headers: Array<{ name: string; value: string }>; body: Buffer }
/** The one way out, as for a browser given this proxy. */
function through(url: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: gatePort, path: url, agent: false, headers: { host: new URL(url).host } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d: Buffer) => parts.push(d));
      res.on("error", reject);
      res.on("end", () => {
        const headers: Response["headers"] = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.push({ name: res.rawHeaders[i]!, value: res.rawHeaders[i + 1]! });
        resolve({ status: res.statusCode!, statusText: res.statusMessage ?? "", headers, body: Buffer.concat(parts) });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const hooks = (tab: Tab): PageHooks => ({
  navigate: (url) => {
    if (url.startsWith("load:")) return show(tab, tab.url, JSON.parse(url.slice(5)) as Fixture, `L${++serial}`);
    void navigate(tab, new URL(url, tab.url).href);
  },
  log: (text) => send({ method: "Runtime.consoleAPICalled", sessionId: tab.sessionId, params: { type: "log", args: [{ type: "string", value: text }] } }),
  crash: () => process.exit(134),
  flood: (bytes) => { output.write(Buffer.alloc(bytes, "x")); },
});

/** Puts a document in the tab and says that it has loaded. */
function show(tab: Tab, url: string, fixture: Fixture, loaderId: string): void {
  tab.url = url;
  tab.page = new Page(fixture, hooks(tab), tab.page.viewport);
  send({ method: "Page.frameNavigated", sessionId: tab.sessionId, params: { frame: { id: tab.targetId, loaderId, url } } });
  send({ method: "Page.lifecycleEvent", sessionId: tab.sessionId, params: { name: "load", loaderId, frameId: tab.targetId } });
  for (const [type, text] of fixture.console ?? []) {
    send({ method: "Runtime.consoleAPICalled", sessionId: tab.sessionId, params: { type, args: [{ type: "string", value: text }] } });
  }
  for (const wanted of fixture.requests ?? []) void subresource(tab, new URL(wanted, url).href);
}

async function subresource(tab: Tab, url: string): Promise<void> {
  const networkId = `N${++serial}`;
  const asked = { networkId, resourceType: "Fetch", request: { url, method: "GET" } };
  if ((await pause(tab, asked)).method === "Fetch.failRequest") return;
  try {
    const response = await through(url);
    await pause(tab, { ...asked, responseStatusCode: response.status, responseHeaders: response.headers }, response.body);
  } catch { /* the gate turned it away */ }
}

async function navigate(tab: Tab, url: string): Promise<{ frameId: string; loaderId?: string; errorText?: string }> {
  const loaderId = `L${++serial}`;
  const asked = { networkId: loaderId, resourceType: "Document", request: { url, method: "GET" } };
  if ((await pause(tab, asked)).method === "Fetch.failRequest") return { frameId: tab.targetId, errorText: "net::ERR_BLOCKED_BY_CLIENT" };
  let response: Response;
  try { response = await through(url); }
  catch { return { frameId: tab.targetId, errorText: "net::ERR_EMPTY_RESPONSE" }; }
  const after = await pause(tab, { ...asked, responseStatusCode: response.status, responseStatusText: response.statusText, responseHeaders: response.headers }, response.body);
  if (after.method === "Fetch.failRequest") return { frameId: tab.targetId, errorText: "net::ERR_FAILED" };
  let body = response.body;
  if (after.method === "Fetch.fulfillRequest") {
    body = Buffer.from(after.params.body as string, "base64");
    tab.policy = (after.params.responseHeaders as Response["headers"]).find((h) => h.name === "Content-Security-Policy")?.value ?? null;
  }
  const location = response.headers.find((h) => h.name.toLowerCase() === "location")?.value;
  if (response.status >= 300 && response.status < 400 && location) return navigate(tab, new URL(location, url).href);
  let fixture: Fixture = {};
  try { fixture = JSON.parse(body.toString("utf8")) as Fixture; }
  catch { /* anything else is an empty page */ }
  show(tab, url, fixture, loaderId);
  return { frameId: tab.targetId, loaderId };
}

function open(): Tab {
  const n = ++serial;
  const tab = { targetId: `T${n}`, sessionId: `S${n}`, url: "about:blank", policy: null } as Tab;
  tab.page = new Page({}, hooks(tab));
  tabs.push(tab);
  send({ method: "Target.attachedToTarget", params: { sessionId: tab.sessionId, targetInfo: { targetId: tab.targetId, type: "page", url: tab.url, title: "" }, waitingForDebugger: true } });
  return tab;
}

/** The viewport with every visible box filled in a colour of its content. */
function picture({ page }: Tab): Buffer {
  const { width, height } = page.viewport;
  const pixels = Buffer.alloc(width * height * 3, 255);
  for (const e of page.elements()) {
    if (e.hidden) continue;
    const colour = createHash("sha256").update(`${e.id}|${e.textContent}|${e.value}`).digest();
    const [left, top, w, h] = e.box;
    for (let y = Math.max(0, top); y < Math.min(height, top + h); y++) {
      for (let x = Math.max(0, left); x < Math.min(width, left + w); x++) pixels.set(colour.subarray(0, 3), (y * width + x) * 3);
    }
  }
  return encodePng(width, height, pixels, { filters: [0, 1, 2, 3, 4] });
}

async function answer(method: string, params: Record<string, unknown>, tab: Tab | undefined): Promise<Record<string, unknown>> {
  switch (method) {
    case "Browser.getVersion": return { product: behaviour.product ?? "Substitute/999.0.0.1" };
    case "Target.createTarget": return { targetId: params.url === "chrome://sandbox" ? "SANDBOX" : open().targetId };
    case "Target.attachToTarget": return { sessionId: "SANDBOX" };
    case "Target.getTargets": return { targetInfos: tabs.map((t) => ({ targetId: t.targetId, type: "page", url: t.url, title: t.page.title })) };
    case "Target.closeTarget": {
      const at = tabs.findIndex((t) => t.targetId === params.targetId);
      if (at >= 0) send({ method: "Target.detachedFromTarget", params: { sessionId: tabs.splice(at, 1)[0]!.sessionId } });
      return { success: at >= 0 };
    }
    case "Page.navigate": return navigate(tab!, params.url as string);
    case "Page.captureScreenshot": return { data: picture(tab!).toString("base64") };
    case "Emulation.setDeviceMetricsOverride":
      tab!.page.viewport = { width: params.width as number, height: params.height as number };
      return {};
    case "Runtime.evaluate": {
      // No tab: it is the sandbox report's session that asks.
      if (!tab) {
        if (behaviour.lag) await new Promise((resolve) => { setTimeout(resolve, behaviour.lag); });
        const network = behaviour.network === "absent" ? "" : `7\tUtility\tNetwork Service\t${behaviour.network ?? "Network"}\tNone\tDefault\n`;
        return { result: { type: "string", value: `Process\tType\tName\tSandbox\n${network}8\tRenderer\t\tRenderer\tLockdown\tS-1-16-0 Untrusted` } };
      }
      try {
        const value = await tab!.page.evaluate(params.expression as string);
        return { result: { type: typeof value, ...(value === undefined ? {} : { value: JSON.parse(JSON.stringify(value)) as unknown }) } };
      } catch (e) {
        return { result: { type: "object" }, exceptionDetails: { text: "Uncaught", exception: { type: "object", description: String(e) } } };
      }
    }
    case "Input.dispatchMouseEvent":
      tab!.page.mouse(params.type as "mouseMoved", params.x as number, params.y as number);
      return {};
    case "Input.dispatchKeyEvent":
      tab!.page.key(params.type as string, params.key as string, params.text as string | undefined);
      return {};
    case "Fetch.continueRequest": case "Fetch.failRequest": case "Fetch.fulfillRequest":
      paused.get(params.requestId as string)?.answer({ method, params });
      paused.delete(params.requestId as string);
      return {};
    case "Fetch.takeResponseBodyAsStream": {
      const stream = `IO${++serial}`;
      streams.set(stream, { body: paused.get(params.requestId as string)?.body ?? Buffer.alloc(0), at: 0 });
      return { stream };
    }
    case "IO.read": {
      const s = streams.get(params.handle as string)!;
      const piece = s.body.subarray(s.at, s.at + (params.size as number));
      s.at += piece.length;
      return { data: piece.toString("base64"), base64Encoded: true, eof: s.at >= s.body.length };
    }
    case "IO.close":
      streams.delete(params.handle as string);
      return {};
    default: return {};
  }
}

async function receive(text: string): Promise<void> {
  const { id, method, params, sessionId } = JSON.parse(text) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
  if (behaviour.start === "silent" || behaviour.deaf?.includes(method)) return;
  if (behaviour.start === "garbage") return void output.write("this is not a message\0");
  if (behaviour.hog === method) {
    const held: Buffer[] = [];
    try { while (held.length < 64) held.push(Buffer.alloc(8 * 1024 * 1024, 1)); }
    finally { process.exit(134); }
  }
  if (behaviour.fill === method) {
    // One block larger than the cap: the job refuses it and records that, and the program keeps the room it needs to stay
    // alive without answering. (Filling up to the cap instead left none, and its own next allocation could end it.)
    try { Buffer.alloc(1024 * 1024 * 1024, 1); } catch { /* refused */ }
    return void setInterval(() => undefined, 1000);
  }
  const tab = tabs.find((t) => t.sessionId === sessionId);
  const result = await answer(method, params ?? {}, tab);
  send({ id, result, sessionId });
  // The first tab appears once attaching has been asked for.
  if (method === "Target.setAutoAttach" && sessionId === undefined && tabs.length === 0 && behaviour.start !== "no-tab") open();
}

let buffered = "";
input.setEncoding("utf8");
input.on("data", (chunk: string) => {
  buffered += chunk;
  for (let end = buffered.indexOf("\0"); end >= 0; end = buffered.indexOf("\0")) {
    const message = buffered.slice(0, end);
    buffered = buffered.slice(end + 1);
    void receive(message).catch((e) => process.stderr.write(`substitute: ${(e as Error).stack}\n`));
  }
});
