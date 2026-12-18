import { Context, Duration, Layer } from "effect";
import { getClaudeSessionId } from "../../../scripts/lib/tracked-jobs.mjs";

const envMs = (name: string, fallback: number): Duration.Duration => Duration.millis(Number(process.env[name]) || fallback);

/** Settings read once from the environment when the process starts. */
export class CompanionConfig extends Context.Service<CompanionConfig, {
  /** The Claude Code session the companion runs for, when known. */
  readonly claudeSessionId: string | undefined;
  /** How long setup waits before it lists the providers again (OPENCODE_SETUP_RETRY_MS). */
  readonly setupRetry: Duration.Duration;
}>()("opencode/CompanionConfig") {}

export const CompanionConfigLive = Layer.sync(CompanionConfig, () => ({
  claudeSessionId: getClaudeSessionId(),
  setupRetry: envMs("OPENCODE_SETUP_RETRY_MS", 1_500),
}));
