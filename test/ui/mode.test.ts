// Which mode the page is in is said where it is always seen, and "operational" is never taken to mean a live AI (NEXUS-07,
// Stream H).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeElement, installFakeDom } from "../../testkit/fakedom.ts";
import { showMode } from "../../ui/public/dom.js";

installFakeDom();
const page = (name: string) => readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", name), "utf8");

test("the header carries a mode badge, empty until the server has said which mode this is", () => {
  const header = /<header id="projectbar">[\s\S]*?<\/header>/.exec(page("index.html"))![0];
  assert.match(header, /<span id="mode-badge" class="mode-badge" hidden><\/span>/);
  assert.match(page("app.js"), /showMode\(false,/);
  assert.match(page("app.js"), /showMode\(true,/);
});

test("demonstration and operational are told apart, and neither claims a live AI", () => {
  const shown = (operational: boolean) => {
    const badge = new FakeElement("span");
    badge.hidden = true;
    const owner = new FakeElement("span");
    owner.textContent = "SYNTHETIC OWNER - demonstration only, not authentication";
    showMode(operational, badge as never, owner as never);
    return { badge, owner };
  };
  const demonstration = shown(false);
  assert.equal(demonstration.badge.hidden, false);
  assert.equal(demonstration.badge.textContent, "Demonstration · simulated AI");
  assert.match(demonstration.badge.title, /stand-in owner.*nothing real.*No AI model is called/s);
  assert.match(demonstration.owner.textContent, /^SYNTHETIC OWNER/);
  const operational = shown(true);
  assert.equal(operational.badge.textContent, "Operational · simulated AI");
  assert.match(operational.badge.title, /your own sign-in.*does not mean live.*No AI model is called/is);
  assert.match(operational.badge.className, /is-operational/);
  assert.equal(operational.owner.textContent, "Operational mode: signed in as the owner");
});
