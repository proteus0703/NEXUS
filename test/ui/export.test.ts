// Exporting a simulated conversation (NEXUS-04B §5.5). The text is built in the browser; nothing is sent to any service.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { exportConversation } from "../../ui/public/export.js";
import { conversationFor } from "../../ui/public/conversation.js";
import { buildAssignmentModel } from "../../src/ui/readmodel.ts";
import { cleanupScratch, demoEnv } from "./harness.ts";

after(cleanupScratch);

test("an export names the project, assignment and role, keeps times and handovers, and says it is synthetic", async () => {
  const env = await demoEnv();
  const m = buildAssignmentModel({ engine: env.engine, db: env.db, inFlight: new Set(), confirmable: () => true }, "DEMO-1", "A-2")!;
  const items = conversationFor("reviewer", m, [{ role: "reviewer", at: "2999-01-01T00:00:00.000Z", text: "please look again", files: [{ name: "a.md", size: 100, kind: "markdown" }] }]);
  const out = exportConversation({ projectName: m.project.name, assignmentTitle: "Exit codes", role: "reviewer", items, format: "md" });
  assert.match(out.name, /^nexus-simulated-.+-exit-codes-reviewer\.md$/);
  assert.equal(out.type, "text/markdown");
  assert.match(out.text, /SIMULATED/);
  assert.match(out.text, /synthetic/i);
  assert.ok(out.text.includes(`Project: ${m.project.name}`));
  assert.match(out.text, /Assignment: Exit codes/);
  assert.match(out.text, /Role: Reviewer/);
  assert.match(out.text, /### \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC, Handover from Implementer: Candidate 1 for review/);
  assert.match(out.text, /You, not delivered/);
  assert.match(out.text, /a\.md \(100 B\)/);
  assert.match(out.text, /please look again/);
  assert.doesNotMatch(out.text, /Greeting tool.*Report formatter|Report formatter|Search service|Config loader|Log rotation/, "no other project is mentioned");
  assert.doesNotMatch(out.text, /demo-key-not-a-secret|connectionId|http:\/\/|sha256:/, "no configuration or credentials");

  const plain = exportConversation({ projectName: m.project.name, assignmentTitle: "Exit codes", role: "reviewer", items, format: "txt" });
  assert.match(plain.name, /\.txt$/);
  assert.equal(plain.type, "text/plain");
  assert.doesNotMatch(plain.text, /^###? /m);
  assert.match(plain.text, /SIMULATED/);
  assert.match(plain.text, /Handover from Implementer/);
  env.close();
});

test("an unusual project name cannot produce an unusual file name", () => {
  const out = exportConversation({ projectName: "../..\\évil:name? *<x>", assignmentTitle: "   ", role: "architect", items: [], format: "md" });
  assert.match(out.name, /^nexus-simulated-[a-z0-9-]+-architect\.md$/);
  assert.match(out.text, /No messages/);
});
