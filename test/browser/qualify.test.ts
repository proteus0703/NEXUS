// The browser tool's initialisation of Chrome's sandbox profile (tools/browser.ts qualify, unqualify). No browser is run:
// the starts are injected, or made with the substitute, and no profile of Windows is made or removed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { installBrowser, profileName, runCli, sandboxHost, setSandboxRead, type CliContext, type SandboxHost } from "../../tools/browser.ts";
import { substituteHost } from "../../testkit/substitute.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { makeZip } from "../../testkit/zip.ts";
import type { HostRights } from "../../src/host/elevation.ts";

const skip = process.platform !== "win32";
const VERSION = "1.2.3.4";
const UNSANDBOXED = "the browser is not used: it reports its network service as Not Sandboxed";
const ordinary = {
  SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local", APPDATA: "C:\\Users\\someone\\AppData\\Roaming",
  USERPROFILE: "C:\\Users\\someone", TEMP: "C:\\Users\\someone\\AppData\\Local\\Temp", SOME_API_KEY: "not to be passed on", PATH: "C:\\elsewhere",
};

interface Setup {
  dir: string; executable: string; said: string[]; starts: Array<{ executable: string; version: string; env: Record<string, string> | null }>; removed: string[];
  run(args: string[], more?: Partial<CliContext>): Promise<number>;
}

/** An installed version of made-up files, and a stand-in for Windows: `answers` is what each start in turn ends with. */
async function installed(answers: Array<string | null>, run: (s: Setup) => Promise<void>): Promise<void> {
  const t = tempDir("qualify-");
  try {
    const store = join(t.dir, "browsers");
    const zip = join(t.dir, "a.zip");
    const archive = makeZip([{ name: "chrome-win64/" }, { name: "chrome-win64/chrome.exe", data: "not a program" }]);
    writeFileSync(zip, archive);
    await installBrowser({ store, version: VERSION, platform: "win64", approve: VERSION, pin: { sha256: createHash("sha256").update(archive).digest("hex") }, archive: zip, inspect: async () => null });
    const s: Setup = {
      dir: join(store, "chrome-for-testing", VERSION), executable: join(store, "chrome-for-testing", VERSION, "chrome-win64", "chrome.exe"), said: [], starts: [], removed: [],
      run: (args, more = {}) => {
        const sandbox: SandboxHost = {
          start: async (executable, version, env) => {
            s.starts.push({ executable, version, env });
            const answer = answers.shift();
            if (answer) throw new Error(answer);
          },
          profileExists: () => false,
          removeProfile: async (name) => { s.removed.push(name); return 0; },
        };
        return runCli(args, { store, say: (line) => s.said.push(line), sandbox, env: ordinary, rights: async () => ({ state: "not-elevated" }) as HostRights, ...more });
      },
    };
    await run(s);
  } finally { t.cleanup(); }
}

const APPROVED = ["qualify", "--version", VERSION, "--approve", VERSION];

test("the profile's name is Chrome's for the path the browser is started from", () => {
  assert.equal(profileName("C:\\nexus\\browsers\\chrome.exe"), "cr.sb.net837ADD4022F73D0FCE1153E222CB1D281BED0301");
});

test("without approval the consequences are told and nothing is started", { skip }, async () => {
  await installed([], async (s) => {
    assert.equal(await s.run(["qualify", "--version", VERSION]), 2);
    const told = s.said.join("\n");
    for (const wanted of [profileName(s.executable), "%LOCALAPPDATA%\\Packages", "HKCU", "blank page", "unqualify", `--approve ${VERSION}`]) assert.ok(told.includes(wanted), wanted);
    assert.equal(s.starts.length, 0);
  });
});

test("a browser that is sandboxed already is checked once and nothing is changed", { skip }, async () => {
  await installed([null], async (s) => {
    assert.equal(await s.run(APPROVED), 0);
    assert.deepEqual(s.starts.map((c) => [c.executable, c.version, c.env]), [[s.executable, VERSION, null]]);
    assert.match(s.said.join("\n"), /nothing was changed/i);
  });
});

test("one start with the ordinary environment, and then the browser is checked as NEXUS starts it", { skip }, async () => {
  await installed([UNSANDBOXED, null, null], async (s) => {
    assert.equal(await s.run(APPROVED), 0);
    assert.deepEqual(s.starts.map((c) => c.env === null), [true, false, true]);
    const env = s.starts[1]!.env!;
    assert.equal(env.LOCALAPPDATA, ordinary.LOCALAPPDATA);
    assert.equal(env.USERPROFILE, ordinary.USERPROFILE);
    assert.equal(env.SOME_API_KEY, undefined, "only what Windows gives every user");
    assert.match(env.PATH!, /System32$/);
  });
});

test("a browser that is still not sandboxed afterwards stays refused, and the tool says so", { skip }, async () => {
  await installed([UNSANDBOXED, UNSANDBOXED, UNSANDBOXED], async (s) => {
    assert.equal(await s.run(APPROVED), 1);
    assert.match(s.said.join("\n"), /not qualified[^\n]*stay refused/i);
  });
});

test("a failure that is not the sandbox report leads to no start outside NEXUS's way", { skip }, async () => {
  await installed(["Chrome did not start: no pipe"], async (s) => {
    assert.equal(await s.run(APPROVED), 1);
    assert.equal(s.starts.length, 1);
  });
});

test("nothing is started with administrator rights, from an altered or unreadable folder, or without the user's folders", { skip }, async () => {
  await installed([], async (s) => {
    for (const state of ["elevated", "unknown"] as const) {
      assert.equal(await s.run(APPROVED, { rights: async () => ({ state }) as HostRights }), 1);
    }
    assert.match(s.said.join("\n"), /--rights standard/);
    assert.equal(await s.run(APPROVED, { env: { ...ordinary, LOCALAPPDATA: undefined } }), 1);
    await setSandboxRead(join(s.dir, "..", ".."), VERSION, false, VERSION);
    assert.equal(await s.run(APPROVED), 1);
    await setSandboxRead(join(s.dir, "..", ".."), VERSION, true, VERSION);
    writeFileSync(s.executable, "something else");
    assert.equal(await s.run(APPROVED), 1);
    assert.equal(s.starts.length, 0);
  });
});

test("removing the profile takes approval and names only this version's", { skip }, async () => {
  await installed([], async (s) => {
    assert.equal(await s.run(["unqualify", "--version", VERSION]), 2);
    assert.equal(s.removed.length, 0);
    assert.equal(await s.run(["unqualify", "--version", VERSION, "--approve", VERSION]), 0);
    assert.deepEqual(s.removed, [profileName(s.executable)]);
  });
});

test("the start itself uses NEXUS's own check, the installed version and the environment it is given", { skip, timeout: 120_000 }, async () => {
  const seen: Array<Record<string, string | undefined>> = [];
  const through = (behaviour: Parameters<typeof substituteHost>[0]) => sandboxHost((spec) => { seen.push(spec.env ?? {}); return substituteHost(behaviour)(spec); });
  const product = `Chrome/${VERSION}`;
  await through({ product }).start(process.execPath, VERSION, null);
  assert.equal(seen[0]!.USERNAME, "nexus");
  const env = { SystemRoot: process.env.SystemRoot!, LOCALAPPDATA: process.env.TEMP! };
  await through({ product }).start(process.execPath, VERSION, env);
  assert.equal(seen[1]!.LOCALAPPDATA, env.LOCALAPPDATA);
  assert.equal(seen[1]!.USERNAME, undefined);
  await assert.rejects(through({ product, network: "Not Sandboxed" }).start(process.execPath, VERSION, null), /the browser is not used/);
  await assert.rejects(through({ product: "Chrome/9.9.9.9" }).start(process.execPath, VERSION, null), /installed as/);
});
