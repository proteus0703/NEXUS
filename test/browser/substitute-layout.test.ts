// Clicking and typing on a page whose layout changes under the pointer. Run against the SUBSTITUTE browser
// (testkit/substitute-browser.ts), whose boxes move as the fixtures say: this shows what NEXUS does with what a page
// reports, not how a real browser lays out, animates or delivers events.
import { runAll } from "../../src/cleanup.ts";
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { BrowserSession } from "../../src/execution/types.ts";
import { fixture, SUBSTITUTE_EXECUTABLE, substituteHost, type ElementFixture, type Fixture } from "../../testkit/substitute.ts";
import { newRun, site, type Run, type Site } from "./helpers.ts";

delete process.env.NEXUS_BROWSER_BACKEND;

const out: ElementFixture = { id: "out", text: "-", box: [0, 400, 300, 20] };
const danger: ElementFixture = { id: "delete", tag: "button", text: "Delete", box: [10, 100, 100, 20], onclick: [["set", "out", "DELETED"], ["log", "delete was clicked"]] };
const save = (more: Partial<ElementFixture> = {}): ElementFixture => ({ id: "save", tag: "button", text: "Save", box: [10, 10, 100, 20], onclick: [["set", "out", "saved"], ["log", "save was clicked"]], ...more });

const PAGES: Record<string, Fixture> = {
  // Hovering over Save makes the two buttons change places: what was aimed at is now Delete.
  "/swap": { elements: [out, danger, save({ onhover: [["move", "save", [10, 100, 100, 20]], ["move", "delete", [10, 10, 100, 20]]] })] },
  "/sliding": { elements: [out, save({ slides: [[10, 40, 100, 20], [10, 70, 100, 20], [10, 160, 100, 20], [10, 200, 100, 20]] })] },
  "/covered-for-a-while": { elements: [out, save(), { id: "veil", box: [0, 0, 400, 60] }], frames: [{ at: 6, do: [["remove", "veil"]] }] },
  "/rerendered": { elements: [out, save({ onhover: [["replace", "save"]] })] },
  "/restless": { elements: [out, danger, save({ restless: [10, 100, 100, 20] })] },
  "/disabled": { elements: [out, save({ disabled: true })] },
  "/leaves": { elements: [save({ onclick: [["log", "leaving"], ["load", { elements: [{ id: "out", text: "next page", box: [0, 0, 100, 20] }] }]] })] },
  "/two": { elements: [out, danger, save()] },
  "/field-replaced": { elements: [{ id: "name", tag: "input", box: [10, 10, 100, 20], oninput: [["replace", "name"]] }] },
  "/never": { elements: [out, save({ hidden: true }), { ...danger, id: "under" }, { id: "veil", box: [0, 90, 400, 60] }] },
};

describe("interaction with a changing layout (substitute browser)", () => {
  let run: Run;
  let web: Site;
  let page: BrowserSession;
  before(async () => {
    web = await site((req, res) => fixture(res, PAGES[req.url ?? ""] ?? {}));
    run = newRun();
    run.origins.push(web.origin);
    page = await run.launch("main", {}, { managed: SUBSTITUTE_EXECUTABLE, host: substituteHost(), timeoutMs: 4000 });
  });
  after(async () => { await runAll(() => run.cleanup(), () => web.close()); });
  const said = (text: string): number => page.console().filter((e) => e.text === text).length;
  const open = async (path: string): Promise<void> => { await page.goto(web.origin + path); };

  test("what slides under the pointer is not clicked: the element that was asked for is, once", async () => {
    await open("/swap");
    const [saves, deletes] = [said("save was clicked"), said("delete was clicked")];
    await page.click("#save");
    assert.equal(await page.text("#out"), "saved");
    assert.deepEqual([said("save was clicked") - saves, said("delete was clicked") - deletes], [1, 0]);
  });

  test("an element still moving into place is clicked where it arrives", async () => {
    await open("/sliding");
    await page.click("#save");
    assert.equal(await page.text("#out"), "saved");
  });

  test("a click waits for what covers the element to go", async () => {
    await open("/covered-for-a-while");
    await page.click("#save");
    assert.equal(await page.text("#out"), "saved");
  });

  test("an element the page draws anew under the pointer is clicked once, as the new one", async () => {
    await open("/rerendered");
    const saves = said("save was clicked");
    await page.click("#save");
    assert.equal(said("save was clicked") - saves, 1);
  });

  test("an element that never keeps still is never mistaken for its neighbour", async () => {
    await open("/restless");
    const [saves, deletes] = [said("save was clicked"), said("delete was clicked")];
    for (let i = 0; i < 4; i++) await page.click("#save").catch((e: { code: string }) => assert.equal(e.code, "BROWSER_FAILED"));
    assert.equal(said("delete was clicked") - deletes, 0);
    assert.ok(said("save was clicked") - saves <= 4);
  });

  test("a disabled control is clicked to no effect, and not again and again", async () => {
    await open("/disabled");
    await page.click("#save");
    assert.equal(await page.text("#out"), "-");
  });

  test("a click that replaces the page counts as made", async () => {
    await open("/leaves");
    const before = said("leaving");
    await page.click("#save");
    assert.equal(await page.text("#out"), "next page");
    assert.equal(said("leaving") - before, 1);
  });

  test("nothing is left in the page that would swallow a later click", async () => {
    await open("/two");
    const [saves, deletes] = [said("save was clicked"), said("delete was clicked")];
    await page.click("#save");
    await page.click("#delete");
    await page.click("#save");
    assert.deepEqual([said("save was clicked") - saves, said("delete was clicked") - deletes], [2, 1]);
  });

  test("a field the page replaces while it is typed into is reported, not passed over", async () => {
    await open("/field-replaced");
    await assert.rejects(page.type("#name", "Ada"), { code: "BROWSER_FAILED", message: /replaced/ });
  });

  test("what stays out of reach is refused after a bounded wait", async () => {
    await open("/never");
    for (const [selector, why] of [["#nothing", /nothing matches/], ["#save", /not visible/], ["#under", /covered/]] as const) {
      const started = Date.now();
      await assert.rejects(page.click(selector), { code: "BROWSER_FAILED", message: why }, selector);
      assert.ok(Date.now() - started < 15_000, selector);
    }
    await assert.rejects(page.click("]["), { code: "BROWSER_FAILED" });
  });
});
