// The browser folder's tool (tools/browser.ts): download, installation, update, rollback and removal. Tried against a
// server of this computer with a made-up archive. Nothing is downloaded from anywhere else, no file in the archive is a
// program, and nothing here starts a browser.
import { runAll } from "../../src/cleanup.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectBrowser } from "../../src/browser/select.ts";
import { holdLock } from "../../src/execution/liveness.ts";
import { authenticode, installBrowser, listBrowsers, officialUrl, removeBrowser, rollbackBrowser, runCli, useBrowser, type InstallRequest } from "../../tools/browser.ts";
import { tempDir } from "../../testkit/tmp.ts";
import { makeZip, type Entry } from "../../testkit/zip.ts";
import { site, type Site } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_PATH;
delete process.env.NEXUS_BROWSER_BACKEND;

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const md5 = (data: Buffer): string => createHash("md5").update(data).digest("hex");

const archiveOf = (label: string, more: Entry[] = []): Buffer => makeZip([
  { name: "chrome-win64/" }, { name: "chrome-win64/chrome.exe", data: `not a program ${label}` }, { name: "chrome-win64/chrome.dll", data: `not a library ${label}` }, ...more,
]);

interface Server { web: Site; files: Map<string, Buffer>; url(path: string): string }
async function server(): Promise<Server> {
  const files = new Map<string, Buffer>();
  const web = await site((req, res) => {
    const found = files.get(req.url ?? "");
    if (req.url === "/moved") { res.writeHead(302, { location: "/v1.zip" }); return void res.end(); }
    if (!found) { res.writeHead(404); return void res.end(); }
    res.writeHead(200, { "content-type": "application/zip", "content-length": found.length });
    res.end(found);
  });
  return { web, files, url: (path) => web.origin + path };
}

const request = (store: string, web: Server, version: string, archive: Buffer, more: Partial<InstallRequest> = {}): InstallRequest => {
  web.files.set(`/${version}.zip`, archive);
  return { store, version, platform: "win64", approve: version, pin: { sha256: sha256(archive) }, url: web.url(`/${version}.zip`), inspect: async () => null, ...more };
};

/** A store inside a folder that is also looked at, so that anything written beside the store is seen. */
async function withStore(run: (store: string, web: Server, root: string) => Promise<void>): Promise<void> {
  const t = tempDir("tool-");
  const web = await server();
  try { await run(join(t.dir, "browsers"), web, t.dir); }
  finally { await runAll(() => web.web.close(), () => t.cleanup()); }
}

const leftOvers = (store: string): string[] => (existsSync(join(store, "chrome-for-testing")) ? readdirSync(join(store, "chrome-for-testing")).filter((n) => n.startsWith(".staging")) : []);

test("the official address of an archive is Google's storage, over https", () => {
  assert.equal(officialUrl("159.0.8154.112", "win64"), "https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/win64/chrome-win64.zip");
});

test("nothing is fetched or written without the owner's approval of that version and a checksum agreed beforehand", async () => {
  await withStore(async (store, web, root) => {
    const archive = archiveOf("one");
    for (const [label, change, why] of [
      ["no approval", { approve: undefined }, /approv/],
      ["approval of another version", { approve: "1.2.3.5" }, /approv/],
      ["no checksum", { pin: {} }, /checksum/],
      ["a checksum that is none", { pin: { sha256: "abc" } }, /checksum/],
      ["a version that is none", { version: "../x", approve: "../x" }, /version/],
      ["a platform that is none", { platform: "../../x" as "win64" }, /platform/],
    ] as const) {
      await assert.rejects(installBrowser(request(store, web, "1.2.3.4", archive, change)), why, label);
    }
    assert.deepEqual(web.web.requests, []);
    assert.deepEqual(readdirSync(root), [], "not even the folder is made");
  });
});

test("only Google's storage over https, or a server of this computer, is downloaded from, and a redirect is not followed", async () => {
  await withStore(async (store, web) => {
    const archive = archiveOf("one");
    const fetched: string[] = [];
    const download = async (url: string): Promise<void> => { fetched.push(url); throw new Error("not to be called"); };
    for (const url of ["http://storage.googleapis.com/chrome-for-testing-public/a.zip", "https://storage.googleapis.com.example.invalid/chrome-for-testing-public/a.zip",
      "https://storage.googleapis.com/another-bucket/a.zip", "https://example.invalid/a.zip", "http://192.0.2.1/a.zip", "file:///C:/a.zip",
      "https://storage.googleapis.com/chrome-for-testing-public/../another-bucket/a.zip"]) {
      await assert.rejects(installBrowser(request(store, web, "1.2.3.4", archive, { url, download })), /downloaded only from/, url);
    }
    assert.deepEqual(fetched, []);
    web.files.set("/v1.zip", archive);
    await assert.rejects(installBrowser(request(store, web, "1.2.3.4", archive, { url: web.url("/moved") })), /302/);
    assert.deepEqual(web.web.requests, ["GET /moved"]);
    await assert.rejects(installBrowser(request(store, web, "1.2.3.4", archive, { url: web.url("/absent") })), /404/);
    assert.deepEqual(leftOvers(store), []);
  });
});

test("an archive that matches what was agreed is installed with a record of its files, and is used only when said", async () => {
  await withStore(async (store, web, root) => {
    const archive = archiveOf("one", [{ name: "chrome-win64/locales/en-US.pak", data: "p" }]);
    const record = await installBrowser(request(store, web, "1.2.3.4", archive, { pin: { md5: md5(archive) }, size: archive.length }));
    assert.deepEqual([record.version, record.platform, record.executable, record.source], ["1.2.3.4", "win64", "chrome-win64/chrome.exe", web.url("/1.2.3.4.zip")]);
    assert.deepEqual(record.archive, { size: archive.length, sha256: sha256(archive), md5: md5(archive), pinned: "md5" });
    assert.deepEqual(record.files.map((f) => f.path).sort(), ["chrome-win64/chrome.dll", "chrome-win64/chrome.exe", "chrome-win64/locales/en-US.pak"]);
    const folder = join(store, "chrome-for-testing", "1.2.3.4");
    assert.equal(readFileSync(join(folder, "chrome-win64", "chrome.exe"), "utf8"), "not a program one");
    assert.deepEqual(readdirSync(folder).sort(), ["chrome-win64", "nexus-browser.json"], "the archive is not kept");
    assert.deepEqual(leftOvers(store), []);
    assert.deepEqual(readdirSync(root), ["browsers"], "nothing is written outside NEXUS's browser folder");
    assert.equal(selectBrowser(undefined, () => null, undefined, undefined, store).kind, "none", "installed is not yet in use");

    await useBrowser(store, "1.2.3.4");
    assert.equal(selectBrowser(undefined, () => null, undefined, undefined, store).path, join(folder, "chrome-win64", "chrome.exe"));
    await assert.rejects(installBrowser(request(store, web, "1.2.3.4", archive)), /already installed/);
  });
});

test("an archive that is not what was agreed installs nothing and leaves nothing", async () => {
  await withStore(async (store, web) => {
    const archive = archiveOf("one");
    for (const [label, change, why] of [
      ["another content", { pin: { sha256: "0".repeat(64) } }, /SHA-256/],
      ["another md5", { pin: { md5: "0".repeat(32), sha256: sha256(archive) } }, /MD5/],
      ["another size", { size: archive.length + 1 }, /size/],
    ] as const) {
      await assert.rejects(installBrowser(request(store, web, "1.2.3.4", archive, change)), why, label);
    }
    for (const [label, bad, why] of [
      ["no program in it", makeZip([{ name: "chrome-win64/other.txt", data: "x" }]), /chrome-win64\/chrome\.exe/],
      ["a way out of the folder", archiveOf("two", [{ name: "../escaped", data: "x" }]), /name/],
    ] as const) {
      await assert.rejects(installBrowser(request(store, web, "1.2.3.4", bad)), why, label);
    }
    assert.ok(!existsSync(join(store, "chrome-for-testing", "1.2.3.4")));
    assert.deepEqual(leftOvers(store), []);
    await assert.rejects(useBrowser(store, "1.2.3.4"), /record/);
  });
});

test("the checksum of the first installation is kept, and a version is never installed again from other content", async () => {
  await withStore(async (store, web) => {
    const first = archiveOf("one");
    await installBrowser(request(store, web, "1.2.3.4", first, { pin: { md5: md5(first) } }));
    await removeBrowser(store, "1.2.3.4", "1.2.3.4");
    const other = archiveOf("other"); // agreed by its own MD5, as if the listing now said so
    await assert.rejects(installBrowser(request(store, web, "1.2.3.4", other, { pin: { md5: md5(other) } })), /first time/);
    await installBrowser(request(store, web, "1.2.3.4", first));
  });
});

test("an archive the owner supplies is installed the same way, with no connection at all", async () => {
  await withStore(async (store, web, root) => {
    const archive = archiveOf("supplied");
    const file = join(root, "supplied.zip");
    writeFileSync(file, archive);
    const download = async (): Promise<void> => { throw new Error("nothing is to be downloaded"); };
    const record = await installBrowser({ store, version: "1.2.3.4", platform: "win64", approve: "1.2.3.4", pin: { sha256: sha256(archive) }, archive: file, download, inspect: async () => null, activate: true });
    assert.equal(record.source, file);
    assert.ok(existsSync(file), "the owner's file is left as it was");
    assert.equal((await listBrowsers(store))[0]!.current, true);
    assert.deepEqual(web.web.requests, []);
  });
});

test("update and rollback: a version is used only when it is whole, the previous one is kept, and neither is removed by mistake", async () => {
  await withStore(async (store, web) => {
    for (const version of ["1.2.3.4", "1.2.3.5"]) await installBrowser(request(store, web, version, archiveOf(version)));
    const used = async (): Promise<string[]> => (await listBrowsers(store)).map((b) => `${b.version}${b.current ? " in use" : ""}${b.previous ? " previous" : ""}`);
    await assert.rejects(rollbackBrowser(store), /no previous/);
    await useBrowser(store, "1.2.3.4");
    await useBrowser(store, "1.2.3.5");
    assert.deepEqual(await used(), ["1.2.3.4 previous", "1.2.3.5 in use"]);
    assert.equal(await rollbackBrowser(store), "1.2.3.4");
    assert.deepEqual(await used(), ["1.2.3.4 in use", "1.2.3.5 previous"]);

    writeFileSync(join(store, "chrome-for-testing", "1.2.3.5", "chrome-win64", "chrome.dll"), "altered");
    await assert.rejects(useBrowser(store, "1.2.3.5"), /chrome\.dll/);
    await assert.rejects(rollbackBrowser(store), /chrome\.dll/);
    assert.deepEqual(await used(), ["1.2.3.4 in use", "1.2.3.5 previous"], "the choice is unchanged");

    await assert.rejects(removeBrowser(store, "1.2.3.4", "1.2.3.4"), /in use/);
    await assert.rejects(removeBrowser(store, "1.2.3.5", undefined), /approv/);
    await removeBrowser(store, "1.2.3.5", "1.2.3.5");
    assert.deepEqual(await used(), ["1.2.3.4 in use"]);
    await assert.rejects(rollbackBrowser(store), /no previous/);
    await assert.rejects(useBrowser(store, "1.2.3.5"), /record/);
  });
});

test("an interrupted installation is cleared away by the next, and two cannot run at once", async () => {
  await withStore(async (store, web) => {
    const product = join(store, "chrome-for-testing");
    mkdirSync(join(product, ".staging-interrupted", "unpacked"), { recursive: true });
    writeFileSync(join(product, ".staging-interrupted", "archive.zip"), "half");
    const lock = holdLock(join(store, "install.lock"));
    try {
      await assert.rejects(installBrowser(request(store, web, "1.2.3.4", archiveOf("one"))), /another/);
      assert.ok(existsSync(join(product, ".staging-interrupted")), "what another installation is doing is left alone");
      assert.deepEqual(web.web.requests, []);
    } finally { lock.release(); }
    await installBrowser(request(store, web, "1.2.3.4", archiveOf("one")));
    assert.deepEqual(leftOvers(store), []);
  });
});

test("what Windows says about the signature is recorded, and a signature that does not fit the file refuses it", async () => {
  await withStore(async (store, web) => {
    const record = await installBrowser(request(store, web, "1.2.3.4", archiveOf("one"), { inspect: async () => ({ status: "NotSigned", signer: null }) }));
    assert.deepEqual(record.publisher, { status: "NotSigned", signer: null });
    await assert.rejects(installBrowser(request(store, web, "1.2.3.5", archiveOf("two"), { inspect: async () => ({ status: "HashMismatch", signer: "CN=Someone" }) })), /signature/);
    assert.ok(!existsSync(join(store, "chrome-for-testing", "1.2.3.5")));
  });
});

test("Windows is asked about a file's signature without running it", { skip: process.platform !== "win32" && "Windows only", timeout: 120_000 }, async () => {
  const t = tempDir("sig-");
  try {
    const file = join(t.dir, "made-up.exe");
    writeFileSync(file, "not a program");
    const unsigned = await authenticode(file);
    assert.notEqual(unsigned.status, "Valid");
    assert.notEqual(unsigned.status, "NotChecked", "the question was answered");
    assert.equal(unsigned.signer, null);
    // A program that ships with Windows carries Microsoft's signature; it is looked at, not started.
    const signed = await authenticode(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "notepad.exe"));
    assert.equal(signed.status, "Valid");
    assert.match(signed.signer!, /Microsoft/);
  } finally { t.cleanup(); }
});

test("the command says what it would do and does nothing without approval", async () => {
  await withStore(async (store, _web, root) => {
    let downloads = 0;
    const lines: string[] = [];
    const cli = (...args: string[]) => runCli(args, { store, say: (line) => lines.push(line), download: async () => { downloads++; throw new Error("not in a test"); } });
    const sum = "0".repeat(32);
    for (const args of [["install", "--version", "1.2.3.4", "--md5", sum], ["install", "--version", "1.2.3.4", "--md5", sum, "--approve", "1.2.3.5"]]) {
      lines.length = 0;
      assert.equal(await cli(...args), 2, args.join(" "));
      const said = lines.join("\n");
      assert.match(said, /https:\/\/storage\.googleapis\.com\/chrome-for-testing-public\/1\.2\.3\.4\/(win64|linux64)\/chrome-/);
      assert.match(said, /--approve 1\.2\.3\.4/);
      assert.match(said, /not signed/);
      assert.match(said, /google\.com\/chrome\/terms/);
    }
    assert.equal(await cli("install", "--version", "1.2.3.4", "--approve", "1.2.3.4"), 1, "no checksum");
    assert.match(lines.join("\n"), /checksum/);
    for (const args of [[], ["unknown"], ["install"], ["use"], ["remove", "--version", "1.2.3.4"], ["install", "--version", "1.2.3.4", "--store", "elsewhere"], ["status", "extra"]]) {
      assert.notEqual(await cli(...args), 0, args.join(" "));
    }
    lines.length = 0;
    assert.equal(await cli("status"), 0);
    assert.match(lines.join("\n"), /nothing is installed/i);
    assert.equal(downloads, 0);
    assert.deepEqual(readdirSync(root), []);
  });
});

test("the command installs, uses, lists, rolls back and removes", async () => {
  await withStore(async (store) => {
    const archives: Record<string, Buffer> = { "1.2.3.4": archiveOf("four"), "1.2.3.5": archiveOf("five") };
    const lines: string[] = [];
    const download = async (url: string, to: string): Promise<void> => writeFileSync(to, archives[url.split("/").at(-3)!]!);
    const cli = async (...args: string[]): Promise<string> => {
      lines.length = 0;
      assert.equal(await runCli(args, { store, say: (line) => lines.push(line), download, inspect: async () => null }), 0, `${args.join(" ")}: ${lines.join("\n")}`);
      return lines.join("\n");
    };
    for (const version of ["1.2.3.4", "1.2.3.5"]) await cli("install", "--version", version, "--platform", "win64", "--sha256", sha256(archives[version]!), "--approve", version, "--use");
    assert.match(await cli("status"), /1\.2\.3\.5.*in use[\s\S]*|in use/);
    await cli("rollback");
    assert.match(await cli("status"), /1\.2\.3\.4[^\n]*in use/);
    await cli("use", "--version", "1.2.3.5");
    await cli("remove", "--version", "1.2.3.4", "--approve", "1.2.3.4");
    assert.doesNotMatch(await cli("status"), /1\.2\.3\.4/);
  });
});

// NEXUS-08: on Windows Chrome runs its network service in an app container, which can read the browser's files only when
// the folder says so. Without the entry Chrome runs that service with no sandbox at all.
const SID = "S-1-15-3-1024-2302894289-466761758-1166120688-1039016420-2430351297-4240214049-4028510897-3317428798";
const icacls = (path: string): string => execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [path], { encoding: "utf8", windowsHide: true });
/** The rights of the sandbox entry on a path, as icacls writes them, or null when there is none. */
const entryOn = (path: string): string | null => new RegExp(`${SID}:((?:\\([A-Z]+\\))+)`).exec(icacls(path))?.[1] ?? null;
const WINDOWS_ONLY = process.platform !== "win32" && "Windows only";

test("installing lets Chrome's own sandboxed processes read the version's folder, and only read, and only there", { skip: WINDOWS_ONLY, timeout: 60_000 }, async () => {
  await withStore(async (store, web) => {
    const record = await installBrowser(request(store, web, "1.2.3.4", archiveOf("one", [{ name: "chrome-win64/locales/en-US.pak", data: "p" }])));
    const folder = join(store, "chrome-for-testing", "1.2.3.4");
    assert.equal(record.sandboxRead, SID);
    assert.equal(entryOn(folder), "(OI)(CI)(RX)");
    for (const file of ["chrome-win64/chrome.exe", "chrome-win64/locales/en-US.pak"]) assert.equal(entryOn(join(folder, ...file.split("/"))), "(I)(RX)", file);
    for (const beside of [store, join(store, "chrome-for-testing")]) assert.equal(entryOn(beside), null, beside);
  });
});

test("the sandbox's read entry is taken back and given again only with approval, and status says whether it is there", { skip: WINDOWS_ONLY, timeout: 120_000 }, async () => {
  await withStore(async (store, web) => {
    const lines: string[] = [];
    const cli = async (...args: string[]): Promise<[number, string]> => {
      lines.length = 0;
      return [await runCli(args, { store, say: (line) => lines.push(line) }), lines.join("\n")];
    };
    await installBrowser(request(store, web, "1.2.3.4", archiveOf("one")));
    const folder = join(store, "chrome-for-testing", "1.2.3.4");
    assert.match((await cli("status"))[1], /1\.2\.3\.4[^\n]*sandbox can read it/);
    for (const command of ["revoke", "grant"]) {
      const [code, said] = await cli(command, "--version", "1.2.3.4");
      assert.equal(code, 2, command);
      assert.match(said, /--approve 1\.2\.3\.4/);
      assert.match(said, new RegExp(SID));
    }
    assert.equal(entryOn(folder), "(OI)(CI)(RX)", "nothing changed without approval");
    assert.equal((await cli("revoke", "--version", "1.2.3.4", "--approve", "1.2.3.4"))[0], 0);
    assert.equal(entryOn(folder), null);
    assert.match((await cli("status"))[1], /1\.2\.3\.4[^\n]*sandbox cannot read it/);
    assert.equal((await cli("grant", "--version", "1.2.3.4", "--approve", "1.2.3.4"))[0], 0);
    assert.equal(entryOn(folder), "(OI)(CI)(RX)");
    assert.equal((await cli("grant", "--version", "9.9.9.9", "--approve", "9.9.9.9"))[0], 1, "not installed");
  });
});

test("the plan the owner approves says what entry installing adds", async () => {
  await withStore(async (store) => {
    const lines: string[] = [];
    assert.equal(await runCli(["install", "--version", "1.2.3.4", "--platform", "win64", "--md5", "0".repeat(32)], { store, say: (line) => lines.push(line) }), 2);
    assert.match(lines.join("\n"), /read[\s\S]*lpacChromeInstallFiles/);
  });
});

test("the product never imports the tool: nothing in it can download, install or remove a browser", () => {
  const source = join(import.meta.dirname, "..", "..", "src");
  const files = readdirSync(source, { recursive: true, encoding: "utf8" }).filter((f) => /\.(ts|mts|js)$/.test(f));
  assert.ok(files.length > 30);
  for (const file of files) assert.doesNotMatch(readFileSync(join(source, file), "utf8"), /from\s*["'][./]*\/tools\/|import\s*\(\s*["'][./]*\/tools\//, file);
});
