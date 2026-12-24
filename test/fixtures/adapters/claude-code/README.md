# SYNTHETIC fixtures for the Claude Code adapter (NEXUS-03B.1)

Every `.jsonl` file here is **SYNTHETIC**. The files imitate the `claude -p --output-format stream-json` stream as described
in the official documentation (system/init, assistant, user, result messages). They were **not captured from a real run**:
no model was called, no `claude` process was started, and no credential was involved. Field values such as the model name
(`synthetic-model`), the version (`0.0.0-synthetic`) and the session id are placeholders.

The result message follows the documented shape (https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage):
`type`, `subtype`, `session_id`, `is_error`, `num_turns`, `result`, `stop_reason`, `total_cost_usd`, `permission_denials`,
optional `structured_output`, and, for error subtypes, `errors`. Whether the real CLI emits exactly this on Windows has NOT been
verified; that is what the (unauthorised) first live trial's dry run would establish.

The file name says what the case tests; the exit code that accompanies the stream is chosen by the test.
All streams use the CLI session id `11111111-2222-4333-8444-555555555555` unless the case is about a mismatch.
They are generated from the synthetic documents in `testkit/adapters/requests.ts`.
