import { Context, Layer } from "effect";
import { getClaudeSessionId } from "../../../scripts/lib/tracked-jobs.mjs";

/** Settings read once from the environment when the process starts. */
export class CompanionConfig extends Context.Service<CompanionConfig, {
  /** The Claude Code session the companion runs for, when known. */
  readonly claudeSessionId: string | undefined;
}>()("opencode/CompanionConfig") {}

export const CompanionConfigLive = Layer.sync(CompanionConfig, () => ({ claudeSessionId: getClaudeSessionId() }));
