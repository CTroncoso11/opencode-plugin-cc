// The `promptPack` field of a job record, read and merged by the prompt pack's hooks.

import { Option } from "effect";
import type { JobContext } from "../core/domain/hooks.ts";
import { decodePromptPack, PROMPT_PACK_FIELD, type PromptPackRecord } from "../core/domain/prompt-pack.ts";

export const packOf = (job: Readonly<Record<string, unknown>>): PromptPackRecord =>
  Option.getOrElse(decodePromptPack(job[PROMPT_PACK_FIELD]), (): PromptPackRecord => ({}));

/** Merge fields into the job's `promptPack`. */
export function updatePack(ctx: JobContext, fields: PromptPackRecord): void {
  ctx.update({ [PROMPT_PACK_FIELD]: { ...packOf(ctx.job), ...fields } });
}
