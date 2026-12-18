// Token counts estimated from text length, for budgets before a prompt is
// sent. No Effect import: hooks and packs trim prompts with it.

/** About four characters per token for English text and code. */
export const CHARS_PER_TOKEN = 4;

export const estimateTextTokens = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

export const estimateByteTokens = (bytes: number): number => Math.ceil(Math.max(0, bytes) / CHARS_PER_TOKEN);
