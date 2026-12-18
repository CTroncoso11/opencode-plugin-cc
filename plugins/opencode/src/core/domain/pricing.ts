// The price table: USD per 1M tokens for each "provider/model", read from the
// server's model list, cached on disk with a TTL, with configured fallbacks.

import { Schema } from "effect";
import { baseTier } from "../../lib/cost.ts";
import type { TokenCounts } from "../../lib/usage.ts";
import type { FallbackPrice } from "./config.ts";
import type { ModelEntry } from "./models.ts";

export const PRICE_SOURCES = ["server", "fallback"] as const;
export const PriceSource = Schema.Literals(PRICE_SOURCES);
export type PriceSource = typeof PriceSource.Type;

/** The base price of one model, USD per 1M tokens. */
export const ModelPrice = Schema.Struct({
  model: Schema.String,
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  source: PriceSource,
});
export type ModelPrice = typeof ModelPrice.Type;

/** The cache file (`<data dir>/prices.json`). */
export const PriceCacheFile = Schema.Struct({
  fetchedAt: Schema.Number,
  prices: Schema.Array(ModelPrice),
});
export type PriceCacheFile = typeof PriceCacheFile.Type;

/** Prices by model key ("provider/model", without a variant). */
export interface PriceTable {
  readonly prices: ReadonlyMap<string, ModelPrice>;
  /** When the server prices were read (epoch ms); null when none were ever read. */
  readonly fetchedAt: number | null;
  /** True when the server prices are older than the TTL (the server could not be read). */
  readonly stale: boolean;
}

export const EMPTY_PRICE_TABLE: PriceTable = { prices: new Map(), fetchedAt: null, stale: false };

/** The table key of a model reference: "provider/model#variant" prices as "provider/model". */
export const priceKey = (ref: string): string => ref.split("#")[0] ?? ref;

const finite = (value: number | undefined): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** The base price of every listed model that has one, also under its `modelID` alias. */
export function pricesFromModels(models: ReadonlyArray<ModelEntry>): ReadonlyArray<ModelPrice> {
  return models.flatMap((entry): ReadonlyArray<ModelPrice> => {
    const tier = baseTier(entry.cost ?? []);
    if (!tier || typeof tier.input !== "number" || !Number.isFinite(tier.input)) return [];
    const ids = entry.modelID && entry.modelID !== entry.id ? [entry.id, entry.modelID] : [entry.id];
    return ids.map((id) => ({
      model: `${entry.providerID}/${id}`,
      input: finite(tier.input),
      output: finite(tier.output),
      cacheRead: finite(tier.cache?.read),
      cacheWrite: finite(tier.cache?.write),
      source: "server",
    }));
  });
}

/** Configured fallback prices as table entries. */
export const fallbackPrices = (fallback: ReadonlyArray<FallbackPrice>): ReadonlyArray<ModelPrice> =>
  fallback.map((entry) => ({
    model: priceKey(entry.model),
    input: entry.input,
    output: entry.output,
    cacheRead: entry.cacheRead ?? 0,
    cacheWrite: entry.cacheWrite ?? 0,
    source: "fallback",
  }));

/** Server prices win over fallbacks for the same model. */
export function buildPriceTable(server: ReadonlyArray<ModelPrice>, fallback: ReadonlyArray<ModelPrice>, fetchedAt: number | null, stale: boolean): PriceTable {
  const prices = new Map<string, ModelPrice>();
  for (const price of [...fallback, ...server]) prices.set(price.model, price);
  return { prices, fetchedAt, stale };
}

export const lookupPrice = (table: PriceTable, ref: string | null | undefined): ModelPrice | null =>
  (ref ? table.prices.get(priceKey(ref)) : undefined) ?? null;

const count = (value: number | null | undefined): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The cost of a token count at a price, in USD; reasoning tokens bill as output. */
export function costOfTokens(price: ModelPrice, tokens: TokenCounts): number {
  const perToken = (rate: number, amount: number) => (rate * amount) / 1_000_000;
  return perToken(price.input, count(tokens.input))
    + perToken(price.output, count(tokens.output) + count(tokens.reasoning))
    + perToken(price.cacheRead, count(tokens.cacheRead ?? tokens.cache?.read))
    + perToken(price.cacheWrite, count(tokens.cacheWrite ?? tokens.cache?.write));
}

/** What cache reads saved against the full input price, in USD. */
export const cacheSavings = (price: ModelPrice, cacheRead: number): number =>
  Math.max(0, (cacheRead * (price.input - price.cacheRead)) / 1_000_000);
