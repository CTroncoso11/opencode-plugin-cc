// The `promptPack` field of a job record, read and merged by the prompt pack's hooks.

import type { JobContext } from "../core/domain/hooks.ts";
import { PROMPT_PACK_FIELD, readPromptPack } from "../core/domain/prompt-helpers.ts";
import type { PromptPackRecord } from "../core/domain/prompt-pack.ts";

export const packOf = (job: Readonly<Record<string, unknown>>): PromptPackRecord => readPromptPack(job[PROMPT_PACK_FIELD]);

/** Merge fields into the job's `promptPack`. */
export function updatePack(ctx: JobContext, fields: PromptPackRecord): void {
  ctx.update({ [PROMPT_PACK_FIELD]: { ...packOf(ctx.job), ...fields } });
}
