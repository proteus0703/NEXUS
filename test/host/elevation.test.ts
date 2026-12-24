// Whether NEXUS itself has administrator rights (NEXUS-07, R14), with invented answers except where it says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectHostRights, hostRights, knownHostRights, parseAdministrators, parseGroups, parsePowers, rightsRefusal, rightsSentence, rightsSetupItem, rightsStartupLines, standardRightsRequired, type HostRights } from "../../src/host/elevation.ts";

const label = (name: string, rid: number): string => `"BUILTIN\\Users","Alias","S-1-5-32-545","Enabled group"\r\n"${name}","Label","S-1-16-${rid}",""\r\n`;
const answers = (elevated: boolean, integrity: string) => async () => ({ elevated, integrity });
const windows = (probe: () => Promise<{ elevated: boolean; integrity: string }>): Promise<HostRights> => detectHostRights({ platform: "win32", probe });

test("the integrity level is read from the label's number, whatever language names it", () => {
  assert.deepEqual(parseGroups(label("Mandatory Label\\High Mandatory Level", 12288)), { elevated: true, integrity: "high" });
  assert.deepEqual(parseGroups(label("Verbindliche Beschriftung\\Hohe Verbindlichkeitsstufe", 12288)), { elevated: true, integrity: "high" });
  assert.deepEqual(parseGroups(label("Mandatory Label\\System Mandatory Level", 16384)), { elevated: true, integrity: "system" });
  assert.deepEqual(parseGroups(label("Mandatory Label\\Medium Mandatory Level", 8192)), { elevated: false, integrity: "medium" });
  assert.deepEqual(parseGroups(label("Mandatory Label\\Medium Plus Mandatory Level", 8448)), { elevated: false, integrity: "medium" });
  assert.deepEqual(parseGroups(label("Mandatory Label\\Low Mandatory Level", 4096)), { elevated: false, integrity: "low" });
  assert.throws(() => parseGroups(""), /integrity/);
  assert.throws(() => parseGroups(label("a", 8192) + label("b", 12288)), /integrity/);
});

test("an elevated process is reported as elevated, and nothing that points to it is played down", async () => {
  assert.deepEqual(await windows(answers(true, "high")), { state: "elevated", integrity: "high" });
  assert.deepEqual(await windows(answers(false, "medium")), { state: "not-elevated", integrity: "medium" });
  // What probeHost (isolation/jobhost.ts) may say: either sign is enough.
  assert.equal((await windows(answers(false, "high"))).state, "elevated");
  assert.equal((await windows(answers(true, "medium"))).state, "elevated");
});

test("a check that fails or answers nonsense says unknown, never that all is well", async () => {
  for (const probe of [
    async () => { throw new Error("no such program at C:\\Users\\zquill\\x"); },
    answers(false, "purple"),
    async () => ({ elevated: "no" as unknown as boolean, integrity: "medium" }),
  ]) {
    const r = await windows(probe);
    assert.equal(r.state, "unknown");
    assert.equal(r.integrity, null);
    assert.ok(r.reason && !/zquill/.test(r.reason), r.reason);
  }
});

test("where there are no integrity levels, the user id says it", async () => {
  const probe = async (): Promise<never> => { throw new Error("must not be asked"); };
  assert.equal((await detectHostRights({ platform: "linux", uid: () => 0, probe })).state, "elevated");
  assert.equal((await detectHostRights({ platform: "linux", uid: () => 1000, probe })).state, "not-elevated");
  assert.equal((await detectHostRights({ platform: "linux", uid: () => undefined, probe })).state, "unknown");
});

test("the check on this computer answers, is made once, and is kept", async () => {
  assert.equal(knownHostRights(), undefined, "nothing is claimed before it was looked at");
  const [first, again] = await Promise.all([hostRights(), hostRights()]);
  assert.equal(first, again);
  assert.equal(knownHostRights(), first);
  assert.notEqual(first.state, "unknown", first.reason);
});

test("the setup item and the start-up lines say which rights NEXUS has", () => {
  const elevated: HostRights = { state: "elevated", integrity: "high" };
  const plain: HostRights = { state: "not-elevated", integrity: "medium" };
  const unknown: HostRights = { state: "unknown", integrity: null, reason: "the check could not be run" };

  const item = rightsSetupItem(elevated);
  assert.deepEqual([item.label, item.state], ["Running without administrator rights", "unavailable"]);
  assert.match(item.detail, /NEXUS is running with administrator rights \(integrity level high\)/);
  assert.match(item.detail, /git, the browser it drives and any agent program not held by a restricting backend/);
  assert.match(item.action!, /NEXUS changes neither/);
  assert.deepEqual([rightsSetupItem(plain).state, rightsSetupItem(plain).action], ["ready", undefined]);
  assert.equal(rightsSetupItem(unknown).state, "unverified");
  assert.match(rightsSetupItem(unknown).detail, /could not be determined: the check could not be run/);

  assert.match(rightsStartupLines(elevated)[0]!, /^WARNING: {9}NEXUS is running with administrator rights \(integrity level high\)\.$/);
  assert.ok(rightsStartupLines(elevated).slice(1).every((l) => l.startsWith(" ".repeat(17))), "continued under the text");
  assert.deepEqual(rightsStartupLines(plain), ["Rights:          no administrator rights (integrity level medium)."]);
  assert.match(rightsStartupLines(unknown)[0]!, /^WARNING: {9}whether NEXUS has administrator rights could not be determined/);

  assert.match(rightsSentence(elevated), /was running with administrator rights \(integrity level high\)/);
  assert.match(rightsSentence(plain), /was running without administrator rights \(integrity level medium\)/);
  assert.match(rightsSentence(undefined), /was not determined/);
  assert.match(rightsSentence(unknown), /was not determined/);
});

// ---- NEXUS-08: more than the integrity level is looked at, and non-elevation can be required --------------------------

const csv = (...rows: string[][]): string => rows.map((r) => r.map((f) => `"${f}"`).join(",")).join("\r\n") + "\r\n";
const everyone = ["Jeder", "Bekannte Gruppe", "S-1-1-0", "Verbindliche Gruppe, Standardmäßig aktiviert, Aktivierte Gruppe"];
const admins = (attributes: string): string[] => ["VORDEFINIERT\\Administratoren", "Alias", "S-1-5-32-544", attributes];

test("whether the Administrators group is usable is read in any language", () => {
  assert.equal(parseAdministrators(csv(everyone, admins(`${everyone[3]}, Gruppenbesitzer`))), "enabled");
  assert.equal(parseAdministrators(csv(everyone, admins(everyone[3]!))), "enabled");
  assert.equal(parseAdministrators(csv(everyone, admins("Gruppe wird nur zur Verweigerung verwendet"))), "deny-only");
  assert.equal(parseAdministrators(csv(everyone, ["Users", "Alias", "S-1-5-32-545", everyone[3]!])), "absent");
  assert.throws(() => parseAdministrators(csv(admins("x"))), /could not be read/, "nothing to compare with");
});

test("privileges an ordinary user does not hold are named; an ordinary user's own are not", () => {
  const row = (name: string): string[] => [name, "whatever", "Disabled"];
  assert.deepEqual(parsePowers(csv(...["SeChangeNotifyPrivilege", "SeShutdownPrivilege", "SeUndockPrivilege", "SeIncreaseWorkingSetPrivilege", "SeTimeZonePrivilege"].map(row))), []);
  assert.deepEqual(parsePowers(csv(row("SeChangeNotifyPrivilege"), row("SeDebugPrivilege"), row("SeImpersonatePrivilege"))), ["SeDebugPrivilege", "SeImpersonatePrivilege"]);
  assert.deepEqual(parsePowers(`${label("Mandatory Label\\Medium Mandatory Level", 8192)}${csv(row("SeBackupPrivilege"))}`), ["SeBackupPrivilege"]);
});

test("a medium integrity level does not hide an enabled Administrators group or an administrator's privileges", async () => {
  const seen = (more: object) => windows(async () => ({ elevated: false, integrity: "medium", ...more }));
  assert.equal((await seen({ administrators: "enabled", powers: [] })).state, "elevated");
  assert.equal((await seen({ administrators: "deny-only", powers: ["SeDebugPrivilege"] })).state, "elevated");
  assert.deepEqual(await seen({ administrators: "deny-only", powers: [] }), { state: "not-elevated", integrity: "medium", administrators: "deny-only", powers: [] });
  assert.equal((await seen({ administrators: "perhaps", powers: [] })).state, "unknown");
  assert.equal((await seen({ administrators: "absent", powers: "none" })).state, "unknown");
});

test("requiring non-elevation refuses everything but a plain answer that there is none", () => {
  assert.equal(standardRightsRequired({}), false);
  assert.equal(standardRightsRequired({ NEXUS_REQUIRE_STANDARD_RIGHTS: "" }), false);
  // A misspelt value counts as demanded, not as off.
  for (const value of ["1", "yes", "0", "flase"]) assert.equal(standardRightsRequired({ NEXUS_REQUIRE_STANDARD_RIGHTS: value }), true, value);
  assert.equal(rightsRefusal({ state: "not-elevated", integrity: "medium" }), null);
  assert.match(rightsRefusal({ state: "elevated", integrity: "high" })!, /administrator rights.*not started/s);
  assert.match(rightsRefusal({ state: "unknown", integrity: null, reason: "the check could not be run" })!, /could not be determined.*not started/s);
});

test("what non-elevated does not mean is said where it is called ready", () => {
  const item = rightsSetupItem({ state: "not-elevated", integrity: "medium", administrators: "deny-only", powers: [] });
  assert.equal(item.state, "ready");
  assert.match(item.detail, /still your own account/);
  assert.match(rightsSetupItem({ state: "elevated", integrity: "high" }).action!, /npm start/);
});

test("on this computer the look also says what the Administrators group is", { skip: process.platform === "win32" ? false : "Windows only" }, async () => {
  const r = await detectHostRights();
  assert.ok(r.administrators !== undefined && r.powers !== undefined, r.reason);
  assert.equal(r.state === "not-elevated", r.administrators !== "enabled" && r.powers!.length === 0 && r.integrity !== "high" && r.integrity !== "system");
});
