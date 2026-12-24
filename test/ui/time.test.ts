// NEXUS-06, Stream G item C. The owner saw conversation times and Engineering Control times one hour apart: the first
// were drawn in the computer's zone, the second were the stored UTC text cut up. Every time on screen now goes through one
// zone-aware formatter; the record stays in UTC. These tests use fixed zones, so they do not depend on this computer's.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { installFakeDom, byTag, byClass, textOf } from "../../testkit/fakedom.ts";
import { clock, effectiveTimeZone, setTimeZone, stamp, timeTag, zoneName, zoneNote } from "../../ui/public/dom.js";
import { activityLine, formatTime } from "../../ui/public/view.js";
import { recordRows } from "../../ui/public/execution.js";
import { exportConversation } from "../../ui/public/export.js";
import { conversationFor } from "../../ui/public/conversation.js";
import { controlData, renderControl, renderThread } from "../../ui/public/normal.js";
import { renderExpert } from "../../ui/public/expert.js";
import { buildAssignmentModel, buildOverview } from "../../src/ui/readmodel.ts";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, scratchDir } from "./harness.ts";

installFakeDom();

let env: DemoEnv;
let dir: string;
before(async () => { dir = scratchDir(); env = await createDemoEnv({ dir, delayMs: 0 }); });
after(async () => {
  setTimeZone("local");
  env.close();
  rmSync(dir, { recursive: true, force: true });
  await cleanupScratch();
});

const AT = "2026-12-19T10:00:03.123Z";

test("a recorded UTC time is shown in the chosen zone, across day and daylight-saving boundaries", () => {
  for (const [zone, shown] of [["Europe/Paris", "2026-12-19 11:00:03"], ["America/New_York", "2026-12-19 05:00:03"], ["Asia/Kolkata", "2026-12-19 15:30:03"], ["UTC", "2026-12-19 10:00:03"]] as const) {
    setTimeZone(zone);
    assert.equal(effectiveTimeZone(), zone);
    assert.equal(stamp(AT), shown, zone);
    assert.equal(clock(AT), shown.slice(11, 16), zone);
  }
  setTimeZone("Europe/Paris");
  assert.equal(stamp("2026-12-19T23:30:00.000Z"), "2026-12-20 00:30:00");
  assert.equal(stamp("2026-07-01T10:00:00.000Z"), "2026-07-01 12:00:00", "summer time");
  assert.equal(stamp(null), "");
  assert.equal(stamp("not a time"), "not a time", "what cannot be read is shown as recorded, not invented");
});

test("the zone is named by its offset at that instant", () => {
  setTimeZone("Europe/Paris");
  assert.equal(zoneName(AT), "UTC+01:00");
  assert.equal(zoneName("2026-07-01T10:00:00.000Z"), "UTC+02:00");
  setTimeZone("Asia/Kolkata");
  assert.equal(zoneName(AT), "UTC+05:30");
  setTimeZone("America/New_York");
  assert.equal(zoneName(AT), "UTC-05:00");
  setTimeZone("UTC");
  assert.equal(zoneName(AT), "UTC");
  setTimeZone("Europe/Paris");
  assert.match(zoneNote(AT), /Europe\/Paris \(UTC\+01:00\)/);
  assert.match(zoneNote(AT), /kept in UTC/);
});

test("no preference, or one the computer does not know, means this computer's own zone", () => {
  const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const preference of ["local", "", undefined, "Mars/Olympus_Mons", 7]) {
    setTimeZone("Asia/Kolkata");
    setTimeZone(preference as string);
    assert.equal(effectiveTimeZone(), own, String(preference));
  }
});

test("a conversation's time and its hover text follow the chosen zone and keep the recorded UTC", () => {
  setTimeZone("Europe/Paris");
  const tag = timeTag(AT) as unknown as { textContent: string; title: string };
  assert.equal(tag.textContent, "11:00");
  assert.match(tag.title, /2026-12-19 11:00:03 UTC\+01:00/);
  assert.match(tag.title, /recorded 2026-12-19 10:00:03 UTC/);
});

test("the pure views take the formatter they are given and otherwise stay in UTC, as recorded", () => {
  setTimeZone("Asia/Kolkata");
  const item = { at: AT, source: "decision" as const, text: "Decision accepted" };
  assert.equal(activityLine(item), "10:00:03  [decision] Decision accepted");
  assert.equal(activityLine(item, stamp), "15:30:03  [decision] Decision accepted");
  const record = { id: "x", projectId: "p", assignmentId: "a", runId: "r", role: null, kind: "process", summary: "s", outcome: "done", startedAt: AT, endedAt: null, pid: null };
  assert.equal(recordRows([record])[0]!.when, "10:00:03");
  assert.equal(recordRows([record], stamp)[0]!.when, "15:30:03");
  const items = [{ key: "k", at: AT, type: "agent" as const, from: "architect" as const, title: "Architect", text: "hello" }];
  const input = { projectName: "p", assignmentTitle: "a", role: "architect" as const, items: items as never, format: "txt" as const };
  assert.match(exportConversation(input).text, /2026-12-19 10:00:03 UTC, /);
  assert.match(exportConversation({ ...input, when: (iso: string) => `${stamp(iso)} ${zoneName(iso)}` }).text, /2026-12-19 15:30:03 UTC\+05:30, /);
});

test("in NORMAL and EXPERT, the conversation and Engineering Control show the same instant the same way", () => {
  setTimeZone("Asia/Kolkata");
  const context = { engine: env.engine, db: env.db, inFlight: new Set<string>(), confirmable: () => true };
  const m = buildAssignmentModel(context, "DEMO-1", "A-2")!;
  const ui = { openDetails: new Set<string>(), exclusive: false, decide: () => {}, open: () => {} };
  const control = renderControl(controlData(m, buildOverview(context)), ui);
  const thread = renderThread(conversationFor("architect", m, []), { label: "", tone: "idle", busy: false }, "");
  const expert = (["architect", "implementer", "reviewer", "control"] as const).flatMap((name) => renderExpert(name, m, ui));

  const conversationClocks = new Set(byTag(thread, "time").map((t) => t.textContent));
  const activityClocks = byTag(control.body, "time").map((t) => t.textContent);
  assert.ok(activityClocks.length > 3);
  assert.ok(activityClocks.some((c) => conversationClocks.has(c)), "the two panels agree on a shared instant");

  const shown = `${textOf(control.body)} ${textOf(expert)} ${byTag(control.body, "time").map((t) => (t as unknown as { title: string }).title).join(" ")}`;
  const instants = [m.panels.control.assignment.updatedAt, m.panels.control.snapshot.frozenAt, ...m.panels.control.decisions.map((d) => d.at), ...m.panels.control.activity.map((a) => a.at)];
  assert.ok(instants.length > 4);
  for (const iso of instants) {
    assert.ok(!shown.includes(formatTime(iso)), `${iso} is shown as stored UTC text somewhere`);
    assert.ok(!textOf(expert).includes(formatTime(iso).slice(11)), `the UTC clock of ${iso} is shown in EXPERT`);
  }
  assert.ok(textOf(expert).includes(stamp(m.panels.control.assignment.updatedAt)));
});

test("technical views name the zone their times are in", () => {
  setTimeZone("Europe/Paris");
  const context = { engine: env.engine, db: env.db, inFlight: new Set<string>(), confirmable: () => true };
  const m = buildAssignmentModel(context, "DEMO-1", "A-2")!;
  const ui = { openDetails: new Set<string>(), exclusive: false, decide: () => {}, open: () => {} };
  for (const name of ["architect", "implementer", "reviewer", "control"] as const) {
    assert.ok(byClass(renderExpert(name, m, ui), "zone-note").length >= 1, name);
  }
  assert.ok(byClass(renderControl(controlData(m, buildOverview(context)), ui).body, "zone-note").length >= 1);
});
