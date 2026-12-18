import { Schema } from "effect";

export const TokenTotals = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  reasoning: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
});
export type TokenTotals = typeof TokenTotals.Type;

/** Tokens, cost and steps of one run (`job.usage`, `usageForSession`). */
export const Usage = Schema.Struct({
  tokens: TokenTotals,
  costUSD: Schema.Number,
  steps: Schema.Number,
  cacheHitRatio: Schema.NullOr(Schema.Number),
  cacheSavingsUSD: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type Usage = typeof Usage.Type;

export function emptyUsage(): Usage {
  return { tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0, steps: 0, cacheHitRatio: null };
}
