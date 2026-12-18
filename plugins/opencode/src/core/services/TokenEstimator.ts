// Token and cost estimates of a prompt before it is sent: prompt, attachments
// and repository context, priced by the shared price table.

import fs from "node:fs";
import { Context, Effect, Layer, Option } from "effect";
import { formatCount, formatUSD } from "../../lib/cost.ts";
import { estimateByteTokens, estimateTextTokens } from "../../lib/tokens.ts";
import type { Estimate, EstimateInput } from "../domain/estimate.ts";
import { costOfTokens } from "../domain/pricing.ts";
import { Pricing, PricingWithServer } from "./Pricing.ts";
import { Settings, SettingsLive } from "./Settings.ts";

export class TokenEstimator extends Context.Service<TokenEstimator, {
  readonly estimate: (input: EstimateInput) => Effect.Effect<Estimate>;
}>()("opencode/TokenEstimator") {}

/** The size of a file in bytes; none when it cannot be read. */
export type SizeOf = (file: string) => Effect.Effect<Option.Option<number>>;

const statSize: SizeOf = (file) =>
  Effect.sync(() => {
    try {
      return Option.some(fs.statSync(file).size);
    } catch {
      return Option.none();
    }
  });

export const makeTokenEstimator = (sizeOf: SizeOf) =>
  Effect.gen(function* () {
    const pricing = yield* Pricing;
    const settings = yield* Settings;
    return TokenEstimator.of({
      estimate: (input) =>
        Effect.gen(function* () {
          const config = (yield* settings.get(input.directory)).estimate;
          const sizes = yield* Effect.forEach(input.attachments ?? [], sizeOf, { concurrency: 8 });
          const prompt = estimateTextTokens(input.prompt);
          const attachments = sizes.reduce((sum, size) => sum + estimateByteTokens(Option.getOrElse(size, () => 0)), 0);
          const context = (input.context ?? []).reduce((sum, text) => sum + estimateTextTokens(text), 0);
          const tokens = { prompt, attachments, context, input: prompt + attachments + context, output: input.outputTokens ?? config.outputTokens ?? 0 };
          const model = input.model ?? null;
          const price = Option.getOrNull(yield* pricing.price(input.directory, model));
          const costUSD = price ? costOfTokens(price, { input: tokens.input, output: tokens.output }) : null;
          const warnings = [
            ...(config.warnUSD !== undefined && costUSD !== null && costUSD >= config.warnUSD
              ? [`estimated cost ${formatUSD(costUSD)} reaches estimate.warnUSD ${formatUSD(config.warnUSD)}`] : []),
            ...(config.warnTokens !== undefined && tokens.input >= config.warnTokens
              ? [`estimated input ${formatCount(tokens.input)} tokens reaches estimate.warnTokens ${formatCount(config.warnTokens)}`] : []),
          ];
          return { model, tokens, costUSD, price, warnings } satisfies Estimate;
        }),
    });
  });

export const TokenEstimatorLive = Layer.effect(TokenEstimator, makeTokenEstimator(statSize));

/** The estimator with live pricing and settings. */
export const TokenEstimatorWithServer = TokenEstimatorLive.pipe(Layer.provide(Layer.mergeAll(PricingWithServer, SettingsLive)));
