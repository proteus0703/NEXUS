// What the publication scanner finds (NEXUS-07 §12). Every person, computer, folder and secret here is invented; the
// secrets are put together from pieces so that this file holds none of the shapes it tests for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyExceptions, needlesFrom, scanFile, type MachineFacts } from "../../tools/publication/scan.ts";

const FACTS: MachineFacts = {
  gitIdentities: [
    { name: "Zed Quillfeather", email: "zq.feather@" + "mailhost.dev" },
    { name: "Some Robot", email: "robot@invalid" },
  ],
  userName: "zquill",
  homeDir: "D:\\Homes\\zqhome",
  hostName: "DESKTOP-QUILLBOX",
  privateRoots: ["D:\\Work\\NexusPrivate"],
  osRelease: "10.0.12345",
  cpuModel: "Imaginary 9000 Processor @ 3.00GHz",
  addresses: ["192.0.2.55", "de:ad:be:ef:00:01"],
  denied: ["SKYHOOK"],
};

const needles = needlesFrom(FACTS);
const rules = (text: string, file = "src/a.ts"): string[] => [...new Set(scanFile(file, Buffer.from(text), needles).map((f) => f.rule))].sort();

test("the owner's names, address, account, folder and computer name are found, whatever their case", () => {
  for (const text of ["by Zed Quillfeather", "// ZED wrote this", "quillfeather", "mail zq.feather@" + "mailhost.dev", "user zquill here", "zqhome", "on desktop-quillbox", "QUILLBOX"]) {
    assert.ok(rules(text).includes("person"), text);
  }
});

test("a name inside another word is not a finding, and neither are a synthetic identity or words every computer has", () => {
  for (const text of ["a zedonk", "Some Robot", "robot@invalid", "the desktop application", "a mailhost", "dev server"]) assert.deepEqual(rules(text), [], text);
});

test("an account named like everybody's is not looked for", () => {
  const generic = needlesFrom({ ...FACTS, gitIdentities: [], userName: "Administrator", homeDir: "D:\\Homes\\user", hostName: "localhost", privateRoots: [] });
  assert.deepEqual(scanFile("src/a.ts", Buffer.from("the administrator and the user of localhost"), generic), []);
});

test("a folder of the private repository is found in every spelling", () => {
  for (const text of [
    "D:\\Work\\NexusPrivate\\x", "d:/work/nexusprivate", '"D:\\\\Work\\\\NexusPrivate\\\\var"', "file:///D:/Work/NexusPrivate/y.js:3",
    "/mnt/d/Work/NexusPrivate/x", "/d/Work/NexusPrivate/x",
  ]) assert.ok(rules(text).includes("private-path"), text);
  assert.deepEqual(rules("D:\\Work\\NexusPublic and C:\\synthetic\\NexusPrivate"), []);
});

test("another person's profile folder is a finding; a documented placeholder is not", () => {
  const at = (user: string): string => ["C:", "Users", user, "x"].join("\\");
  assert.ok(rules(at("jsmith")).includes("profile-path"));
  assert.ok(rules(["", "home", "jsmith", ".config"].join("/")).includes("profile-path"));
  for (const user of ["someone", "owner", "example", "<name>", "%USERNAME%"]) assert.deepEqual(rules(at(user)), [], user);
});

test("facts about the computer and the owner's own words are found", () => {
  for (const text of ["Windows 10.0.12345", "Imaginary 9000 Processor @ 3.00GHz", "host 192.0.2.55", "DE:AD:BE:EF:00:01", "the skyhook machine", "skyhookAccount2"]) {
    assert.ok(rules(text).some((r) => r === "machine" || r === "denied-word"), text);
  }
});

test("credential shapes are findings", () => {
  const key = (head: string, body = "0123456789abcdefghijklmnopqrstuvwxyz"): string => head + body;
  const cases: Array<[string, string]> = [
    ["secret.private-key", ["-----BEGIN ", "RSA PRIVATE ", "KEY-----"].join("")],
    ["secret.token", key("ghp" + "_")],
    ["secret.token", key("github" + "_pat_")],
    ["secret.token", key("sk" + "-ant-")],
    ["secret.token", key("AK" + "IA", "ABCDEFGHIJKLMNOP")],
    ["secret.token", key("AI" + "za", "0123456789abcdefghijklmnopqrstuvwxy")],
    ["secret.token", key("xo" + "xb-")],
    ["secret.jwt", ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NSJ9", "c2lnbmF0dXJlc2lnbmF0dXJl"].join(".")],
    ["secret.bearer", "Authorization: Bear" + "er abcdefghijklmnop1234"],
    ["secret.url", "postgres:" + "//admin:pa55word@db.example.com/x"],
    ["secret.assignment", "const pass" + 'word = "correct-horse-battery";'],
    ["secret.assignment", '{ "api_' + 'key": "abcd1234efgh5678" }'],
  ];
  for (const [rule, text] of cases) assert.ok(rules(text).includes(rule), `${rule}: ${text.slice(0, 12)}`);
});

test("ordinary code about secrets is not a finding", () => {
  for (const text of [
    "const password = form.password.value;", "token: string;", "if (token === undefined) return;", "const secret = `${prefix}-x`;",
    "see https://example.com/docs and http://127.0.0.1:4780/#key=...", "@types/node", "import { a } from \"./b.ts\";",
  ]) assert.deepEqual(rules(text), [], text);
});

test("an e-mail address is a finding unless its domain is one kept for examples", () => {
  assert.ok(rules("write to jane@" + "company.org.au").includes("email"));
  for (const text of ["a@example.com", "b@example.org", "c@models.test", "d@host.invalid", "e@db.internal", "f@x.localhost"]) assert.deepEqual(rules(text), [], text);
});

test("files that cannot be read as text, and kinds that hold records or pictures, are findings", () => {
  assert.deepEqual(rules("PNG\u0000\u0001", "src/a.ts"), ["binary"]);
  for (const file of ["var/nexus.db", "shot.png", "a.log", "b.sqlite3", "key.pem", ".env", "c.zip", "d.exe"]) assert.ok(rules("x", file).includes("file-kind"), file);
  assert.deepEqual(rules("x", "test/fixtures/a.jsonl"), []);
});

test("a finding says where and what kind, never the text itself", () => {
  const found = scanFile("docs/a.md", Buffer.from("line one\nby Zed Quillfeather\n"), needles);
  assert.equal(found[0]?.file, "docs/a.md");
  assert.equal(found[0]?.line, 2);
  assert.match(found[0]?.sha256 ?? "", /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(found), /zed|quill/i);
});

test("a reviewed exception covers one text in one file under one rule, and an unused one is reported", () => {
  const found = scanFile("test/a.ts", Buffer.from("x@" + "company.org\ny@" + "company.org"), needles);
  assert.equal(found.length, 2);
  const [first] = found;
  const reviewed = { file: "test/a.ts", rule: "email", sha256: first!.sha256, why: "invented" };
  const stale = { file: "test/b.ts", rule: "email", sha256: first!.sha256, why: "gone" };
  const after = applyExceptions(found, [reviewed, stale]);
  assert.equal(after.findings.length, 1);
  assert.deepEqual(after.unused, [stale]);
  assert.equal(applyExceptions(found, [{ ...reviewed, rule: "person" }]).findings.length, 2);
});

test("hostile text is scanned in bounded time", { timeout: 60_000 }, () => {
  for (const text of ["a".repeat(300_000), "a@".repeat(100_000), "eyJ-".repeat(100_000), "password=".repeat(40_000), "\\".repeat(300_000), "://".repeat(100_000), "a.".repeat(150_000)]) {
    scanFile("src/a.ts", Buffer.from(text), needles);
  }
});
