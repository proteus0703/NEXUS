// The export screen (NEXUS-07, Stream H): screenshots go only when the owner ticks the box, with a plain warning, and the
// package's fingerprint is shown to be kept somewhere else.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { byTag, byClass, installFakeDom, textOf } from "../../testkit/fakedom.ts";
import { SHEETS } from "../../ui/public/sheets.js";
import { exportPath, manifestDigest } from "../../ui/public/view.js";
import { cleanupScratch, startHarness } from "./harness.ts";

installFakeDom();
after(async () => { await cleanupScratch(); });

const DIGEST = "ab".repeat(32);
const settle = () => new Promise((r) => setImmediate(r));
/** `null`: the export was refused or failed. */
function screen(answer: { name: string, digest: string | null } | null = { name: "nexus-evidence-P.zip", digest: DIGEST }) {
  const calls: unknown[][] = [];
  const ui = {
    calls, draft: { projectId: "P", name: "Address book" } as Record<string, unknown>,
    redraw: () => {}, close: () => { calls.push(["close"]); },
    exportEvidence: async (projectId: string, screenshots: boolean) => { calls.push(["export", projectId, screenshots]); return answer ?? undefined; },
  };
  return ui;
}
const draw = (ui: ReturnType<typeof screen>) => (SHEETS as Record<string, (u: never) => { title: string, body: unknown[] }>).export!(ui as never);
const box = (body: unknown) => byTag(body, "input").find((i) => i.getAttribute("type") === "checkbox")! as ReturnType<typeof byTag>[number] & { checked?: boolean };
const press = (body: unknown, name: string) => byTag(body, "button").find((b) => b.textContent === name)!.click();

test("screenshots are left out unless the box, unticked at first, is ticked, and the warning says why", async () => {
  const ui = screen();
  const sheet = draw(ui);
  assert.equal(sheet.title, "Export evidence");
  assert.equal(box(sheet.body).checked, false);
  assert.match(textOf(sheet.body), /Address book/);
  assert.match(textOf(sheet.body), /Include screenshots/);
  assert.match(textOf(sheet.body), /NEXUS cannot check or redact a picture: look at each before you pass the package on\./);
  assert.deepEqual(ui.calls, [], "opening the screen exports nothing");

  press(sheet.body, "Export");
  await settle();
  assert.deepEqual(ui.calls, [["export", "P", false]]);

  const ticked = box(draw(ui).body);
  ticked.checked = true;
  ticked.dispatch("change");
  assert.equal(box(draw(ui).body).checked, true);
  press(draw(ui).body, "Export");
  await settle();
  assert.deepEqual(ui.calls.at(-1), ["export", "P", true]);
});

test("the fingerprint of the package just saved is shown, with where to keep it", async () => {
  const ui = screen();
  assert.doesNotMatch(textOf(draw(ui).body), /outside this computer/);
  press(draw(ui).body, "Export");
  await settle();
  const shown = draw(ui).body;
  assert.match(textOf(shown), /nexus-evidence-P\.zip, without screenshots/);
  assert.equal(byClass(shown, "fingerprint")[0]!.textContent, DIGEST);
  assert.match(textOf(shown), /Keep this outside this computer to show later that the package did not change\./);
});

test("nothing is claimed for a package that was not saved or came without a fingerprint", async () => {
  const refused = screen(null);
  press(draw(refused).body, "Export");
  await settle();
  assert.doesNotMatch(textOf(draw(refused).body), /Saved|outside this computer/);
  const bare = screen({ name: "a.zip", digest: null });
  press(draw(bare).body, "Export");
  await settle();
  assert.match(textOf(draw(bare).body), /sent no fingerprint/);
  assert.equal(byClass(draw(bare).body, "fingerprint").length, 0);
  assert.equal(manifestDigest(DIGEST), DIGEST);
  for (const other of [null, "", "not a digest", `${DIGEST}0`]) assert.equal(manifestDigest(other), null, String(other));
});

test("the request names screenshots only by exactly screenshots=include, and the server answers it with the fingerprint", async () => {
  assert.equal(exportPath("A B", "Europe/Paris", false), "/api/export?project=A%20B&timeZone=Europe%2FParis");
  assert.equal(exportPath("P", "UTC", true), "/api/export?project=P&timeZone=UTC&screenshots=include");
  const h = await startHarness();
  const project = ((await h.get("/api/overview")).json as { result: { projects: Array<{ id: string }> } }).result.projects[0]!.id;
  for (const screenshots of [false, true]) {
    const r = await h.get(exportPath(project, "UTC", screenshots));
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.ok(manifestDigest(String(r.headers["x-nexus-manifest-sha256"])), "a SHA-256 in the header");
  }
});
