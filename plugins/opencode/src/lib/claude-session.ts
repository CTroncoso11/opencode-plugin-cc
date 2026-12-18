const SESSION_ID_ENV = "OPENCODE_COMPANION_SESSION_ID";

/** The Claude Code session the companion runs for, from the environment. */
export function getClaudeSessionId(): string | undefined {
  return process.env[SESSION_ID_ENV] || process.env["CLAUDE_SESSION_ID"];
}
