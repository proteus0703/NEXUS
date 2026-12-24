/**
 * The desktop icon's line to a running NEXUS (tools/desktop.ts): a named pipe on this computer, never a network address. It can
 * ask NEXUS to open its page in the owner's browser, or to stop. No secret goes through it, either way.
 *
 * Any program can make a pipe of a name it can work out, so an answer counts only if it is signed with a key that this
 * process made and holds in memory; its public half is put in the data folder. Another program running as the same user can
 * still ask the two things, and one that can write the data folder can do anything NEXUS can.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createServer, type Socket } from "node:net";

/** One per data folder, as the instance lock is. */
export const controlPipe = (dir: string): string => `\\\\.\\pipe\\nexus-desktop-${createHash("sha256").update(resolve(dir).toLowerCase()).digest("hex").slice(0, 32)}`;
/** The public key of the NEXUS that last served this folder's pipe. */
export const identityFile = (dir: string): string => join(dir, "desktop-identity.pub");
/** What an answer's signature covers: this pipe, this question, its number, and what was answered. */
export const signedText = (pipe: string, command: string, challenge: string, status: string, port: number): string =>
  `nexus-desktop\n${pipe}\n${command}\n${challenge}\n${status}\n${port}`;

export interface DesktopControl { close(): Promise<void> }
const OPEN_AGAIN_MS = 2000;

export async function serveDesktopControl(dir: string, o: { port: number; registered(): boolean; open(): void; stop(): void }): Promise<DesktopControl> {
  const pipe = controlPipe(dir);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  // Before listening: whoever is answered can check the answer. One NEXUS per folder (instance.ts), so it is ours to write.
  writeFileSync(identityFile(dir), publicKey.export({ type: "spki", format: "pem" }));
  let stopping = false;
  let opened = -OPEN_AGAIN_MS;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => socket.destroy());
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) { if (text.length > 80) socket.destroy(); return; }
      const asked = /^(open|stop) ([0-9a-f]{64})$/.exec(text.slice(0, end));
      text = "";
      if (!asked) { socket.destroy(); return; }
      const [, command, challenge] = asked as unknown as [string, string, string];
      const answer = (status: string, then?: () => void): void => {
        const signature = sign(null, Buffer.from(signedText(pipe, command, challenge, status, o.port)), privateKey).toString("base64url");
        socket.end(`${status} ${o.port} ${signature}\n`, then);
      };
      if (command === "stop") {
        const first = !stopping;
        stopping = true;
        answer("stopping", () => { if (first) o.stop(); });
      } else if (stopping) answer("stopping");
      else if (!o.registered()) answer("unregistered"); // no page before the owner exists: the terminal is for that
      else {
        if (performance.now() - opened >= OPEN_AGAIN_MS) { opened = performance.now(); o.open(); }
        answer("ok");
      }
    });
  });
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(pipe, () => { server.off("error", failed); done(); });
  });
  return {
    close: () => new Promise<void>((done) => {
      for (const s of sockets) s.destroySoon();
      server.close(() => done());
    }),
  };
}
