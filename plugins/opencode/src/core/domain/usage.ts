import { Schema } from "effect";
import { isRecord, recordField } from "../../lib/json.ts";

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

const count = (value: unknown): number => (typeof value === "number" ? value : 0);

/**
 * A stored usage total (`job.usage`, a review cache entry), read as the
 * JavaScript commands added it: a missing count, cost or step total is 0.
 * Null when the value is not a record.
 */
export function usageOrNull(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const tokens = recordField(value, "tokens");
  const { costUSD, steps, cacheHitRatio, cacheSavingsUSD } = value;
  return {
    tokens: {
      input: count(tokens?.["input"]),
      output: count(tokens?.["output"]),
      reasoning: count(tokens?.["reasoning"]),
      cacheRead: count(tokens?.["cacheRead"]),
      cacheWrite: count(tokens?.["cacheWrite"]),
    },
    costUSD: count(costUSD),
    steps: count(steps),
    cacheHitRatio: typeof cacheHitRatio === "number" ? cacheHitRatio : null,
    ...(typeof cacheSavingsUSD === "number" || cacheSavingsUSD === null ? { cacheSavingsUSD } : {}),
  };
}
