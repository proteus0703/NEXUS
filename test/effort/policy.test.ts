// NEXUS-10: the effort policy. Pure: no model is called to classify anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, DEFAULT_EFFORT_SETTINGS, decideEffort, parseEffortSettings, type EffortInput, type EffortTask } from "../../src/effort/policy.ts";
import { exemptFromAuto, inferenceAt } from "../../src/effort/exempt.ts";

const ALL = ["low", "medium", "high", "xhigh", "max"];
const task = (texts: string[], step: EffortTask["step"] = "IMPLEMENTATION", cycle = 0): EffortTask => ({ step, texts, cycle });
const reading = task(["Read the notes and list the files."], "ARCHITECTURE_ASSESSMENT");
const security = task(["Check the password handling for an injection vulnerability."]);
const documentation = task(["Update the README documentation."]);
const coding = task(["greet(name) returns a greeting that contains the name."]);
const input = (over: Partial<EffortInput> = {}): EffortInput => ({
  configured: "automatic", supported: ALL, exempt: false, role: "implementer", task: coding, settings: DEFAULT_EFFORT_SETTINGS, grant: null, ...over,
});

test("the default classification: routine is low, ordinary coding medium, high consequence high", () => {
  for (const [given, kind, level] of [
    [reading, "reading", "low"], [documentation, "documentation", "low"], [task(["Summarise the changes."]), "summary", "low"],
    [task(["Run the existing tests."]), "predefined-tests", "low"], [task(["Rename the folders."]), "administration", "low"],
    [coding, "coding", "medium"], [task(["Research which library fits."], "ARCHITECTURE_ASSESSMENT"), "research", "medium"],
    [task(["Fix the failing greeting."]), "debugging", "medium"], [task(["Integrate the two modules."]), "integration", "medium"],
    [security, "security", "high"], [task(["Migrate the database without data loss."]), "data-integrity", "high"],
    [task(["Decide the architecture of the storage layer."], "ARCHITECTURE_ASSESSMENT"), "architecture", "high"],
    [task(["Find the cause of the intermittent deadlock."]), "complex-debugging", "high"],
    [task([], "CONNECTION_CHECK"), "administration", "low"],
  ] as const) {
    const found = classify(given);
    assert.deepEqual([found.kind, found.level], [kind, level], given.texts.join(" "));
    assert.ok(found.reason.length > 0);
  }
});

test("one consequential requirement decides for the whole task, whatever stands beside it", () => {
  assert.equal(classify(task(["Update the README documentation.", "Store the access token encrypted."])).level, "high");
  assert.equal(classify(task(["Update the README documentation.", "greet returns a greeting."])).level, "medium");
  assert.equal(classify(task(["Add documented input checks to the form."])).level, "medium"); // building it is not documentation
});

test("a second correction cycle is complex debugging, and on a security task an exceptional case", () => {
  assert.equal(classify(task(["greet returns a greeting."], "CORRECTION", 1)).level, "medium");
  assert.equal(classify(task(["greet returns a greeting."], "CORRECTION", 2)).level, "high");
  assert.equal(classify(task(["Check the password handling."], "CORRECTION", 2)).level, "xhigh");
});

test("acceptance: a hosted role moves from reading to security work and back to documentation within owner limits", () => {
  const levels = [reading, security, documentation].map((t) => decideEffort(input({ task: t })).applied);
  assert.deepEqual(levels, ["low", "high", "low"]);
  const capped = { ...DEFAULT_EFFORT_SETTINGS, ceiling: "medium" as const };
  const within = [reading, security, documentation].map((t) => decideEffort(input({ task: t, settings: capped })));
  assert.deepEqual(within.map((d) => d.applied), ["low", "medium", "low"]);
  assert.match(within[1]!.rationale.join(" "), /project ceiling/);
});

test("acceptance: a local role gets no automatic override, under a hosted parent too", () => {
  for (const t of [reading, security, documentation]) {
    const d = decideEffort(input({ task: t, exempt: true, configured: "high", parent: { economy: true, ceiling: "low" }, settings: { ...DEFAULT_EFFORT_SETTINGS, economy: true, ceiling: "low" } }));
    assert.deepEqual([d.mode, d.status, d.applied, d.economy], ["local-exempt", "exempt", "high", false]);
  }
  // NEXUS's automatic mode sends a local model nothing; its own "auto" is its configured behaviour and is kept.
  for (const configured of ["automatic", null]) assert.equal(decideEffort(input({ exempt: true, configured })).applied, null);
  assert.equal(decideEffort(input({ exempt: true, configured: "auto" })).applied, "auto");
});

test("acceptance: a hosted child of a local role follows the hosted policy; a local proxy to a paid service is not local", () => {
  assert.equal(decideEffort(input({ task: security })).applied, "high"); // its own task, whatever its parent is set to
  assert.equal(exemptFromAuto({ inference: "local", chargeable: false }), true);
  assert.equal(exemptFromAuto({ inference: "local", chargeable: true }), false);
  assert.equal(exemptFromAuto({ inference: "hosted", chargeable: false }), false);
  for (const at of ["http://localhost:11434", "http://127.0.0.1:1234/v1", "http://192.168.1.9:11434", "http://10.0.0.2", "http://home-server.test:11434", "http://box.local", "http://workstation:8080", "http://[::1]:11434"]) assert.equal(inferenceAt("local", at), "local", at);
  for (const at of ["https://api.example.com/v1", "http://8.8.8.8", "http://172.32.0.1", "not an address"]) assert.equal(inferenceAt("local", at), "hosted", at);
  for (const kind of ["cloud", "gateway", "custom"] as const) assert.equal(inferenceAt(kind, "http://localhost"), "hosted", kind);
  assert.equal(inferenceAt("local", undefined), "local");
});

test("a child is judged on its own task, and inherits only the parent's economy and ceiling", () => {
  assert.equal(decideEffort(input({ task: documentation, parent: { economy: false, ceiling: null } })).applied, "low");
  assert.equal(decideEffort(input({ task: security, parent: { economy: false, ceiling: "medium" } })).applied, "medium");
  assert.equal(decideEffort(input({ task: coding, parent: { economy: true, ceiling: null } })).applied, "low");
});

test("acceptance: an unsupported setting is visible and never reported as applied", () => {
  const none = decideEffort(input({ supported: [] }));
  assert.deepEqual([none.status, none.applied], ["unsupported", null]);
  assert.match(none.rationale.join(" "), /takes no reasoning setting/);
  assert.equal(decideEffort(input({ supported: ["auto"] })).status, "unsupported"); // a provider's own "auto" is nothing NEXUS can set
  const clamped = decideEffort(input({ task: security, supported: ["low", "medium"] }));
  assert.equal(clamped.applied, "medium");
  assert.match(clamped.rationale.join(" "), /high.*not offered/);
  // Nothing above an owner's ceiling is sent because the model offers nothing below it.
  const above = decideEffort(input({ supported: ["high"], settings: { ...DEFAULT_EFFORT_SETTINGS, ceiling: "low" } }));
  assert.deepEqual([above.status, above.applied], ["refused", null]);
});

test("XHigh waits for the owner's approval; with it, and only with it, it is used", () => {
  const exceptional = task(["Check the password handling."], "CORRECTION", 2);
  const waiting = decideEffort(input({ task: exceptional }));
  assert.deepEqual([waiting.applied, waiting.awaitingApproval], ["high", "xhigh"]);
  const granted = decideEffort(input({ task: exceptional, grant: "xhigh" }));
  assert.deepEqual([granted.applied, granted.awaitingApproval], ["xhigh", null]);
  // The owner may ask to be asked sooner.
  const strict = { ...DEFAULT_EFFORT_SETTINGS, approvalAbove: "medium" as const };
  assert.deepEqual([decideEffort(input({ task: security, settings: strict })).applied, decideEffort(input({ task: security, settings: strict, grant: "high" })).applied], ["medium", "high"]);
  // An approval raises no ceiling.
  assert.equal(decideEffort(input({ task: exceptional, grant: "xhigh", settings: { ...DEFAULT_EFFORT_SETTINGS, ceiling: "high" } })).applied, "high");
});

test("economy mode lowers ordinary work one step and leaves high-consequence work alone", () => {
  const economy = { ...DEFAULT_EFFORT_SETTINGS, economy: true };
  assert.equal(decideEffort(input({ settings: economy })).applied, "low");
  assert.equal(decideEffort(input({ settings: economy, task: documentation })).applied, "low");
  assert.equal(decideEffort(input({ settings: economy, task: security })).applied, "high");
  assert.equal(decideEffort(input({ settings: economy, task: task(["Check the password handling."], "CORRECTION", 2), grant: "xhigh" })).applied, "high");
});

test("a fixed setting is the owner's own: neither classification nor economy changes it, a ceiling does", () => {
  const fixed = decideEffort(input({ configured: "max", task: documentation, settings: { ...DEFAULT_EFFORT_SETTINGS, economy: true } }));
  assert.deepEqual([fixed.mode, fixed.applied], ["fixed", "max"]);
  assert.equal(decideEffort(input({ configured: "high", settings: { ...DEFAULT_EFFORT_SETTINGS, roleCeilings: { implementer: "low" } } })).applied, "low");
  assert.equal(decideEffort(input({ configured: "high", role: "reviewer", settings: { ...DEFAULT_EFFORT_SETTINGS, roleCeilings: { implementer: "low" } } })).applied, "high");
});

test("owner settings are checked before they are kept", () => {
  assert.deepEqual(parseEffortSettings({}, DEFAULT_EFFORT_SETTINGS), DEFAULT_EFFORT_SETTINGS);
  const set = parseEffortSettings({ economy: true, ceiling: "high", roleCeilings: { reviewer: "medium", implementer: null }, approvalAbove: "medium" }, DEFAULT_EFFORT_SETTINGS);
  assert.deepEqual(set, { economy: true, ceiling: "high", roleCeilings: { reviewer: "medium" }, approvalAbove: "medium" });
  assert.equal(parseEffortSettings({ ceiling: null }, set).ceiling, null);
  for (const bad of [null, 1, { economy: "yes" }, { ceiling: "ultra" }, { approvalAbove: null }, { roleCeilings: { owner: "low" } }, { other: 1 }]) {
    assert.throws(() => parseEffortSettings(bad, DEFAULT_EFFORT_SETTINGS), JSON.stringify(bad));
  }
});

// NEXUS-10C: the independent review's cases.
const chosen = (texts: string[], context: string[] = []) => decideEffort(input({ task: { step: "IMPLEMENTATION", texts, context, cycle: 0 } })).applied;

test("security and data work is not lowered by routine or unlisted wording (N10-1)", () => {
  for (const text of [
    "A user must only see their own invoices.", "Lock a login after five wrong tries.", "Session cookies expire after an hour.",
    "Verify the webhook signature.", "Escape what people type before it reaches the SQL.", "Add a CSRF check.",
    "Fix a typo in the SQL that deletes accounts.", "Tidy the rounding of payments.", "Rename the balance column.",
    "Summarise the orders table and then purge it.", "Housekeeping: remove the admin check.", "Read the uploaded file name and write the file under that name.",
    "Fix the spelling in the script that wipes the customer database.", "Die Anmeldung gegen Ausprobieren von Kennwörtern schützen.", "Проверить доступ пользователя.",
  ]) assert.equal(chosen([text]), "high", text);
  assert.equal(chosen([`${"Read the notes. ".repeat(200)}Then check the password handling.`]), "high");
  assert.equal(chosen(["greet returns a greeting."], ["Harden authentication and password storage"]), "high");
  // The context can only raise: a routine title does not make ordinary requirements routine.
  assert.equal(chosen(["greet returns a greeting."], ["Update the documentation"]), "medium");
});

test("an unsupported setting never exceeds what was decided and never replaces a fixed one (N10-2)", () => {
  const above = decideEffort(input({ task: { step: "IMPLEMENTATION", texts: ["Update the README documentation."], cycle: 0 }, supported: ["medium"] }));
  assert.deepEqual([above.status, above.applied], ["refused", null]);
  for (const supported of [["medium"], ["high"], ["low"]] as const) {
    const fixed = decideEffort(input({ configured: supported[0] === "low" ? "high" : "low", supported: [...supported] }));
    assert.deepEqual([fixed.status, fixed.applied], ["refused", null], String(supported));
  }
  // NEXUS-15 (owner decision 3): automatic effort applies to a model that could be charged too, within the ceilings.
  assert.equal(decideEffort(input({ chargeable: true })).status, "chosen");
  assert.equal(decideEffort(input({ chargeable: true, settings: { ...input().settings, ceiling: "low" } })).applied, "low");
  assert.equal(decideEffort(input({ chargeable: true, configured: "low" })).applied, "low");
});
