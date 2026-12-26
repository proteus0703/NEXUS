/**
 * What is known about each provider NEXUS is meant to work with, and how it is known, for a screen or a record to show.
 * Data only: nothing reads it to permit anything; what may run is decided elsewhere, whatever is written here.
 * Tests with NEXUS's synthetic provider say nothing about a vendor, so no vendor is "supported" on their strength.
 * What is said to be observed is what the owner's supervised qualification runs showed, on small projects, and no more.
 *
 *   supported              implemented in NEXUS and verified by this repository's tests (NEXUS's own parts only)
 *   documented             the vendor's documentation says so (read 2026-12-19); NEXUS has not tried it
 *   experimentally-verified observed on the vendor's own program on a developer's computer (not the reader's), within what was
 *                           authorised; docs/providers.md says what
 *   simulated              NEXUS has code for it that has only ever been given synthetic input
 *   unavailable            no code, or no documented way was found
 *   unauthorized           needs an authorisation the owner has not given
 */
export const SUPPORT_STATES = ["supported", "documented", "experimentally-verified", "simulated", "unavailable", "unauthorized"] as const;
export type SupportState = (typeof SUPPORT_STATES)[number];
export const PROVIDERS = ["anthropic", "openai", "google", "github-copilot", "ollama"] as const;
export type ProviderName = (typeof PROVIDERS)[number];
export const CAPABILITIES = [
  "non-interactive-run", "event-stream", "nexus-tools-over-mcp", "other-tools-removable", "usage-reported",
  "billing-source-visible", "installed-program", "nexus-adapter", "live-run",
] as const;
export type CapabilityName = (typeof CAPABILITIES)[number];

export interface MatrixEntry { state: SupportState; note: string; sources: readonly string[] }
export interface ProviderRow { provider: ProviderName; program: string; capabilities: Record<CapabilityName, MatrixEntry> }
export interface NexusPart extends MatrixEntry { part: string }

const documented = (note: string, ...sources: string[]): MatrixEntry => ({ state: "documented", note, sources });
const unavailable = (note: string, ...sources: string[]): MatrixEntry => ({ state: "unavailable", note, sources });
const unauthorized = (note: string): MatrixEntry => ({ state: "unauthorized", note, sources: [] });
const observed = (note: string): MatrixEntry => ({ state: "experimentally-verified", note: `On a developer's computer, not yours: ${note}`, sources: ["docs/providers.md"] });

const NOT_RUN = unauthorized("Running this program has not been authorised, so nothing about an installed copy is known.");
const NO_ADAPTER = unavailable("NEXUS has no adapter for this provider.");
const NO_LIVE = unavailable("Not supported: NEXUS has no adapter for this provider, so it cannot be run.");

const ANTHROPIC = "https://code.claude.com/docs/en";
const OPENAI = "https://learn.chatgpt.com/docs";
const COPILOT = "https://docs.github.com/en/copilot";
const COPILOT_SDK = "https://github.com/github/copilot-sdk/blob/main/docs";
const OLLAMA = "https://docs.ollama.com";

const ROWS: readonly ProviderRow[] = [
  {
    provider: "anthropic",
    program: "Claude Code CLI",
    capabilities: {
      "non-interactive-run": observed("print mode ran each step of the qualification assignments."),
      "event-stream": observed("NEXUS read the program's event stream in live runs."),
      "nexus-tools-over-mcp": observed("the program's permission prompts were answered through NEXUS's approval tool, served over MCP. NEXUS's file tools are not supported for this program: a run uses the program's own."),
      "other-tools-removable": documented("An empty built-in tool list, plus an allow-list; one built-in cannot be removed while other tools remain. Never observed.", `${ANTHROPIC}/cli-reference`, `${ANTHROPIC}/permissions`),
      "usage-reported": observed("token counts and the program's own cost estimate were reported in live runs."),
      "billing-source-visible": observed("live runs reported \"none\" as the key source. That does not prove who is billed: a subscription, a bearer token and a cloud account report it alike."),
      "installed-program": observed("the owner's installed program was run in supervised qualifications."),
      "nexus-adapter": observed("the adapter ran the program in live runs, under Standard Mode, which does not confine it."),
      "live-run": observed("run live as Architect, Implementer and Reviewer, with permission prompts and the emergency halt. The model aliases are not verified."),
    },
  },
  {
    provider: "openai",
    program: "Codex CLI",
    capabilities: {
      "non-interactive-run": observed("codex exec ran the planning and verification steps."),
      "event-stream": observed("NEXUS read its events in live runs. It does not report which model answered."),
      "nexus-tools-over-mcp": documented("Streamable HTTP server with a bearer token from an environment variable and a tool allow-list.", `${OPENAI}/extend/mcp`),
      "other-tools-removable": unavailable("Some built-in tools have switches; no documented way to remove all of them was found, and hooks are not an enforcement boundary.", `${OPENAI}/config-file/config-reference`, `${OPENAI}/hooks`),
      "usage-reported": observed("token counts were reported in live runs; no cost figure."),
      "billing-source-visible": observed("NEXUS asked how it was signed in before each live run, and runs it only on a ChatGPT sign-in."),
      "installed-program": observed("the owner's installed program was run in a supervised qualification."),
      "nexus-adapter": observed("the adapter ran it in its read-only sandbox. A building run through it is not verified."),
      "live-run": observed("run live as Architect, Implementer and Reviewer, in supervised runs on small projects."),
    },
  },
  {
    provider: "google",
    program: "Antigravity CLI (Gemini CLI remains for enterprise licences and paid API keys)",
    capabilities: {
      "non-interactive-run": documented("A print mode runs one prompt and exits.", "https://antigravity.google/docs/cli/headless/", "https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/"),
      "event-stream": documented("Line-delimited JSON events; the first lists the available tools.", "https://antigravity.google/docs/cli/headless/"),
      "nexus-tools-over-mcp": documented("Streamable HTTP server with headers. Taking a token from the environment was not found.", "https://antigravity.google/docs/mcp/"),
      "other-tools-removable": unavailable("No option removes the built-in tools. A custom agent can drop the default ones; that only NEXUS's tools remain is not stated.", "https://antigravity.google/docs/cli/reference/", "https://antigravity.google/docs/subagents/"),
      "usage-reported": documented("The JSON result carries usage.", "https://antigravity.google/docs/cli/headless/"),
      "billing-source-visible": unavailable("No documented way to check the sign-in or billing source before a run was found."),
      "installed-program": NOT_RUN,
      "nexus-adapter": NO_ADAPTER,
      "live-run": NO_LIVE,
    },
  },
  {
    provider: "github-copilot",
    program: "Copilot CLI and Copilot SDK",
    capabilities: {
      "non-interactive-run": documented("The CLI runs one prompt and exits.", `${COPILOT}/reference/copilot-cli-reference/cli-programmatic-reference`),
      "event-stream": documented("The CLI has a JSON output format; the shape of its events was not found.", `${COPILOT}/reference/copilot-cli-reference/cli-programmatic-reference`),
      "nexus-tools-over-mcp": documented("HTTP MCP server with headers and a tool list.", `${COPILOT}/how-tos/copilot-sdk/features/mcp`),
      "other-tools-removable": documented("The SDK has a mode with no tools unless the application adds them. For the CLI alone, no way to remove every tool was found.", `${COPILOT_SDK}/setup/multi-tenancy.md`),
      "usage-reported": documented("The SDK reports model, tokens and cost per use.", `${COPILOT}/how-tos/copilot-sdk/features/usage-and-billing`),
      "billing-source-visible": documented("The SDK has an authentication status call; use needs a Copilot subscription.", `${COPILOT}/how-tos/copilot-sdk/authenticate-copilot-sdk/authenticate-copilot-sdk`, `${COPILOT_SDK}/troubleshooting/compatibility.md`),
      "installed-program": NOT_RUN,
      "nexus-adapter": NO_ADAPTER,
      "live-run": NO_LIVE,
    },
  },
  {
    provider: "ollama",
    program: "Ollama HTTP API (local models)",
    capabilities: {
      "non-interactive-run": observed("a local model answered a review through the local address."),
      "event-stream": documented("The answer streams as line-delimited JSON.", `${OLLAMA}/api/chat`),
      "nexus-tools-over-mcp": unavailable("The API takes function tools and is no MCP client. NEXUS runs the loop itself and performs each tool call.", `${OLLAMA}/capabilities/tool-calling`),
      "other-tools-removable": documented("A request offers the model only the tools it lists. That this leaves nothing else is read from the shape of the API.", `${OLLAMA}/capabilities/tool-calling`),
      "usage-reported": observed("prompt and answer token counts were reported in the live run."),
      "billing-source-visible": documented("The local API takes no authentication, and can also serve cloud models once signed in; cloud use can be turned off.", `${OLLAMA}/api/authentication`, `${OLLAMA}/faq`),
      "installed-program": observed("the owner's installed Ollama served the live run."),
      "nexus-adapter": observed("the adapter ran a review, giving the model only NEXUS's file tools."),
      "live-run": observed("run live as Reviewer only. Architect and Implementer are not verified."),
    },
  },
];

const supported = (part: string, note: string, ...sources: string[]): NexusPart => ({ part, state: "supported", note, sources });

/** NEXUS's side, the same for every provider. Verified with NEXUS's synthetic provider only. */
export const NEXUS_PARTS: readonly NexusPart[] = [
  supported("tool server", "Loopback MCP server with a token for one run; bounded size, rate and connections.", "test/providers/toolserver.test.ts"),
  supported("tool permissions", "Per-role allow-list; every request recorded before it is performed.", "test/providers/gateway.test.ts"),
  supported("supervised runs", "Time limit, cancellation, emergency stop, and stop on any unexpected tool, model or billing source.", "test/providers/supervise.test.ts", "test/providers/runner.test.ts"),
  supported("records and approvals", "Durable connections, runs, tool requests and owner approvals bound to one configuration.", "test/providers/store.test.ts", "test/providers/connections.test.ts"),
  supported("workflow", "Plan, implementation, review, correction, verification and acceptance with restart and cancellation.", "test/providers/e2e.test.ts", "test/providers/restart.test.ts"),
];

/** A copy of the table, so that nothing a caller does changes it. */
export function providerMatrix(): ProviderRow[] {
  return structuredClone(ROWS) as ProviderRow[];
}
