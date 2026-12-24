// How a conversation is presented (NEXUS-04B §5.3, §5.4): types, times, copying, collapsing and search highlighting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { installFakeDom, byClass, byTag, textOf, findAll, FakeElement } from "../../testkit/fakedom.ts";
import { renderThread } from "../../ui/public/normal.js";
import { isLong } from "../../ui/public/conversation.js";

installFakeDom();

const IDLE = { label: "Idle", tone: "idle" as const, busy: false };
const item = (over: Record<string, unknown>) => ({ key: "k", at: "2026-12-19T10:05:09.000Z", kind: "agent" as const, from: "architect" as const, title: "Architect", text: "hello", tone: "" as const, ...over });
function view(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  return { calls, query: "", expanded: new Set<string>(), toggle: (k: string) => { calls.push(`toggle ${k}`); }, copy: (text: string, what: string) => { calls.push(`copy ${what}: ${text}`); }, review: () => { calls.push("review"); }, ...over };
}
const button = (nodes: unknown, name: string): FakeElement => {
  const found = byTag(nodes, "button").find((b) => b.textContent === name || b.getAttribute("aria-label") === name);
  assert.ok(found, `button ${name}; have ${byTag(nodes, "button").map((b) => b.getAttribute("aria-label") ?? b.textContent).join(" | ")}`);
  return found;
};

test("every message shows its time and each kind looks and reads differently", () => {
  const nodes = renderThread([
    item({ key: "1", kind: "owner", from: "owner" }), item({ key: "2" }), item({ key: "3", kind: "handover" }),
    item({ key: "4", kind: "system", from: "nexus" }), item({ key: "5", kind: "system", from: "nexus", tone: "waiting", text: "Waiting for you to decide." }),
    item({ key: "6", kind: "system", from: "nexus", tone: "bad", level: "error" }), item({ key: "7", kind: "system", from: "nexus", level: "warning" }),
  ], IDLE, "", view());
  for (const type of ["owner", "agent", "handover", "system", "approval", "error", "warning"]) assert.equal(byClass(nodes, `msg-${type}`).length, 1, type);
  const times = byTag(nodes, "time");
  assert.equal(times.length, 7);
  for (const t of times) { assert.match(t.textContent, /^\d\d:\d\d$/); assert.match(t.title, /2026-12-19 10:05:09 UTC/); }
  assert.match(textOf(byClass(nodes, "msg-error")), /Error/);
  assert.match(textOf(byClass(nodes, "msg-warning")), /Warning/);
  assert.match(textOf(byClass(nodes, "msg-approval")), /Approval needed/);
});

test("a message and a code block can each be copied", () => {
  const u = view();
  const text = "See:\n\n```ts\nconst a = 1;\nconst b = 2;\n```";
  const nodes = renderThread([item({ text })], IDLE, "", u);
  button(nodes, "Copy message").click();
  button(nodes, "Copy code").click();
  assert.deepEqual(u.calls, [`copy message: ${text}`, "copy code: const a = 1;\nconst b = 2;"]);
});

test("an approval request leads to the decision, without offering to answer it in the conversation", () => {
  const u = view();
  const nodes = renderThread([item({ kind: "system", from: "nexus", tone: "waiting", text: "Waiting for you to decide on the plan." })], IDLE, "", u);
  button(nodes, "Review decision").click();
  assert.deepEqual(u.calls, ["review"]);
  assert.equal(byTag(nodes, "button").filter((b) => /approve|reject|accept|confirm/i.test(b.textContent)).length, 0);
});

test("a long message is collapsed until the owner opens it", () => {
  const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n\n");
  assert.equal(isLong(long), true);
  assert.equal(isLong("short"), false);
  assert.equal(isLong("x".repeat(1500)), true);
  const u = view();
  const closed = renderThread([item({ text: long })], IDLE, "", u);
  assert.equal(byClass(closed, "is-collapsed").length, 1);
  const more = button(closed, "Show more");
  assert.equal(more.getAttribute("aria-expanded"), "false");
  more.click();
  assert.deepEqual(u.calls, ["toggle k"]);
  const open = renderThread([item({ text: long })], IDLE, "", view({ expanded: new Set(["k"]) }));
  assert.equal(byClass(open, "is-collapsed").length, 0);
  assert.equal(button(open, "Show less").getAttribute("aria-expanded"), "true");
});

test("a search highlights every match, including in code and subjects, and opens a collapsed message that has one", () => {
  const long = `${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n\n")}\n\nneedle`;
  const nodes = renderThread([
    item({ key: "a", text: "A **Needle** and `needle` here.\n\n```\nneedle\n```" }),
    item({ key: "b", kind: "handover", title: "Needle report", text: "nothing" }),
    item({ key: "c", text: long }),
  ], IDLE, "", view({ query: "needle" }));
  assert.equal(findAll(nodes, (e) => e.tagName === "mark").length, 5);
  assert.equal(byClass(nodes, "is-collapsed").length, 0);
  assert.equal(textOf(byTag(nodes, "mark")).toLowerCase(), "needle needle needle needle needle");
});

test("attachments of an unsent message are listed by name and size, marked as not delivered", () => {
  const nodes = renderThread([item({ kind: "note", from: "owner", title: "Not sent. Demonstration only.", files: [{ name: "a.md", size: 2048, kind: "markdown" }] })], IDLE, "", view());
  assert.match(textOf(nodes), /a\.md/);
  assert.match(textOf(nodes), /2 KB/);
  assert.match(textOf(nodes), /Not sent/);
});
