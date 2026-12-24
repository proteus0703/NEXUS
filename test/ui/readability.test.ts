// What must stay readable on a narrow screen or in a narrow panel (NEXUS-07, Stream H): provider, model and effort are not
// cut short, and a table that loses its headings on a phone keeps them beside each value. These read the style sheet and
// the elements built; how it then looks can only be checked in a real browser.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { byClass, byTag, installFakeDom } from "../../testkit/fakedom.ts";
import { providersSheet } from "../../ui/public/providers.js";
import { cleanupScratch, startHarness } from "./harness.ts";

installFakeDom();
after(async () => { await cleanupScratch(); });

const css = readFileSync(join(import.meta.dirname, "..", "..", "ui", "public", "style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** Every rule, those inside media queries included, as its selector and its declarations. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }));
const about = (part: string) => rules.filter((r) => r.selector.includes(part));
const CUT = /text-overflow:\s*ellipsis|white-space:\s*nowrap|overflow:\s*hidden|display:\s*none|line-clamp/;

test("the model, provider and effort beside each agent are shown in full, on a row of their own", () => {
  for (const part of [".chip-model", ".chip-detail"]) {
    assert.ok(about(part).length > 0, part);
    for (const r of about(part)) assert.doesNotMatch(r.body, CUT, r.selector);
  }
  const header = about(".panel > header").find((r) => r.selector === ".panel > header")!;
  assert.match(header.body, /flex-wrap:\s*wrap/);
  const chip = rules.find((r) => r.selector === ".panel > header .config");
  assert.match(chip?.body ?? "", /flex:\s*1 0 100%/);
  assert.match(chip?.body ?? "", /white-space:\s*normal/);
});

test("a chosen model or effort in a list button wraps instead of being clipped", () => {
  const buttons = about(".picker-button").filter((r) => !r.selector.includes("#assignment-picker") && !r.selector.includes("::"));
  for (const r of buttons) assert.doesNotMatch(r.body, /text-overflow:\s*ellipsis|overflow:\s*hidden|white-space:\s*nowrap/, r.selector);
  assert.match(buttons.find((r) => r.selector === ".picker-button")!.body, /white-space:\s*normal/);
});

test("the model table says which column each value is when its headings are not shown", async () => {
  const h = await startHarness();
  const config = ((await h.get("/api/config")).json as { result: unknown }).result;
  const sheet = providersSheet({ config, draft: {}, show: () => {}, redraw: () => {}, post: async () => undefined } as never);
  const tables = byClass(sheet.body, "model-table");
  assert.ok(tables.length > 0, "the demonstration has connections with models");
  for (const table of tables) {
    const heads = byTag(table, "th").map((c) => c.textContent);
    for (const row of byTag(byTag(table, "tbody"), "tr")) assert.deepEqual(byTag(row, "td").map((c) => c.getAttribute("data-label")), heads);
  }
  const labelled = about(".model-table td::before");
  assert.ok(labelled.some((r) => /content:\s*attr\(data-label\)/.test(r.body)), "the label is shown");
});

// A design choice for this page, not a standard: nothing that carries words is set under 12px on a phone. Marks, counts and
// the two-letter initials of the collapsed list, which a phone does not show, are left as they are.
const DECORATION = [".badge", ".xs::before", ".thumb", ".project-short"];

test("on a phone nothing that carries words stays under 12px, the footer's simulation warning included", () => {
  const phone = /@media \(max-width: 600px\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/.exec(css)![1]!;
  const inside = [...phone.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1]!.split(",").map((x) => x.trim()), body: m[2]! }));
  const size = (body: string) => Number(/(?:font-size:\s*|font:[^;]*?\s)([\d.]+)px/.exec(body)?.[1] ?? Number.NaN);
  const onPhone = (selector: string) => inside.filter((r) => r.selectors.includes(selector)).map((r) => size(r.body)).filter((n) => !Number.isNaN(n)).at(-1);
  const small = rules.filter((r) => size(r.body) < 12).flatMap((r) => r.selector.split(",").map((x) => x.trim()));
  for (const selector of new Set(small)) {
    if (DECORATION.some((d) => selector.endsWith(d))) continue;
    assert.ok((onPhone(selector) ?? 0) >= 12, `${selector} is under 12px on a phone`);
  }
  assert.ok((onPhone("#foot") ?? 0) >= 12);
});
