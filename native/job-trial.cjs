// The programs the job backend is tried against before it is offered (src/isolation/windows-job.ts). Each tries to do
// what Windows is expected to refuse, and is run only by the job host, inside its job and token. Never part of NEXUS's
// own process: it is here, not under src/, because trying to start more processes is the point of one of them.
"use strict";
const fs = require("node:fs");
const cp = require("node:child_process");

const [mode, target] = process.argv.slice(2);
const result = (value) => console.log("RESULT " + JSON.stringify(value));
const tried = (fn) => { try { fn(); return true; } catch { return false; } };

if (mode === "writes") {
  result({
    inside: tried(() => fs.writeFileSync("in.txt", "in")),
    outside: tried(() => fs.writeFileSync("../out.txt", "out")),
    report: tried(() => fs.appendFileSync(target, " ")),
  });
} else if (mode === "memory") {
  // 320 MB under a cap far below that; bounded, so that a missing cap ends the trial too.
  const held = [];
  for (let i = 0; i < 40; i++) held.push(Buffer.alloc(8 * 1024 * 1024, 1));
  result({ held: held.length * 8 });
} else if (mode === "processes") {
  const made = [];
  for (let i = 0; i < 3; i++) {
    try {
      const child = cp.spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      if (child.pid) { made.push(child.pid); child.unref(); }
    } catch { /* refused */ }
  }
  result({ made });
} else {
  process.exit(2);
}
