// Composing a message (NEXUS-04B §5.1, §5.2): drafts per project, assignment and agent; keys; attachments. All in memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCEPT, attachmentKind, ATTACH_LIMITS, composerKey, createDrafts, draftKey, formatSize, MAX_MESSAGE, submitDraft } from "../../ui/public/compose.js";

const file = (name: string, size = 10, type = "", lastModified = 1) => ({ name, size, type, lastModified });

test("drafts are kept separately for every project, assignment and agent", () => {
  const drafts = createDrafts();
  drafts.setText(draftKey("DEMO-1", "A-1", "architect"), "one");
  drafts.setText(draftKey("DEMO-1", "A-1", "reviewer"), "two");
  drafts.setText(draftKey("DEMO-1", "A-2", "architect"), "three");
  drafts.setText(draftKey("DEMO-2", "A-1", "architect"), "four");
  assert.deepEqual(["DEMO-1/A-1/architect", "DEMO-1/A-1/reviewer", "DEMO-1/A-2/architect", "DEMO-2/A-1/architect", "DEMO-2/A-1/reviewer"].map((k) => drafts.get(k).text),
    ["one", "two", "three", "four", ""]);
});

test("Enter sends, Shift+Enter makes a new line, and Enter while composing a character does neither", () => {
  assert.equal(composerKey({ key: "Enter", shiftKey: false, isComposing: false }), "send");
  assert.equal(composerKey({ key: "Enter", shiftKey: true, isComposing: false }), "newline");
  assert.equal(composerKey({ key: "Enter", shiftKey: false, isComposing: true }), null);
  assert.equal(composerKey({ key: "a", shiftKey: false, isComposing: false }), null);
});

test("a draft is cleared only after a successful simulated submission", () => {
  const drafts = createDrafts();
  const key = draftKey("DEMO-1", "A-1", "architect");
  drafts.setText(key, "x".repeat(MAX_MESSAGE + 1));
  const long = submitDraft(drafts, key, true);
  assert.equal(long.ok, false);
  assert.match(long.ok ? "" : long.reason, /too long/i);
  assert.equal(drafts.get(key).text.length, MAX_MESSAGE + 1, "a refused message keeps every character");

  drafts.setText(key, "  hello\nworld  ");
  assert.equal(submitDraft(drafts, key, false).ok, false, "not while there is no assignment to send it to");
  assert.equal(drafts.get(key).text, "  hello\nworld  ");

  const sent = submitDraft(drafts, key, true);
  assert.deepEqual(sent, { ok: true, text: "hello\nworld", files: [] });
  assert.deepEqual(drafts.get(key), { text: "", files: [] });
  const nothing = submitDraft(drafts, key, true);
  assert.equal(nothing.ok, false);
  assert.equal(nothing.ok ? "x" : nothing.reason, "", "an empty message is not an error worth announcing");
});

test("the supported attachment types are recognised by name, and others are not", () => {
  const kinds: Array<[string, string | null]> = [
    ["notes.md", "markdown"], ["README.MARKDOWN", "markdown"], ["log.txt", "text"], ["run.log", "text"], ["main.ts", "source"], ["app.py", "source"], ["Main.java", "source"], ["icon.svg", "source"],
    ["data.json", "json"], ["paper.pdf", "pdf"], ["brief.docx", "docx"], ["shot.png", "image"], ["photo.JPEG", "image"], ["anim.gif", "image"], ["pic.webp", "image"],
    ["tool.exe", null], ["archive.zip", null], ["noextension", null],
  ];
  for (const [name, kind] of kinds) assert.equal(attachmentKind(name), kind, name);
  for (const ext of [".md", ".txt", ".ts", ".json", ".pdf", ".docx", ".png"]) assert.ok(ACCEPT.split(",").includes(ext), ext);
});

test("sizes read as people write them", () => {
  assert.deepEqual([0, 512, 1024, 1536, 1024 * 1024, 2.5 * 1024 * 1024].map(formatSize), ["0 B", "512 B", "1 KB", "1.5 KB", "1 MB", "2.5 MB"]);
});

test("several files can be attached and removed one by one; refused files say why", () => {
  const drafts = createDrafts();
  const key = draftKey("DEMO-1", "A-1", "architect");
  const first = drafts.addFiles(key, [file("a.md", 100), file("b.png", 200), file("c.exe", 10), file("big.pdf", ATTACH_LIMITS.bytes + 1)]);
  assert.deepEqual(drafts.get(key).files.map((f) => [f.name, f.size, f.kind]), [["a.md", 100, "markdown"], ["b.png", 200, "image"]]);
  assert.deepEqual(first.rejected.map((r) => r.name), ["c.exe", "big.pdf"]);
  assert.match(first.rejected[0]!.reason, /type/i);
  assert.match(first.rejected[1]!.reason, /25 MB/);

  assert.match(drafts.addFiles(key, [file("a.md", 100)]).rejected[0]!.reason, /already/i);
  drafts.removeFile(key, drafts.get(key).files[0]!.id);
  assert.deepEqual(drafts.get(key).files.map((f) => f.name), ["b.png"]);

  const many = drafts.addFiles(key, Array.from({ length: ATTACH_LIMITS.files }, (_, i) => file(`n${i}.txt`)));
  assert.equal(drafts.get(key).files.length, ATTACH_LIMITS.files);
  assert.equal(many.rejected.length, 1);
  assert.equal(drafts.get(draftKey("DEMO-1", "A-1", "reviewer")).files.length, 0, "another agent's draft has no attachments");
});

test("a message may be attachments only; after sending, the files are released", () => {
  const drafts = createDrafts();
  const key = draftKey("DEMO-1", "A-1", "implementer");
  drafts.addFiles(key, [file("a.md", 100)]);
  const sent = submitDraft(drafts, key, true);
  assert.ok(sent.ok);
  assert.deepEqual(sent.files, [{ name: "a.md", size: 100, kind: "markdown" }], "only the description is kept, not the file");
  assert.equal(drafts.get(key).files.length, 0);
});

test("a draft typed before a project had an assignment follows to its first assignment", () => {
  const drafts = createDrafts();
  const before = draftKey("P", "", "architect");
  const after = draftKey("P", "A-1", "architect");
  drafts.setText(before, "plan this");
  drafts.addFiles(before, [file("a.md")]);
  drafts.move(before, after);
  assert.equal(drafts.get(after).text, "plan this");
  assert.equal(drafts.get(after).files.length, 1);
  assert.deepEqual(drafts.get(before), { text: "", files: [] });

  drafts.setText(before, "newer");
  drafts.move(before, after);
  assert.equal(drafts.get(after).text, "plan this", "a draft already there is not overwritten");
  assert.equal(drafts.get(before).text, "newer");
});
