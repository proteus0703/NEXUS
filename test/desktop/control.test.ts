// The desktop icon's line to a running NEXUS: a local named pipe that can ask it to open its page or to stop. The access key
// goes through none of it, and an answer counts only if the NEXUS of that data folder signed it. Windows only, as the icon is.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask } from "../../tools/desktop.ts";
import { controlPipe, identityFile, serveDesktopControl } from "../../src/ui/desktop-control.ts";
import { desktopOpenArgs } from "../../src/execution/process.ts";

const skip = process.platform !== "win32";
const made: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), "nexus control ")); made.push(d); return d; };
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

test("the pipe is named after the data folder: two folders never share one, one folder always does", () => {
  const a = folder();
  assert.equal(controlPipe(a), controlPipe(a.toUpperCase()));
  assert.notEqual(controlPipe(a), controlPipe(folder()));
  assert.match(controlPipe(a), /^\\\\\.\\pipe\\nexus-desktop-[0-9a-f]{32}$/);
});

test("only NEXUS's own address is opened: no key, no query, nothing to put on a command line", () => {
  assert.deepEqual(desktopOpenArgs("http://127.0.0.1:4780/"), ["url.dll,FileProtocolHandler", "http://127.0.0.1:4780/"]);
  for (const url of [`http://127.0.0.1:4780/#key=${"a".repeat(64)}`, "http://127.0.0.1:4780/?k=1", "http://example.com/", "http://127.0.0.1:4780/x", "file:///c:/x"]) {
    assert.throws(() => desktopOpenArgs(url), /only NEXUS's own address/, url);
  }
});

test("open and stop reach the running NEXUS, signed, and the answers carry a status and a port", { skip }, async () => {
  const dir = folder(), pipe = controlPipe(dir);
  assert.deepEqual(await ask(dir, "open"), { kind: "none" });
  const asked: string[] = [];
  let registered = false;
  const control = await serveDesktopControl(dir, { port: 4999, registered: () => registered, open: () => { asked.push("open"); }, stop: () => { asked.push("stop"); } });
  assert.deepEqual(await ask(dir, "open"), { kind: "reply", status: "unregistered", port: 4999 });
  assert.deepEqual(asked, [], "before a password is chosen no page is opened for anyone who asks");
  registered = true;
  assert.deepEqual(await ask(dir, "open"), { kind: "reply", status: "ok", port: 4999 });
  assert.deepEqual(await ask(dir, "stop"), { kind: "reply", status: "stopping", port: 4999 });
  assert.deepEqual(await ask(dir, "open"), { kind: "reply", status: "stopping", port: 4999 });
  assert.deepEqual(asked, ["open", "stop"]);
  assert.doesNotMatch(readFileSync(identityFile(dir), "utf8"), /PRIVATE/);

  // What is said to anything else: nothing.
  for (const line of ["key\n", "open\n", `open ${"g".repeat(64)}\n`, "x".repeat(500)]) {
    const said = await new Promise<string>((done) => { let t = ""; const s = connect(pipe, () => s.write(line)); s.on("data", (d) => { t += d; }); s.on("close", () => done(t)); s.on("error", () => undefined); });
    assert.equal(said, "", line);
  }
  await control.close();
  assert.deepEqual(await ask(dir, "open"), { kind: "none" });
});

/** Something else on the pipe's name, answering as it likes. */
async function impostor(dir: string, answer: (line: string) => string) {
  const server = createServer((s) => { s.on("error", () => undefined); s.once("data", (d) => s.end(answer(String(d).trim()))); });
  await new Promise<void>((done) => server.listen(controlPipe(dir), done));
  return () => new Promise<void>((done) => { server.close(() => done()); });
}

test("an impostor's answer counts for nothing, whatever it says", { skip }, async () => {
  const dir = folder();
  // A real NEXUS ran here before: its public key is on record, and one of its answers was overheard.
  const real = await serveDesktopControl(dir, { port: 4999, registered: () => true, open() {}, stop() {} });
  const overheard = await new Promise<string>((done) => { let t = ""; const s = connect(controlPipe(dir), () => s.write(`open ${"0".repeat(64)}\n`)); s.on("data", (d) => { t += d; }); s.on("end", () => done(t)); });
  await real.close();
  const own = generateKeyPairSync("ed25519").privateKey;
  const forged = (line: string) => `ok 4999 ${sign(null, Buffer.from(`nexus-desktop\n${controlPipe(dir)}\n${line.replace(" ", "\n")}\nok\n4999`), own).toString("base64url")}\n`;
  for (const [what, answer] of [
    ["a bare ok", () => "ok 4999\n"], ["signed with a key of its own", forged], ["an earlier answer again", () => overheard],
    ["two answers", () => overheard + overheard], ["something else", () => `${randomBytes(8).toString("hex")}\n`], ["far too much", () => "o".repeat(5000)],
  ] as const) {
    const close = await impostor(dir, answer);
    assert.deepEqual(await ask(dir, "open"), { kind: "untrusted" }, what);
    await close();
  }
  const close = await impostor(dir, () => "");
  assert.deepEqual(await ask(dir, "open"), { kind: "silent" });
  await close();
  writeFileSync(identityFile(dir), "not a key");
  const last = await impostor(dir, () => overheard);
  assert.deepEqual(await ask(dir, "open"), { kind: "untrusted" });
  await last();
});

test("nothing but a named pipe is listened on", () => {
  assert.match(controlPipe("4780"), /^\\\\\.\\pipe\\/);
});
