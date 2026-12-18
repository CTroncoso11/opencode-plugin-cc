// What a prompt is expected to cost before it is sent (TokenEstimator).

import { Schema } from "effect";
import { ModelPrice } from "./pricing.ts";

export const EstimatedTokens = Schema.Struct({
  prompt: Schema.Number,
  attachments: Schema.Number,
  context: Schema.Number,
  input: Schema.Number,
  output: Schema.Number,
});
export type EstimatedTokens = typeof EstimatedTokens.Type;

export const Estimate = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  tokens: EstimatedTokens,
  /** Null when the model has no price. */
  costUSD: Schema.NullOr(Schema.Number),
  price: Schema.NullOr(ModelPrice),
  /** The `estimate.warnUSD` and `estimate.warnTokens` thresholds this estimate passes. */
  warnings: Schema.Array(Schema.String),
});
export type Estimate = typeof Estimate.Type;

export interface EstimateInput {
  /** Where the model list and the settings come from. */
  readonly directory: string;
  readonly prompt: string;
  /** Absolute paths of attached files; a file that cannot be read counts 0. */
  readonly attachments?: ReadonlyArray<string>;
  /** Repository context sent with the prompt (rules, code graph excerpts, ...). */
  readonly context?: ReadonlyArray<string>;
  readonly model?: string | null;
  /** Expected output tokens; default `estimate.outputTokens`. */
  readonly outputTokens?: number;
}
