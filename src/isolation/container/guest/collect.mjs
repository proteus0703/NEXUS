// Runs INSIDE a container, after the workload: puts what changed in the work folder into one ASCII file. NEXUS relies on
// nothing here: the workload could have written that file itself, so NEXUS checks every part of what it is given.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const job = process.env.NEXUS_JOB;
const tmp = process.env.NEXUS_TMP;
const { maxFiles, maxBytes, files: sent } = JSON.parse(readFileSync(join(job, "nexus", "manifest.json"), "utf8"));
const work = join(tmp, "work");

function hashOf(path) {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(1 << 20);
  const fd = openSync(path, "r");
  try {
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, n));
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

const seen = new Set();
const files = [];
const skipped = [];
let entries = 0;
let bytes = 0;
let problem;
const pending = [""];
while (pending.length && !problem) {
  const folder = pending.pop();
  for (const name of readdirSync(join(work, folder)).sort()) {
    if (++entries > maxFiles) { problem = `more than the limit of ${maxFiles} entries`; break; }
    const rel = folder ? `${folder}/${name}` : name;
    const stat = lstatSync(join(work, rel), { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isDirectory()) { pending.push(rel); continue; }
    seen.add(rel); // what was sent and is now something else is not counted as removed
    if (!stat.isFile()) { skipped.push(rel); continue; }
    const known = Object.hasOwn(sent, rel) ? sent[rel] : undefined;
    if (known !== undefined && hashOf(join(work, rel)) === known) continue;
    bytes += stat.size;
    if (bytes > maxBytes) { problem = `what changed is more than the limit of ${maxBytes} bytes`; break; }
    files.push({ path: rel, data: readFileSync(join(work, rel)).toString("base64") });
  }
}

const found = problem
  ? { version: 1, problem, files: [], removed: [], skipped: [] }
  : { version: 1, files, removed: Object.keys(sent).filter((rel) => !seen.has(rel)), skipped };
// It travels through a text stream: every other character is written as an escape.
writeFileSync(join(tmp, "out", "bundle.json"), JSON.stringify(found).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
