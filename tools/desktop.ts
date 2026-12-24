/**
 * What the NEXUS desktop icon runs (native/desktop.cs starts it without a window):
 *   node tools/desktop.ts [--stop] [--wait seconds]
 * Opens the page of the NEXUS that is running from this folder, or starts it in the background the way `npm start` does and
 * then opens it. Prints nothing when that works; otherwise what went wrong, and exits 1.
 *
 * It never has the access key and nothing it starts is given it: the page is opened without one, so a browser that is signed
 * in goes on, and the first password or a new sign-in is done from a terminal. An answer on the pipe is believed only when the
 * NEXUS of this folder signed it (src/ui/desktop-control.ts).
 */
import { spawn } from "node:child_process";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isHeld } from "../src/execution/liveness.ts";
import { OPERATIONAL_ROOT } from "../src/ui/confine.ts";
import { controlPipe, identityFile, signedText } from "../src/ui/desktop-control.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DESKTOP_DIR = join(REPO, "var", "desktop");
const LOG = join(DESKTOP_DIR, "desktop.log");
const LOG_SAID = "var\\desktop\\desktop.log in the NEXUS folder has the rest.";

/**
 * Removes a file or a folder with what it holds; nothing there is no error. Not fs.rmSync: in Node.js 24.12, which these
 * scripts may run on, it leaves a path with letters outside the ANSI code page where it is, without saying so.
 */
export function removeTree(path: string): void {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found) return;
  if (!found.isDirectory()) { unlinkSync(path); return; }
  for (const name of readdirSync(path)) removeTree(join(path, name));
  rmdirSync(path);
}

/** NEXUS's start options that the icon may be installed with, and whether each takes a value. None is added by default. */
const START_OPTIONS: Readonly<Record<string, boolean>> = {
  "--port": true, "--remote-url": true, "--remote-listen": true, "--remote-cert": true, "--remote-key": true, "--remote-public": false,
  "--confirm-every-change": false, "--no-browser": false,
};
export function checkStartArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!Object.hasOwn(START_OPTIONS, a)) throw new Error(`the icon cannot be installed with ${a}. It takes: ${Object.keys(START_OPTIONS).join(", ")}`);
    out.push(a);
    if (!START_OPTIONS[a]) continue;
    const value = args[++i];
    if (value === undefined) throw new Error(`${a} needs a value`);
    out.push(a === "--remote-cert" || a === "--remote-key" ? resolve(value) : value);
  }
  return out;
}

/** The options of a new installation over an old one: what is given again replaces its old value, the rest stays. */
export function mergeStartArgs(before: readonly string[], given: readonly string[]): string[] {
  const options = new Map<string, string[]>();
  for (const list of [before, given]) {
    for (let i = 0; i < list.length; i += START_OPTIONS[list[i]!] ? 2 : 1) options.set(list[i]!, list.slice(i, i + (START_OPTIONS[list[i]!] ? 2 : 1)));
  }
  return [...options.values()].flat();
}

/** The port of npm start when none is given (DEFAULT_PORT of the server, which is not loaded here). */
export const DESKTOP_DEFAULT_PORT = 4780;

/** The port the icon's NEXUS is configured for. */
export function configuredPort(args: readonly string[]): number {
  const i = args.indexOf("--port");
  return i < 0 ? DESKTOP_DEFAULT_PORT : Number(args[i + 1]);
}

/**
 * The same NEXUS from a terminal, which is where its access key is shown: the configured port, always by number, and every
 * other option but the icon's own. npm.cmd, because PowerShell's npm can lose the two dashes.
 */
export function terminalStart(args: readonly string[]): string {
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--port") { i++; continue; }
    if (a !== "--no-browser") rest.push(/^[\w.:\/\\=-]+$/.test(a) ? a : `"${a}"`);
  }
  return ["npm.cmd start -- --port", String(configuredPort(args)), ...rest].join(" ");
}

/** The start options of this installation; none where it has none. */
function configured(): string[] {
  const config = join(DESKTOP_DIR, "config.json");
  return existsSync(config) ? checkStartArgs((JSON.parse(readFileSync(config, "utf8")) as { args: string[] }).args) : [];
}

export type Answer =
  | { kind: "none" }                                                              // no pipe of the name
  | { kind: "silent" }                                                            // something there that said nothing
  | { kind: "untrusted" }                                                         // said something this folder's NEXUS did not sign
  | { kind: "reply"; status: "ok" | "unregistered" | "stopping"; port: number };

/** One question to the NEXUS of a data folder, with a number of its own that the answer has to be signed over. */
export function ask(dir: string, command: "open" | "stop"): Promise<Answer> {
  const pipe = controlPipe(dir);
  const challenge = randomBytes(32).toString("hex");
  const judge = (text: string): Answer => {
    const said = /^(ok|unregistered|stopping) (\d{1,5}) ([A-Za-z0-9_-]{86})\n$/.exec(text);
    if (!said) return { kind: "untrusted" };
    const status = said[1] as "ok" | "unregistered" | "stopping", port = Number(said[2]);
    try {
      const key = createPublicKey(readFileSync(identityFile(dir), "utf8"));
      return verify(null, Buffer.from(signedText(pipe, command, challenge, status, port)), key, Buffer.from(said[3]!, "base64url"))
        ? { kind: "reply", status, port } : { kind: "untrusted" };
    } catch { return { kind: "untrusted" }; }
  };
  return new Promise((done) => {
    let text = "";
    const socket = connect(pipe);
    const end = (answer: Answer): void => { socket.destroy(); done(answer); };
    const read = (): Answer => (text === "" ? { kind: "silent" } : judge(text));
    socket.setEncoding("utf8");
    socket.setTimeout(10_000, () => end(read()));
    socket.on("error", (e: NodeJS.ErrnoException) => end(e.code === "ENOENT" ? { kind: "none" } : read()));
    socket.on("connect", () => socket.write(`${command} ${challenge}\n`));
    socket.on("data", (c) => { text += c; if (text.length > 200) end({ kind: "untrusted" }); });
    socket.on("end", () => end(read()));
  });
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
class Failed extends Error {}

/** What the background start said of why it ended. */
function whyItEnded(log: string): string {
  const port = /EADDRINUSE[^\n]*:(\d+)/.exec(log);
  if (port) return `Port ${port[1]} is already used by another program, so NEXUS did not start. Close that program, or install the icon again with another port: npm run desktop:install -- --port 5123`;
  const at = log.search(/The workspace did not start:|NEXUS launcher: not started\./);
  const said = at >= 0 ? log.slice(at) : log.trim().split("\n").slice(-8).join("\n");
  return `${said.trim().slice(0, 1200) || "NEXUS ended without saying why."}\n\n${LOG_SAID}`;
}

const UNVERIFIED = "Something answered for NEXUS on its local control channel and could not be verified as the NEXUS of this folder, so nothing was opened or stopped.\nIt may be a NEXUS started by an earlier version (stop it with Ctrl+C in its terminal), or another program using the channel (end it, or restart Windows).";
const NO_PASSWORD = "No owner password has been chosen yet, and the icon never carries the key that choosing one needs.";
const COPY_IT = "Copy the address it prints into your browser; do not click it, because a clicked link puts the access key on a command line that other programs can read.";

function firstPassword(args: readonly string[]): string {
  return `${NO_PASSWORD}\nDo it once from a terminal in the NEXUS folder (${REPO}):\n\n  ${terminalStart(args)}\n\n${COPY_IT}\nThe address begins http://127.0.0.1:${configuredPort(args)}/. Choose your password there, then stop it with Ctrl+C; after that the icon opens NEXUS. A browser stays signed in for one port only: after changing the port you sign in again.`;
}
/** A NEXUS somebody else started is running: its own port, as it signed it. */
const firstPasswordThere = (port: number): string => `${NO_PASSWORD}\nNEXUS is already running on port ${port}. Use the address it printed in its terminal, on that port, and choose your password there. ${COPY_IT}`;

function startInBackground(): { ended(): boolean; letGo(): void; kill(): void } {
  for (const needed of ["src/ui/main.ts", "tools/launch.ts", "native/launch.cs", "ui/public/index.html"]) {
    if (!existsSync(join(REPO, needed))) throw new Failed(`${needed} is missing from the NEXUS folder. Put the folder back as it was and try again.`);
  }
  let args: string[];
  try { args = configured(); }
  catch (e) { throw new Failed(`var\\desktop\\config.json cannot be used (${(e as Error).message}). Run npm run desktop:install again.`); }
  const log = openSync(LOG, "w");
  // For whoever finds the browser signed out: Stop NEXUS, then this.
  writeSync(log, `To sign in from a terminal, after Stop NEXUS, in ${REPO}:\n  ${terminalStart(args)}\n${COPY_IT}\n\n`);
  // The command of `npm start`, with --desktop: NEXUS then prints no access key, so none is written to the log.
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--disable-sigusr1", join(REPO, "tools", "launch.ts"), "--rights", "standard", "--stop-channel", "--",
    "--disable-warning=ExperimentalWarning", "--disable-sigusr1", "src/ui/main.ts", "--operational", "--execution", "--providers", "--desktop", ...args],
    { cwd: REPO, env: { ...process.env, NEXUS_BACKGROUND: "1" }, detached: true, windowsHide: true, stdio: ["ignore", log, log] });
  closeSync(log);
  let ended = false;
  child.once("exit", () => { ended = true; });
  child.once("error", () => { ended = true; });
  return { ended: () => ended, letGo: () => child.unref(), kill: () => { child.kill(); } };
}

/**
 * One activation at a time: whoever makes the pipe has the turn, and Windows lets exactly one make it, however many ask at
 * once. It goes with the process that made it. Null when another has it.
 */
function takeTurn(pipe: string): Promise<{ release(): void } | null> {
  return new Promise((done) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", () => done(null));
    server.listen(pipe, () => done({ release: () => { server.close(); } }));
  });
}

/** Waits for the turn: an activation that does nothing because "another is at work" would be silent whoever held it. */
async function turnFor(pipe: string, waitSeconds: number): Promise<{ release(): void }> {
  for (const until = Date.now() + waitSeconds * 1000; ; await pause(300)) {
    const turn = await takeTurn(`${pipe}-turn`);
    if (turn) return turn;
    if (Date.now() > until) throw new Failed("NEXUS could not take its turn: another click is still being served, or another program holds the turn. Nothing was opened.");
  }
}

async function open(waitSeconds: number | undefined): Promise<void> {
  const lock = join(OPERATIONAL_ROOT, "instance.lock");
  const turn = await turnFor(controlPipe(OPERATIONAL_ROOT), waitSeconds ?? 150);
  let silent = 0;
  const look = async (): Promise<Answer> => {
    const answer = await ask(OPERATIONAL_ROOT, "open");
    if (answer.kind === "untrusted") throw new Failed(UNVERIFIED);
    silent = answer.kind === "silent" ? silent + 1 : 0;
    return answer;
  };
  const opened = (a: Answer): boolean => a.kind === "reply" && a.status === "ok";
  const unregistered = (a: Answer): boolean => a.kind === "reply" && a.status === "unregistered";
  try {
    let answer = await look();
    // Something holds the records and does not answer yet: a NEXUS starting, stopping, or one the icon cannot reach.
    for (const until = Date.now() + (waitSeconds ?? 30) * 1000; !opened(answer); answer = await look()) {
      if (answer.kind === "reply" && answer.status === "unregistered") throw new Failed(firstPasswordThere(answer.port));
      if (!isHeld(lock)) break;
      if (Date.now() > until) throw new Failed(silent > 0 ? UNVERIFIED : "NEXUS is already running from this folder and does not answer the icon (started from a terminal by an earlier version, or still busy).\nUse the address it printed in its terminal, or stop it there with Ctrl+C and open the icon again.");
      await pause(300);
    }
    if (opened(answer)) return;
    // Nothing of this folder runs, yet something is on its pipe: a NEXUS just gone, or an impostor.
    for (let i = 0; answer.kind === "silent" && i < 5; i++) { await pause(300); answer = await look(); }
    if (answer.kind === "silent") throw new Failed(UNVERIFIED);

    const started = startInBackground();
    try {
      for (const until = Date.now() + (waitSeconds ?? 120) * 1000; ; await pause(300)) {
        answer = await look();
        if (opened(answer)) return;
        if (unregistered(answer)) {
          await stop(); // nobody could sign in to it from here
          throw new Failed(firstPassword(configured()));
        }
        if (started.ended()) throw new Failed(whyItEnded(readFileSync(LOG, "utf8")));
        if (Date.now() > until) throw new Failed(`NEXUS was not ready in time. It may still be starting: open the icon again in a minute. ${LOG_SAID}`);
      }
    } catch (e) {
      if (e instanceof Failed && e.message === UNVERIFIED) started.kill(); // it could not be reached or stopped from here
      throw e;
    } finally { started.letGo(); }
  } finally { turn.release(); }
}

async function stop(): Promise<string> {
  const lock = join(OPERATIONAL_ROOT, "instance.lock");
  const answer = await ask(OPERATIONAL_ROOT, "stop");
  if (answer.kind === "untrusted" || (answer.kind === "silent" && !isHeld(lock))) throw new Failed(UNVERIFIED);
  if (answer.kind !== "reply") {
    if (isHeld(lock)) throw new Failed("NEXUS is running but does not answer here. Stop it with Ctrl+C in the terminal it was started from.");
    return "NEXUS is not running.";
  }
  for (const until = Date.now() + 90_000; isHeld(lock); await pause(200)) {
    if (Date.now() > until) throw new Failed("NEXUS was asked to stop and has not ended yet. Look again in a minute.");
  }
  return "NEXUS has stopped.";
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const wait = args.indexOf("--wait");
    mkdirSync(DESKTOP_DIR, { recursive: true });
    mkdirSync(OPERATIONAL_ROOT, { recursive: true });
    if (args.includes("--stop")) console.log(await stop());
    else await open(wait < 0 ? undefined : Number(args[wait + 1]));
  } catch (e) {
    console.log(e instanceof Failed ? e.message : `NEXUS could not be opened: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
