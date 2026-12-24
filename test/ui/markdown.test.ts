// The small Markdown subset used in conversations. Input is untrusted agent text: the parser only produces data, never markup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInline, parseMarkdown } from "../../ui/public/markdown.js";

const text = (t: string) => [{ type: "text", text: t }];

test("paragraphs, headings, lists and quotes become blocks", () => {
  assert.deepEqual(parseMarkdown("# Title\n\nfirst line\nsecond line\n\n- a\n- b\n\n1. one\n2) two\n\n> quoted\n> more"), [
    { type: "h", level: 1, inline: text("Title") },
    { type: "p", inline: text("first line second line") },
    { type: "ul", items: [text("a"), text("b")] },
    { type: "ol", items: [text("one"), text("two")] },
    { type: "quote", inline: text("quoted more") },
  ]);
  assert.deepEqual(parseMarkdown(""), []);
  assert.deepEqual(parseMarkdown("\r\n\r\nx\r\n"), [{ type: "p", inline: text("x") }]);
});

test("fenced code keeps its text exactly, with or without a language, and even when never closed", () => {
  assert.deepEqual(parseMarkdown("before\n```ts\nconst a = `b`;\n\n  # not a heading\n```\nafter"), [
    { type: "p", inline: text("before") },
    { type: "code", lang: "ts", text: "const a = `b`;\n\n  # not a heading" },
    { type: "p", inline: text("after") },
  ]);
  assert.deepEqual(parseMarkdown("```\nopen ended"), [{ type: "code", lang: "", text: "open ended" }]);
});

test("inline code, bold and italic are recognised; identifiers with underscores are left alone", () => {
  assert.deepEqual(parseInline("use `greet()` **now** or *later* in my_file_name.ts"), [
    { type: "text", text: "use " }, { type: "code", text: "greet()" }, { type: "text", text: " " }, { type: "strong", text: "now" },
    { type: "text", text: " or " }, { type: "em", text: "later" }, { type: "text", text: " in my_file_name.ts" },
  ]);
  assert.deepEqual(parseInline("2 * 3 * 4"), text("2 * 3 * 4"));
});

test("markup, script and links in agent text stay plain text", () => {
  const hostile = "<img src=x onerror=alert(1)> [click](javascript:alert(1)) <script>x</script>";
  assert.deepEqual(parseMarkdown(hostile), [{ type: "p", inline: text(hostile) }]);
});

test("very long hostile input is bounded and quick", () => {
  const started = process.hrtime.bigint();
  const blocks = parseMarkdown(`${"*".repeat(50_000)}\n${"`".repeat(50_000)}\n${"- x\n".repeat(20_000)}`);
  assert.ok(JSON.stringify(blocks).length < 200_000, "input is clipped");
  assert.ok(process.hrtime.bigint() - started < 1_000_000_000n, "under a second");
});
