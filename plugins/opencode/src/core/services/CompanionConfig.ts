import { Context, Duration, Layer } from "effect";
import { getClaudeSessionId } from "../../lib/claude-session.ts";

const envMs = (name: string, fallback: number): Duration.Duration => Duration.millis(Number(process.env[name]) || fallback);

/** Settings read once from the environment when the process starts. */
export class CompanionConfig extends Context.Service<CompanionConfig, {
  /** The Claude Code session the companion runs for, when known. */
  readonly claudeSessionId: string | undefined;
  /** How long setup waits before it lists the providers again (OPENCODE_SETUP_RETRY_MS). */
  readonly setupRetry: Duration.Duration;
  /** CLAUDE_PLUGIN_DATA as Claude Code set it; the companion derives its own data folder. */
  readonly pluginDataEnv: string | undefined;
  readonly platform: NodeJS.Platform;
}>()("opencode/CompanionConfig") {}

export const CompanionConfigLive = Layer.sync(CompanionConfig, () => ({
  claudeSessionId: getClaudeSessionId(),
  setupRetry: envMs("OPENCODE_SETUP_RETRY_MS", 1_500),
  pluginDataEnv: process.env["CLAUDE_PLUGIN_DATA"],
  platform: process.platform,
}));
