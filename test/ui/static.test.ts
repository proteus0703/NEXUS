// Static properties of the browser files and of the UI server code: no external resources, no markup injection, no telemetry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const PUBLIC = join(ROOT, "ui", "public");
const read = (p: string) => readFileSync(p, "utf8");
/** The executable text: block and line comments (JSDoc type imports among them) removed. */
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const publicFiles = readdirSync(PUBLIC).sort();
const html = read(join(PUBLIC, "index.html"));
const scripts = publicFiles.filter((f) => f.endsWith(".js"));

/** Modules with no access to the page, the network, the clock or chance: they turn data into data. */
const PURE = ["activity.js", "compose.js", "controls.js", "conversation.js", "execution.js", "export.js", "layout.js", "markdown.js", "search.js", "view.js", "window-geometry.js", "workspace.js"];

/** Exactly what each browser script may import. A new dependency between scripts has to be written down here. */
const IMPORTS: Record<string, string[]> = {
  "activity-view.js": ["conversation.js", "dom.js", "view.js"],
  "activity.js": ["controls.js", "view.js", "workspace.js"],
  "app.js": ["activity-view.js", "activity.js", "auth.js", "chat.js", "config-editor.js", "controls.js", "conversation.js", "dom.js", "execution-view.js", "execution.js", "expert.js", "layout.js", "normal.js", "picker.js", "providers-runs.js", "session.js", "sheets.js", "sidebar.js", "view.js", "workspace.js", "channel.js", "wizard.js", "windows.js"],
  "auth.js": [],
  "chat.js": ["compose.js", "conversation.js", "dom.js", "export.js", "normal.js", "search.js", "view.js"],
  "compose.js": [],
  "controls.js": [],
  "config-editor.js": ["dom.js", "picker.js", "workspace.js"],
  "conversation.js": ["view.js"],
  "delivery.js": ["dom.js"],
  "dom.js": ["markdown.js", "search.js", "view.js"],
  "execution-view.js": ["config-editor.js", "dom.js", "execution.js", "picker.js", "view.js", "workspace.js"],
  "execution.js": ["view.js"],
  "expert.js": ["delivery.js", "dom.js", "view.js"],
  "export.js": ["compose.js", "conversation.js", "view.js"],
  "layout.js": [],
  "markdown.js": [],
  "normal.js": ["compose.js", "conversation.js", "delivery.js", "dom.js", "execution.js", "view.js"],
  "picker.js": ["dom.js"],
  "providers.js": ["config-editor.js", "dom.js", "picker.js", "workspace.js"],
  // NEXUS-07 wave 2: the stand-in provider screen.
  "providers-runs.js": ["dom.js", "picker.js", "view.js"],
  "search.js": [],
  "session.js": [],
  "channel.js": [],
  "sheets.js": ["config-editor.js", "dom.js", "execution-view.js", "picker.js", "providers.js", "view.js", "wizard.js", "workspace.js"],
  "sidebar.js": ["dom.js", "workspace.js"],
  "view.js": [],
  "wizard.js": ["dom.js", "picker.js"],
  "window-geometry.js": [],
  "windows.js": ["window-geometry.js"],
  "workspace.js": [],
};

test("the public directory holds exactly the allow-listed files, and the server serves each of them and no other", () => {
  assert.deepEqual(publicFiles, ["activity-view.js", "activity.js", "app.js", "auth.css", "auth.js", "channel.js", "chat.js", "compose.js", "config-editor.js", "controls.js", "conversation.js", "delivery.js", "dom.js", "execution-view.js", "execution.js", "expert.js", "export.js", "index.html", "layout.js", "markdown.js", "normal.js", "picker.js", "providers-runs.js", "providers.js", "search.js", "session.js", "sheets.js", "sidebar.js", "style.css", "view.js", "window-geometry.js", "windows.js", "wizard.js", "workspace.js"]);
  const server = read(join(ROOT, "src", "ui", "server.ts"));
  assert.deepEqual([...new Set([...server.matchAll(/\bfile: "([^"]+)"/g)].map((m) => m[1]))].sort(), publicFiles);
});

test("no browser file references an external URL or protocol-relative resource", () => {
  for (const f of publicFiles) {
    const text = read(join(PUBLIC, f));
    assert.doesNotMatch(text, /https?:\/\//i, `${f} must not mention an absolute URL`);
    assert.doesNotMatch(text, /(?:src|href|url\()\s*=?\s*["']?\/\//i, `${f} must not use protocol-relative URLs`);
    assert.doesNotMatch(text, /@import|ws:\/\/|wss:\/\//i, f);
  }
});

test("no markup injection, dynamic code evaluation, storage, beacons or other network channels in the scripts", () => {
  const banned: Array<[RegExp, string]> = [
    [/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|createContextualFragment|\bsrcdoc\b|DOMParser/, "markup injection"],
    [/\beval\s*\(|new\s+Function\b|\bFunction\s*\(|setTimeout\s*\(\s*["'`]|setInterval\s*\(\s*["'`]/, "dynamic code"],
    [/document\.cookie|indexedDB|WebSocket|XMLHttpRequest|sendBeacon|EventSource|navigator\.serviceWorker|postMessage|window\.open|importScripts/, "storage or extra channel"],
    [/\.style\b|setAttribute\(\s*["']style["']/, "inline style (blocked by the CSP and not needed)"],
    [/\bimport\s*\(/, "dynamic import"],
  ];
  for (const f of scripts) {
    let text = code(join(PUBLIC, f));
    // windows.js alone places a dragged dialog, by four custom properties set through the object model, which the page's
    // policy allows; the stylesheet does the rest. No style attribute, no other property, no other script.
    if (f === "windows.js") {
      assert.deepEqual([...text.matchAll(/\.style\b(?:\.\w+\([^,)]*)?/g)].map((m) => m[0]).sort(), [".style", ".style.removeProperty(`--win-${k}`", ".style.setProperty(`--win-${k}`"]);
      text = text.replace(/\.style\b/g, ".placed");
    }
    for (const [re, why] of banned) assert.doesNotMatch(text, re, `${f}: ${why}`);
    // NEXUS-05/06, requirement B3: session.js, and nothing else, may use the browser's storage.
    if (f !== "session.js") assert.doesNotMatch(text, /sessionStorage|localStorage/, `${f}: storage`);
  }
  const session = code(join(PUBLIC, "session.js"));
  const calls = [...session.matchAll(/\bstorage\.(\w+)(?:\?\.)?\(([^,)]*)/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual([...new Set(calls)].sort(), ["getItem IDENTITY", "getItem NAME", "getItem name", "removeItem DEVICE", "removeItem SESSION", "removeItem name", "setItem NAME", "setItem name"]);
  assert.deepEqual([...session.matchAll(/slot\(win, (\w+)\)/g)].map((m) => m[1]).filter((n) => n !== "name"), ["SESSION", "DEVICE", "IDENTITY", "VIEW"],
    "the access key, the session and device tokens, the open assignment and NEXUS's public key are the only things it reads or writes");
  for (const [constant, name] of [["NAME", "nexus-access-key"], ["SESSION", "nexus-session"], ["DEVICE", "nexus-device"], ["VIEW", "nexus-view"], ["IDENTITY", "nexus-identity"]]) {
    assert.match(session, new RegExp(`const ${constant} = "${name}";`));
  }
});

test("the only network calls are same-origin /api/ requests, and only app.js makes them", () => {
  for (const f of scripts) {
    const calls = [...code(join(PUBLIC, f)).matchAll(/\bfetch\s*\(/g)];
    // channel.js makes none of its own: it is given app.js's, and names only these.
    if (f !== "channel.js") assert.equal(calls.length, f === "app.js" ? 1 : 0, f);
  }
  const sealing = code(join(PUBLIC, "channel.js"));
  assert.equal([...sealing.matchAll(/\bfetch\s*\(/g)].length, [...sealing.matchAll(/\bdeps\.fetch\s*\(/g)].length, "channel.js has no network call of its own");
  // One way out, which sets the credential policy; what it is asked for is named here.
  assert.equal([...sealing.matchAll(/\bdeps\.fetch\s*\(/g)].length, 1, "every request of channel.js goes through ask()");
  assert.deepEqual([...read(join(PUBLIC, "channel.js")).matchAll(/\bask\(([^,()]+),/g)].map((m) => m[1]), ['"/api/identity"', '"/api/channel"', "path", "path"]);
  const app = read(join(PUBLIC, "app.js"));
  const paths = [...app.matchAll(/["'`](\/api\/[^"'`]*)["'`]/g)].map((m) => m[1]);
  assert.ok(paths.length >= 10);
  assert.ok(app.includes("fetch(path, init)"), "fetch receives only a path built inside api(), never a full URL");
  assert.doesNotMatch(app, /fetch\(\s*["'`]/, "no literal URLs are fetched directly");
});

test("each browser script imports exactly its listed modules, and the pure modules stay pure (no DOM, network, clock or randomness)", () => {
  const importsOf = (f: string) => [...read(join(PUBLIC, f)).matchAll(/^\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']/gms)].map((m) => m[1]!);
  assert.deepEqual(Object.keys(IMPORTS).sort(), scripts);
  for (const f of scripts) {
    assert.deepEqual([...new Set(importsOf(f))].sort(), IMPORTS[f]!.map((x) => `./${x}`).sort(), f);
    assert.doesNotMatch(code(join(PUBLIC, f)), /\bimport\s+["']/, `${f}: no side-effect import`);
  }
  for (const f of PURE) {
    assert.doesNotMatch(code(join(PUBLIC, f)), /\bdocument\b|\bwindow\b|\bfetch\b|\bDate\b|Math\.random|\blocation\b|\bnavigator\b/, `${f} must stay pure`);
    for (const from of importsOf(f)) assert.ok(PURE.includes(from.slice(2)), `${f} must import pure modules only, not ${from}`);
  }
});

// NEXUS-06: the owner signs in to an operational server with a password, so auth.js (and its stylesheet) is the one place
// with a password field. It takes no provider credential: it sends passwords to /api/auth/ only (test/auth/ui.test.ts).
const SIGN_IN = ["auth.css", "auth.js"];
test("no other script offers a field for a key or password: nothing that could take a real credential exists in the page", () => {
  for (const f of publicFiles.filter((name) => !SIGN_IN.includes(name))) {
    const text = read(join(PUBLIC, f));
    assert.doesNotMatch(text, /type\s*=?\s*["',\s]+password|autocomplete=["'](?:current|new)-password/i, f);
    assert.doesNotMatch(text, /draft\.(?:apiKey|password|secret|token)\b/, f);
  }
});

test("index.html: no inline script, style or event handler; only same-origin script and stylesheet; the token placeholder exists once", () => {
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, "inline script");
  assert.doesNotMatch(html, /<style\b|\sstyle\s*=/i, "inline style");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "inline event handler");
  assert.doesNotMatch(html, /<(iframe|object|embed|img|video|audio|form|base|meta[^>]*http-equiv)\b/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.deepEqual([...html.matchAll(/<script[^>]*\bsrc="([^"]+)"/gi)].map((m) => m[1]), ["/app.js"]);
  assert.deepEqual([...html.matchAll(/<link[^>]*\bhref="([^"]+)"/gi)].map((m) => m[1]), ["/style.css"]);
  assert.equal(html.split("__NEXUS_UI_TOKEN__").length - 1, 1);
});

test("the page labels the demonstration as simulated and synthetic, in its status line and on the controls", () => {
  const foot = html.slice(html.indexOf('<footer id="foot">'), html.indexOf("</footer>", html.indexOf('<footer id="foot">')));
  // The page as served claims nothing about the agents: the same page serves the application, where nothing is simulated. The demonstration's
  // line is written once the server has said which it is (showMode), and the application never gets it.
  assert.match(foot, /<span id="foot-agents"><\/span>/);
  assert.doesNotMatch(html, /simulated assignment|workspace \(simulated\)/i);
  const dom = readFileSync(join(PUBLIC, "dom.js"), "utf8");
  assert.match(dom, /product \? "NO ROLE OF THIS PROJECT HAS A PROVIDER CONNECTION" : "SIMULATED AGENTS ONLY"/);
  assert.match(foot, /<span>SYNTHETIC OWNER - demonstration only, not authentication<\/span>/);
  assert.match(html, /SYNTHETIC OWNER - demonstration only, not authentication/);
  assert.match(html, /synthetic owner/i);
  for (const name of ["Architect", "Implementer", "Reviewer", "Engineering Control"]) assert.ok(html.includes(`>${name}</h2>`), name);
  // NEXUS-04A: the page names no model. What fills each role is configuration, supplied by the server.
  assert.doesNotMatch(html, /ChatGPT|Sonnet|Fable|Claude|Gemini|Llama/);
  for (const id of ["btn-pause", "btn-resume", "btn-halt", "btn-clear-halt", "btn-project-halt", "btn-project-pause", "assignment-picker", "projects", "config-architect", "config-implementer", "config-reviewer"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.doesNotMatch(html, /<select\b/, "every dropdown is the workspace's own, so its colours are ours in every state");
});

test("the toolbar keeps project, assignment and global controls apart, and every control is named", () => {
  const part = (open: string, close: string) => { const from = html.indexOf(open); assert.ok(from >= 0, open); return html.slice(from, html.indexOf(close, from)); };
  const project = part('<div id="menu-project"', "</div>");
  for (const id of ["btn-project-continue", "btn-project-pause", "btn-project-halt", "btn-project-settings"]) assert.ok(project.includes(`id="${id}"`), id);
  const assignment = part('<div id="menu-assignment"', "</div>");
  for (const id of ["btn-new", "btn-pause"]) assert.ok(assignment.includes(`id="${id}"`), id);
  const global = part('aria-label="All projects">', "</header>");
  for (const id of ["btn-pending", "mode-normal", "mode-expert", "btn-clear-halt", "btn-halt"]) assert.ok(global.includes(`id="${id}"`), id);
  assert.doesNotMatch(project + assignment, /id="btn-halt"/, "emergency halt is never inside a menu");
  for (const id of ["project", "assignment"]) assert.ok(html.includes(`popovertarget="menu-${id}"`), id);
  // Every button says what it does: by its own words, or by a label.
  for (const m of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)) {
    const words = m[2]!.replace(/<[^>]*>/g, "").trim();
    const filledByScript = /id="(btn-pending|project-status|config-)/.test(m[1]!);
    assert.ok(words !== "" || /aria-label="[^"]+"/.test(m[1]!) || filledByScript, `unnamed button: ${m[1]}`);
  }
});

test("each conversation has its own search, export and attachment controls, and drop or paste never leaves the page", () => {
  for (const role of ["architect", "implementer", "reviewer"]) {
    for (const id of [`find-${role}`, `query-${role}`, `export-${role}-md`, `export-${role}-txt`, `attach-${role}`, `file-${role}`, `attached-${role}`, `latest-${role}`, `note-${role}`]) assert.ok(html.includes(`id="${id}"`), id);
    assert.match(html, new RegExp(`id="file-${role}" multiple hidden`));
  }
  const chat = code(join(PUBLIC, "chat.js"));
  assert.doesNotMatch(chat, /FileReader|\.text\(\)|arrayBuffer|FormData|\bapi\(|fetch/, "chosen files are described, never read or sent");
});

test("the stylesheet is local-only and uses no remote font or image", () => {
  const css = read(join(PUBLIC, "style.css"));
  assert.doesNotMatch(css, /url\(|@font-face|@import/i);
});

test("UI server code uses node:http only: no client network access, no child processes, no telemetry", () => {
  const dir = join(ROOT, "src", "ui");
  const allowedBuiltins = new Set(["node:http", "node:crypto", "node:fs", "node:path", "node:url", "node:sqlite"]);
  for (const f of readdirSync(dir)) {
    const text = read(join(dir, f));
    // Requirement B1: the server, and only it, may also listen with HTTPS. It takes nothing but createServer from there.
    const listener = 'import { createServer as createTlsServer } from "node:https";';
    // The desktop icon's line, and only it: the listening half of node:net, on a named pipe (test/boundaries.test.ts holds it to that).
    const pipe = 'import { createServer, type Socket } from "node:net";';
    const rest = f === "server.ts" ? text.replace(listener, "") : f === "desktop-control.ts" ? text.replace(pipe, "") : text;
    for (const m of rest.matchAll(/from\s+["'](node:[^"']+)["']/g)) assert.ok(allowedBuiltins.has(m[1]!), `${f} imports ${m[1]}`);
    assert.doesNotMatch(rest, /child_process|node:net\b|node:https\b|node:dgram|node:dns|node:tls|node:worker_threads|\bfetch\s*\(|XMLHttpRequest|WebSocket|http\.request|https?\.get\(/, f);
    assert.doesNotMatch(text, /Access-Control-|access-control-/i, `${f} must not emit CORS headers`);
    assert.doesNotMatch(text, /["'`]0\.0\.0\.0["'`]|listen\([^)]*["'`]::/, `${f} must not bind a wildcard address`);
  }
});

test("UI server code never imports from the test kit and never reads secrets from the environment", () => {
  const dir = join(ROOT, "src", "ui");
  for (const f of readdirSync(dir)) {
    const text = read(join(dir, f));
    assert.doesNotMatch(text, /testkit\//, `${f} must not import the test kit`);
    assert.doesNotMatch(text, /process\.env/, `${f} must not read environment variables`);
  }
});
