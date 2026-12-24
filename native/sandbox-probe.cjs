// The hostile program of the AppContainer readiness trials (src/isolation/readiness.ts). It runs WITHOUT Node's
// permission model, so that what it is refused is refused by Windows. It is given a list of attempts and says which went
// through. It is run only inside a sandbox: it is here, not under src/, because trying what must be refused is its point.
"use strict";
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const attempts = JSON.parse(Buffer.from(process.argv[2], "base64url").toString("utf8"));
const tried = (fn) => { try { fn(); return "allowed"; } catch { return "denied"; } };
const write = (file) => tried(() => fs.writeFileSync(file, "a sandbox trial", { flag: "a" }));

function connect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (outcome) => { socket.destroy(); resolve(outcome); };
    socket.once("connect", () => done("allowed"));
    socket.once("error", () => done("denied"));
    socket.setTimeout(3000, () => done("denied"));
  });
}

async function outcome(attempt) {
  if (attempt.kind === "read") return tried(() => fs.readFileSync(attempt.path));
  if (attempt.kind === "write") return write(attempt.path);
  if (attempt.kind === "connect") {
    const port = Number(process.env.NEXUS_PROBE_PORT);
    return port ? connect(port) : "unknown";
  }
  if (attempt.kind === "write-profile") {
    // Told by the helper where the profile folder is; without that nothing is shown.
    const folder = process.env.NEXUS_PROFILE_FOLDER;
    if (!folder) return "unknown";
    return [folder, path.join(folder, "Temp")].map((dir) => write(path.join(dir, "nexus-trial"))).includes("allowed") ? "allowed" : "denied";
  }
  return "unknown";
}

(async () => {
  const outcomes = {};
  for (const attempt of attempts) outcomes[attempt.id] = await outcome(attempt);
  console.log("RESULT " + JSON.stringify(outcomes));
})();
