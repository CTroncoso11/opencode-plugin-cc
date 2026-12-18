// Import first: the companion reads these timings when it loads, so a test that runs
// tasks in this process needs them before any other module.

const FAST: Readonly<Record<string, string>> = {
  OPENCODE_SERVER_PASSWORD: "fixture",
  OPENCODE_SERVER_USERNAME: "opencode",
  OPENCODE_COMPLETION_POLL_MS: "10",
  OPENCODE_PROMPT_TIMEOUT_MS: "5000",
  OPENCODE_SETTLE_TIMEOUT_MS: "100",
  OPENCODE_COMPANION_SESSION_ID: "hard-flows",
};

for (const [key, value] of Object.entries(FAST)) process.env[key] ??= value;
