// The client reads these when src/lib/opencode-server.ts loads, so a test file imports this module first.

process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "30000";
process.env["OPENCODE_SETTLE_TIMEOUT_MS"] = "100";
