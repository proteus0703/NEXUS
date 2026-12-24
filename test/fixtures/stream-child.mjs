// A stand-in for the vendor's program: not the vendor's. Prints what a test asks for, to show what the launcher gives a program and how it ends one.
import { readFileSync } from "node:fs";
const mode = process.argv[2];
const input = readFileSync(0, "utf8");
if (mode === "echo") { console.log(JSON.stringify({ input, env: Object.keys(process.env).sort(), cwd: process.cwd(), argv: process.argv.slice(3) })); console.log("last-without-newline".length); }
else if (mode === "lines") { for (let i = 0; i < 2000; i++) console.log(`line ${i}`); process.stdout.write("tail"); }
else if (mode === "fail") { console.log("x"); process.exit(3); }
else if (mode === "hang") { console.log("started"); setInterval(() => {}, 1000); }
else if (mode === "flood") { for (;;) process.stdout.write("x".repeat(1 << 20)); }
else if (mode.startsWith("stream")) {
  const line = (o) => console.log(JSON.stringify({ session_id: "33333333-3333-4333-8333-333333333333", ...o }));
  line({ type: "system", subtype: "init", model: "claude-sonnet-5-5", claude_code_version: "9.9.9", apiKeySource: "none", permissionMode: "dontAsk", tools: ["Read", "Edit", "StructuredOutput"], mcp_servers: [], plugins: [] });
  if (mode === "stream-orphan") { const { spawn } = await import("node:child_process"); spawn(process.execPath, ["-e", "setTimeout(()=>{}, 4000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }).unref(); }
  if (mode === "stream-hang") setInterval(() => {}, 1000);
  else if (mode === "stream-die") process.exit(1);
  else {
    line({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "tu_1", name: "Edit", input: {} }] } });
    line({ type: "result", subtype: "success", is_error: false, num_turns: 2, result: '{"done":true}', total_cost_usd: 0.01, usage: { input_tokens: 7, output_tokens: 3 } });
  }
}
else if (mode === "tree" || mode === "treeflood") {
  const { spawn } = await import("node:child_process");
  const g = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore", detached: true });
  console.log("pid " + g.pid);
  if (mode === "treeflood") for (;;) process.stdout.write("x".repeat(1 << 16));
  setInterval(() => {}, 1000);
} else if (mode === "orphan") {
  const { spawn } = await import("node:child_process");
  const o = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 5000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true });
  console.log("pid " + o.pid);
  o.unref();
  console.log("parent leaves");
}
