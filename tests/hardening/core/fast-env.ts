// Import first: these knobs are read when the OpenCode client loads.
process.env["OPENCODE_COMPLETION_POLL_MS"] = "10";
process.env["OPENCODE_SETTLE_TIMEOUT_MS"] = "100";
process.env["OPENCODE_WATCHDOG_INTERVAL_MS"] = "10";
process.env["OPENCODE_PROMPT_TIMEOUT_MS"] = "20000";
