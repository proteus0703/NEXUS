// NEXUS-06: the page's side of operational sign-in. The login screens themselves are auth.js (test/auth/ui.test.ts); here
// are the parts the workspace adds: where the session token is kept, what the page stops calling "synthetic" once a real
// owner is signed in, and where the account buttons are.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { installFakeDom, textOf, FakeElement } from "../../testkit/fakedom.ts";
import { sessionStore } from "../../ui/public/session.js";
import { controlData, renderControl } from "../../ui/public/normal.js";
import { renderExpert } from "../../ui/public/expert.js";
import { inboxSheet, settingsSheet } from "../../ui/public/sheets.js";
import { buildAssignmentModel, buildOverview } from "../../src/ui/readmodel.ts";
import { createDemoEnv, type DemoEnv } from "../../src/ui/demo-env.ts";
import { cleanupScratch, scratchDir } from "./harness.ts";

installFakeDom();

let env: DemoEnv;
let dir: string;
before(async () => { dir = scratchDir(); env = await createDemoEnv({ dir, delayMs: 0 }); });
after(async () => { env.close(); rmSync(dir, { recursive: true, force: true }); await cleanupScratch(); });

function storage() {
  const data = new Map<string, string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
}

test("the session token is kept in this browser under its own name, and cleared from it", () => {
  const s = storage();
  const store = sessionStore({ localStorage: s } as never);
  assert.equal(store.get(), null);
  store.set("token-1");
  assert.deepEqual([...s.data], [["nexus-session", "token-1"]]);
  assert.equal(sessionStore({ localStorage: s } as never).get(), "token-1", "a reload keeps it");
  store.clear();
  assert.equal(store.get(), null);
  assert.equal(s.data.size, 0);
});

test("a browser that refuses storage still keeps the session for this page load", () => {
  const refuse = () => { throw new Error("denied"); };
  for (const win of [{ localStorage: { getItem: refuse, setItem: refuse, removeItem: refuse } }, Object.defineProperty({}, "localStorage", { get: refuse })]) {
    const store = sessionStore(win as never);
    store.set("token-2");
    assert.equal(store.get(), "token-2");
    store.clear();
    assert.equal(store.get(), null);
  }
});

test("a signed-in owner of an operational server is not called synthetic, and is still told the agents are scripted", () => {
  const context = { engine: env.engine, db: env.db, inFlight: new Set<string>(), confirmable: () => true };
  const m = buildAssignmentModel(context, "DEMO-1", "A-1")!;
  assert.ok(m.panels.control.approval, "an assignment with an open decision");
  const draw = (operational: boolean) => {
    const ui = { openDetails: new Set<string>(), exclusive: false, decide: () => {}, open: () => {}, operational };
    return `${textOf(renderControl(controlData(m, buildOverview(context)), ui).decision)} ${textOf(renderExpert("control", m, ui))}`;
  };
  assert.match(draw(false), /SYNTHETIC OWNER/);
  assert.match(draw(false), /\(synthetic\)/);
  const real = draw(true);
  assert.doesNotMatch(real, /synthetic owner|\(synthetic\)|synthetic demonstration|assurance 'synthetic'/i);
  assert.match(real, /signed in as the owner/i);
  assert.match(real, /scripted/i);
  const inbox = (operational: boolean) => textOf(inboxSheet({ overview: buildOverview(context), ages: new Map(), operational } as never).body);
  assert.match(inbox(false), /Approvals here are synthetic/);
  assert.doesNotMatch(inbox(true), /approvals here are synthetic/i);
});

test("the account buttons are in Settings when someone is signed in, and nowhere in the demonstration", () => {
  const account = new FakeElement("div");
  account.textContent = "Change password Sign out";
  const ui = (extra: Record<string, unknown>) => ({ draft: {}, preferences: null, setup: null, save: () => {}, show: () => {}, redraw: () => {}, ...extra });
  assert.match(textOf(settingsSheet(ui({ account }) as never).body), /Owner account.*Sign out/);
  assert.doesNotMatch(textOf(settingsSheet(ui({ account: null }) as never).body), /Owner account/);
});
