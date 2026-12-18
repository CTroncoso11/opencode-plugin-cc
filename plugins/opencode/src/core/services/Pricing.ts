// The price table every cost computation uses: server prices cached on disk
// for `pricing.ttlMs`, a stale cache when the server cannot be read, then the
// configured `pricing.fallback` prices.

import fs from "node:fs";
import path from "node:path";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { dataRoot } from "../../lib/state.ts";
import type { ModelEntry } from "../domain/models.ts";
import {
  buildPriceTable, EMPTY_PRICE_TABLE, fallbackPrices, lookupPrice, PriceCacheFile, pricesFromModels,
  type ModelPrice, type PriceTable,
} from "../domain/pricing.ts";
import { OpenCodeError, type StateError } from "../errors.ts";
import { writeJsonAtomic } from "../fs.ts";
import { decodeModels, OpenCode, OpenCodeLive, request } from "./OpenCode.ts";
import { Settings, SettingsLive } from "./Settings.ts";

export const PRICE_CACHE_FILE = "prices.json";

/** The price cache file; a missing or unreadable file is none. */
export class PriceCache extends Context.Service<PriceCache, {
  readonly read: Effect.Effect<Option.Option<PriceCacheFile>>;
  readonly write: (file: PriceCacheFile) => Effect.Effect<void, StateError>;
}>()("opencode/PriceCache") {}

const decodeCache = Schema.decodeUnknownOption(PriceCacheFile);

export const priceCachePath = (): string => path.join(dataRoot(), PRICE_CACHE_FILE);

export const PriceCacheLive = Layer.sync(PriceCache, () => {
  const file = priceCachePath();
  return {
    read: Effect.sync(() => {
      try {
        return decodeCache(JSON.parse(fs.readFileSync(file, "utf8")));
      } catch {
        return Option.none();
      }
    }),
    write: (data) => writeJsonAtomic(file, data),
  };
});

/** Prices for every cost computation. Never fails: without any price, a model has none. */
export class Pricing extends Context.Service<Pricing, {
  /** The table: the cache while fresh, else the server's prices (cached), else the stale cache; fallbacks fill the gaps. */
  readonly table: (directory: string) => Effect.Effect<PriceTable>;
  readonly price: (directory: string, model: string | null | undefined) => Effect.Effect<Option.Option<ModelPrice>>;
  /** Read the server's prices now and cache them. */
  readonly refresh: (directory: string) => Effect.Effect<PriceTable, OpenCodeError>;
}>()("opencode/Pricing") {}

/** Where the server's model list comes from. */
export type ModelSource = (directory: string) => Effect.Effect<ReadonlyArray<ModelEntry>, OpenCodeError>;

/** A Pricing on a model source, the settings of `directory` and the cache. */
export const makePricing = (source: ModelSource) =>
  Effect.gen(function* () {
    const settings = yield* Settings;
    const cache = yield* PriceCache;

    const fallbackOf = (directory: string) => Effect.map(settings.get(directory), (config) => fallbackPrices(config.pricing.fallback ?? []));

    const refresh = (directory: string) =>
      Effect.gen(function* () {
        const prices = pricesFromModels(yield* source(directory));
        const fetchedAt = yield* Clock.currentTimeMillis;
        if (prices.length > 0) yield* cache.write({ fetchedAt, prices }).pipe(Effect.ignore);
        return buildPriceTable(prices, yield* fallbackOf(directory), fetchedAt, false);
      });

    const table = (directory: string) =>
      Effect.gen(function* () {
        const ttlMs = (yield* settings.get(directory)).pricing.ttlMs ?? 0;
        const now = yield* Clock.currentTimeMillis;
        const cached = yield* cache.read;
        const fallback = yield* fallbackOf(directory);
        if (Option.isSome(cached) && now - cached.value.fetchedAt < ttlMs) {
          return buildPriceTable(cached.value.prices, fallback, cached.value.fetchedAt, false);
        }
        return yield* refresh(directory).pipe(Effect.catch(() => Effect.succeed(Option.match(cached, {
          onNone: () => (fallback.length > 0 ? buildPriceTable([], fallback, null, false) : EMPTY_PRICE_TABLE),
          onSome: (stale) => buildPriceTable(stale.prices, fallback, stale.fetchedAt, true),
        }))));
      });

    return Pricing.of({
      table,
      price: (directory, model) => Effect.map(table(directory), (found) => Option.fromNullishOr(lookupPrice(found, model))),
      refresh,
    });
  });

/** Server models through the OpenCode service; a server that is not running is not started for prices. */
const serverModels = (opencode: OpenCode["Service"]): ModelSource => (directory) =>
  Effect.gen(function* () {
    if (!(yield* opencode.serverRunning)) return yield* new OpenCodeError({ message: "The OpenCode server is not running." });
    return (yield* opencode.models(directory, { all: false })).models;
  });

export const PricingLive = Layer.effect(Pricing, Effect.gen(function* () {
  return yield* makePricing(serverModels(yield* OpenCode));
}));

/** Pricing with its live dependencies. */
export const PricingWithServer = PricingLive.pipe(Layer.provide(Layer.mergeAll(OpenCodeLive, SettingsLive, PriceCacheLive)));

/**
 * The price of a model for promise-based callers (src/lib/cost.ts), on the
 * model list of a client they already hold. Promise-based because its
 * callers in src/lib are.
 */
export function priceWith(listModels: () => Promise<{ readonly data: ReadonlyArray<unknown> }>, model: string, directory: string): Promise<ModelPrice | null> {
  const source: ModelSource = () => request(() => listModels()).pipe(Effect.map((listed) => decodeModels(listed.data)));
  const program = Effect.flatMap(makePricing(source), (pricing) => pricing.price(directory, model));
  return Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(SettingsLive, PriceCacheLive)), Effect.map(Option.getOrNull)));
}
