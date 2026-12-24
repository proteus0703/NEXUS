// The desktop launcher and its installer, against real processes: a copy of NEXUS in folders whose names have spaces and
// Cyrillic letters, with records of its own, so the NEXUS in this folder is not touched. No browser is opened (--no-browser), no model is called.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { DESKTOP_DEFAULT_PORT, removeTree, terminalStart } from "../../tools/desktop.ts";
import { DEFAULT_PORT } from "../../src/ui/server.ts";
import { createServer } from "node:http";
import { createServer as createPipe } from "node:net";
import { randomBytes } from "node:crypto";
import { openOwnerAuth } from "../../src/auth/service.ts";
import { controlPipe } from "../../src/ui/desktop-control.ts";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { holdLock, isHeld } from "../../src/execution/liveness.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const skip = process.platform !== "win32";
const base = mkdtempSync(join(tmpdir(), "nexus desktop "));
const copy = join(base, "копия на NEXUS with spaces");
const data = join(copy, "var", "operational");
const links = { desktop: join(base, "Работен плот"), menu: join(base, "Старт меню") };
const env = { ...process.env, NEXUS_RUNTIME_DIR: process.env.NEXUS_RUNTIME_DIR ?? join(REPO, "..", "runtime") };

interface Ran { code: number; out: string }
const run = (file: string, args: string[]): Promise<Ran> => new Promise((done) => {
  execFile(file, args, { cwd: copy, env, timeout: 150_000, windowsHide: true }, (error, stdout, stderr) => done({ code: error ? Number((error as { code?: unknown }).code ?? 1) : 0, out: stdout + stderr }));
});
const node = (...args: string[]) => run(process.execPath, ["--disable-warning=ExperimentalWarning", ...args]);
const launch = (...args: string[]) => node("tools/desktop.ts", ...args);
const install = (...args: string[]) => node("tools/desktop-install.ts", ...args, "--desktop-dir", links.desktop, "--start-menu-dir", links.menu);
const running = () => isHeld(join(data, "instance.lock"));
const log = () => readFileSync(join(copy, "var", "desktop", "desktop.log"), "utf8");

/** By hand: fs.cpSync of Node.js 24.12 writes names that are not ASCII to other names than those asked for. */
function copyTree(from: string, to: string): void {
  if (!statSync(from).isDirectory()) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); return; }
  for (const name of readdirSync(from)) copyTree(join(from, name), join(to, name));
}
before(() => {
  if (skip) return;
  for (const part of ["src", "ui", "tools", "native", "assets", "package.json"]) copyTree(join(REPO, part), join(copy, part));
});
after(async () => {
  if (!skip) await launch("--stop");
  for (let i = 0; i < 20; i++) {
    try { removeTree(base); break; } catch { await new Promise((r) => setTimeout(r, 250)); }
  }
});

test("the shortcuts are made for this user, from a path with spaces, and name the program built in that folder", { skip }, async () => {
  const made = await install("--", "--port", "0", "--no-browser");
  assert.equal(made.code, 0, made.out);
  const exe = join(copy, "var", "desktop", "NEXUS.exe");
  assert.ok(existsSync(exe));
  for (const link of [join(links.desktop, "NEXUS.lnk"), join(links.menu, "NEXUS", "NEXUS.lnk"), join(links.menu, "NEXUS", "Stop NEXUS.lnk")]) assert.ok(existsSync(link), link);
  assert.deepEqual(config(), ["--port", "0", "--no-browser"]);
  const target = await run(join(copy, "var", "desktop", "shortcut.exe"), ["target", link()]);
  assert.equal(target.out, exe, "the shortcut names the program by its real, Cyrillic, path");
});

test("installing again keeps the start options unless they are changed by name or reset", { skip }, async () => {
  const options = async (...args: string[]) => { const r = await install("--", ...args); assert.equal(r.code, 0, r.out); return config(); };
  assert.deepEqual(await options(), ["--port", "0", "--no-browser"]);
  assert.deepEqual(await options("--remote-url", "https://nexus.example.test", "--confirm-every-change"),
    ["--port", "0", "--no-browser", "--remote-url", "https://nexus.example.test", "--confirm-every-change"]);
  assert.deepEqual(await options("--port", "5123"), ["--port", "5123", "--no-browser", "--remote-url", "https://nexus.example.test", "--confirm-every-change"]);
  const file = join(copy, "var", "desktop", "config.json");
  writeFileSync(file, "{ spoiled");
  const refused = await install();
  assert.equal(refused.code, 1, "what cannot be read is not silently replaced");
  assert.match(refused.out, /--reset/);
  assert.equal(readFileSync(file, "utf8"), "{ spoiled");
  assert.deepEqual(await options("--reset", "--port", "0", "--no-browser"), ["--port", "0", "--no-browser"]);
});

test("an installation that fails part way says why and leaves what was there", { skip }, async () => {
  const blocked = join(base, "файл");
  writeFileSync(blocked, "a file where the Start menu folder should be");
  const desk = join(base, "Нов плот");
  const failed = await node("tools/desktop-install.ts", "--desktop-dir", desk, "--start-menu-dir", blocked);
  assert.equal(failed.code, 1);
  assert.match(failed.out, /NEXUS desktop: the shortcuts could not be made/);
  assert.doesNotMatch(failed.out, /\n\s+at /, "no stack");
  assert.ok(!existsSync(join(desk, "NEXUS.lnk")), "what this run made is taken back");
  assert.ok(existsSync(link()), "the earlier installation stays");
  assert.deepEqual(config(), ["--port", "0", "--no-browser"]);
});

const config = () => (JSON.parse(readFileSync(join(copy, "var", "desktop", "config.json"), "utf8")) as { args: string[] }).args;
const link = () => join(links.desktop, "NEXUS.lnk");

test("an option that is not one of NEXUS's start options is refused", { skip }, async () => {
  const refused = await install("--", "--fresh");
  assert.equal(refused.code, 1);
  assert.match(refused.out, /--fresh/);
});

/** The owner's session, as the browser they chose the password in would keep it. */
let session = "";

/** Something else on one of the pipe names. */
async function impostor(name: string, answer: string) {
  const server = createPipe((s) => { s.on("error", () => undefined); s.once("data", () => s.end(answer)); });
  await new Promise<void>((done) => server.listen(name, done));
  return () => new Promise<void>((done) => { server.close(() => done()); });
}

test("something else answering for NEXUS is refused: nothing is started, opened or called stopped", { skip }, async () => {
  for (const answer of ["ok 1\n", "stopping\n", "ok 4999 " + "A".repeat(86) + "\n", ""]) {
    const close = await impostor(controlPipe(data), answer);
    for (const args of [["--wait", "3"], ["--stop"]]) {
      const r = await launch(...args);
      assert.equal(r.code, 1, `${JSON.stringify(answer)} ${args[0]}: ${r.out}`);
      assert.match(r.out, /could not be verified/);
      assert.doesNotMatch(r.out, /has stopped/);
    }
    assert.ok(!running());
    await close();
  }
  // Holding the activation's turn is not a way to make a click do nothing and say nothing.
  const release = await impostor(`${controlPipe(data)}-turn`, "");
  const r = await launch("--wait", "2");
  release();
  assert.equal(r.code, 1);
  assert.match(r.out, /turn/);
});

/** A port that nothing listens on now. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done) => { server.close(() => done()); });
  return port;
}

test("what to type in a terminal names the configured port and keeps the remote-access and security options", () => {
  assert.equal(terminalStart([]), "npm.cmd start -- --port 4780");
  assert.equal(terminalStart(["--no-browser", "--remote-url", "https://nexus.example.test", "--port", "5123", "--remote-listen", "192.0.2.1:8443",
    "--remote-cert", "C:\\Мои сертификати\\a b.pem", "--remote-key", "C:\\k.pem", "--remote-public", "--confirm-every-change"]),
  'npm.cmd start -- --port 5123 --remote-url https://nexus.example.test --remote-listen 192.0.2.1:8443 --remote-cert "C:\\Мои сертификати\\a b.pem" --remote-key C:\\k.pem --remote-public --confirm-every-change');
  assert.equal(DESKTOP_DEFAULT_PORT, DEFAULT_PORT);
});

test("with a port of its own, installing and the first click both say which port and which options", { skip }, async () => {
  const port = await freePort();
  const command = `npm.cmd start -- --port ${port} --remote-url https://nexus.example.test --confirm-every-change`;
  const installed = await install("--", "--port", String(port), "--remote-url", "https://nexus.example.test", "--confirm-every-change");
  assert.equal(installed.code, 0, installed.out);
  assert.ok(installed.out.includes(command), installed.out);
  assert.match(installed.out, /sign in again/, "the port changed");
  const r = await launch();
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(command), r.out);
  assert.ok(r.out.includes(`http://127.0.0.1:${port}/`), r.out);
  assert.match(r.out, /do not click/i);
  assert.ok(log().includes(command), "the log keeps the command for later sign-ins");
  assert.ok(!running());
  assert.equal((await install("--", "--reset", "--port", "0", "--no-browser")).code, 0);
});

test("on a new installation the icon hands out nothing: the first password is chosen from a terminal", { skip }, async () => {
  const r = await launch();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /npm\.cmd start -- --port 0\b/);
  assert.ok(!running(), "it does not leave a NEXUS nobody can sign in to");
  assert.doesNotMatch(log() + r.out, /#key=|page asked for/);
  const auth = openOwnerAuth({ dir: data });
  try {
    assert.equal(auth.registered(), false, "nobody registered");
    session = (await auth.register(randomBytes(12).toString("hex"))).token;
  } finally { auth.close(); }
});

test("the program starts NEXUS in the background and returns; its log holds no access key", { skip }, async () => {
  const exe = join(copy, "var", "desktop", "NEXUS.exe");
  // As a double click does: nothing is given to read it through. (A caller that does read it through a pipe is kept
  // waiting until NEXUS stops, because NEXUS inherits a handle of that pipe.)
  const code = await new Promise<number | null>((done) => spawn(exe, ["--quiet"], { cwd: copy, env, stdio: "ignore" }).once("exit", done));
  assert.equal(code, 0, existsSync(join(copy, "var", "desktop", "desktop.log")) ? log() : "no log");
  assert.ok(running(), "it goes on running after the program has ended");
  assert.match(log(), /Workspace:\s+http:\/\/127\.0\.0\.1:\d+\//);
  assert.doesNotMatch(log(), /#key=/);
  // What the bare address leads to: a signed-in browser goes on without any key; one that is not signed in gets nothing.
  const address = /page asked for (http:\/\/127\.0\.0\.1:\d+\/)$/m.exec(log())![1]!;
  const signedIn = await fetch(`${address}api/auth/status`, { headers: { "x-nexus-session": session } });
  assert.equal(((await signedIn.json()) as { result: { signedIn: boolean } }).result.signedIn, true);
  assert.equal((await fetch(`${address}api/auth/status`)).status, 403);
  assert.match(log(), /page asked for http:\/\/127\.0\.0\.1:\d+\/$/m, "the address that would be opened carries nothing");
});

test("a second and a simultaneous activation start no second NEXUS", { skip }, async () => {
  const at = () => /http:\/\/127\.0\.0\.1:(\d+)\//.exec(log())![1];
  const port = at();
  const again = await launch();
  assert.equal(again.code, 0, again.out);
  assert.equal(at(), port, "the log was not started anew: nothing was started");

  assert.equal((await launch("--stop")).code, 0);
  assert.ok(!running(), "stop returns when NEXUS has let its records go");
  const both = await Promise.all([launch(), launch(), launch()]);
  assert.deepEqual(both.map((x) => x.code), [0, 0, 0], both.map((x) => x.out).join("\n"));
  for (let i = 0; i < 100 && !running(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(running());
  assert.equal(log().match(/NEXUS workspace/g)!.length, 1, "one start");
  assert.equal((await launch("--stop")).code, 0);
});

test("stopping when nothing runs says so and is no error", { skip }, async () => {
  const r = await launch("--stop");
  assert.equal(r.code, 0);
  assert.match(r.out, /not running/);
});

test("a port that another program holds is said plainly", { skip }, async () => {
  const other = createServer((_q, s) => s.end("not NEXUS"));
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  const port = (other.address() as { port: number }).port;
  writeFileSync(join(copy, "var", "desktop", "config.json"), JSON.stringify({ args: ["--port", String(port), "--no-browser"] }));
  const r = await launch();
  other.close();
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`Port ${port} is already used by another program`));
  assert.ok(!running());
  writeFileSync(join(copy, "var", "desktop", "config.json"), JSON.stringify({ args: ["--port", "0", "--no-browser"] }));
});

test("a start that fails gives NEXUS's own reason", { skip }, async () => {
  const kept = readFileSync(join(data, "nexus.db"));
  writeFileSync(join(data, "nexus.db"), "this is not a database, and is long enough to be read as one".repeat(100));
  const r = await launch();
  writeFileSync(join(data, "nexus.db"), kept);
  assert.equal(r.code, 1);
  assert.match(r.out, /did not start/i);
  assert.match(r.out, /damaged or is not a database/);
});

test("a missing part of the installation is said plainly", { skip }, async () => {
  const main = join(copy, "src", "ui", "main.ts");
  const kept = readFileSync(main);
  unlinkSync(main);
  const r = await launch();
  writeFileSync(main, kept);
  assert.equal(r.code, 1);
  assert.match(r.out, /src[\\/]ui[\\/]main\.ts is missing/);
});

test("a NEXUS that has the records but no line for the icon is left alone and named", { skip }, async () => {
  mkdirSync(data, { recursive: true });
  const held = holdLock(join(data, "instance.lock"));
  try {
    const r = await node("tools/desktop.ts", "--wait", "2");
    assert.equal(r.code, 1);
    assert.match(r.out, /already running.*terminal/is);
  } finally { held.release(); }
});

test("removing the shortcuts removes them and the built program, and nothing of the records", { skip }, async () => {
  const foreign = join(links.desktop, "Other.lnk");
  writeFileSync(foreign, "not ours");
  const removed = await install("--remove");
  assert.equal(removed.code, 0, removed.out);
  assert.ok(!existsSync(join(links.desktop, "NEXUS.lnk")));
  assert.ok(!existsSync(join(links.menu, "NEXUS")));
  assert.ok(!existsSync(join(copy, "var", "desktop")));
  assert.ok(existsSync(foreign));
  assert.ok(existsSync(join(data, "nexus.db")), "records are kept");
});
