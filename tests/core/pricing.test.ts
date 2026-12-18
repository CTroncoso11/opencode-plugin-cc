import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { makeWorld } from "./fakes.ts";
import { CONFIG_DEFAULTS, type Config } from "../../plugins/opencode/src/core/domain/config.ts";
import type { ModelEntry } from "../../plugins/opencode/src/core/domain/models.ts";
import { costOfTokens, priceKey, type ModelPrice, type PriceCacheFile } from "../../plugins/opencode/src/core/domain/pricing.ts";
import { OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { makePricing, PriceCache, Pricing, type ModelSource } from "../../plugins/opencode/src/core/services/Pricing.ts";
import { Settings } from "../../plugins/opencode/src/core/services/Settings.ts";
import { makeTokenEstimator } from "../../plugins/opencode/src/core/services/TokenEstimator.ts";

const HOUR = 3_600_000;
const model = (id: string, input: number, output = input * 2): ModelEntry =>
  ({ providerID: "p", id, cost: [{ input, output, cache: { read: input / 10, write: input } }] });

interface Fixture {
  readonly models?: () => ReadonlyArray<ModelEntry> | null;
  readonly cached?: PriceCacheFile;
  readonly config?: Partial<Config>;
}

/** Pricing on a scripted model source, an in-memory cache and the TestClock. */
function pricingWorld({ models = () => [model("m", 1)], cached, config = {} }: Fixture = {}) {
  const fetches: number[] = [];
  const writes: PriceCacheFile[] = [];
  let stored: PriceCacheFile | undefined = cached;
  const source: ModelSource = () => Effect.suspend(() => {
    fetches.push(fetches.length + 1);
    const listed = models();
    return listed ? Effect.succeed(listed) : Effect.fail(new OpenCodeError({ message: "server down" }));
  });
  const cache = Layer.succeed(PriceCache, {
    read: Effect.sync(() => Option.fromUndefinedOr(stored)),
    write: (file) => Effect.sync(() => {
      stored = file;
      writes.push(file);
    }),
  });
  const { layer } = makeWorld({ config: { ...CONFIG_DEFAULTS, ...config } });
  const services = Layer.mergeAll(layer, cache);
  const runWith = <A>(use: (pricing: Effect.Success<ReturnType<typeof makePricing>>) => Effect.Effect<A, never, Settings>) =>
    Effect.runPromise(Effect.flatMap(makePricing(source), use).pipe(Effect.provide(services), Effect.provide(TestClock.layer())));
  return { fetches, writes, runWith };
}

test("the price table reads the server once, caches it and keeps it while fresh", async () => {
  const { fetches, writes, runWith } = pricingWorld();
  const [first, second] = await runWith((pricing) => Effect.gen(function* () {
    const a = yield* pricing.price("/w", "p/m#high");
    yield* TestClock.adjust(HOUR);
    const b = yield* pricing.price("/w", "p/m");
    return [a, b] as const;
  }));
  assert.equal(Option.getOrNull(first)?.input, 1);
  assert.equal(Option.getOrNull(second)?.source, "server");
  assert.equal(fetches.length, 1);
  assert.equal(writes.length, 1);
});

test("an expired cache is read again from the server", async () => {
  const cached: PriceCacheFile = { fetchedAt: 0, prices: [{ model: "p/m", input: 9, output: 9, cacheRead: 0, cacheWrite: 0, source: "server" }] };
  const { fetches, runWith } = pricingWorld({ cached, config: { pricing: { ttlMs: HOUR, fallback: [] } } });
  const price = await runWith((pricing) => Effect.gen(function* () {
    yield* TestClock.adjust(HOUR + 1);
    return yield* pricing.price("/w", "p/m");
  }));
  assert.equal(Option.getOrNull(price)?.input, 1);
  assert.equal(fetches.length, 1);
});

test("a stale cache answers when the server cannot be read, and fallbacks fill the gaps", async () => {
  const cached: PriceCacheFile = { fetchedAt: 0, prices: [{ model: "p/m", input: 9, output: 9, cacheRead: 0, cacheWrite: 0, source: "server" }] };
  const fallback = [{ model: "q/local#fast", input: 0.5, output: 1 }, { model: "p/m", input: 100, output: 100 }];
  const { runWith } = pricingWorld({ models: () => null, cached, config: { pricing: { ttlMs: HOUR, fallback } } });
  const table = await runWith((pricing) => Effect.gen(function* () {
    yield* TestClock.adjust(2 * HOUR);
    return yield* pricing.table("/w");
  }));
  assert.equal(table.stale, true);
  assert.equal(table.prices.get("p/m")?.input, 9);
  assert.equal(table.prices.get("q/local")?.source, "fallback");
});

test("without server or cache only the fallbacks price, and other models have none", async () => {
  const { runWith } = pricingWorld({ models: () => null, config: { pricing: { ttlMs: HOUR, fallback: [{ model: "q/local", input: 2, output: 4 }] } } });
  const [local, other] = await runWith((pricing) => Effect.all([pricing.price("/w", "q/local"), pricing.price("/w", "p/m")]));
  assert.equal(Option.getOrNull(local)?.output, 4);
  assert.ok(Option.isNone(other));
});

test("cost of tokens bills reasoning as output and both token shapes of cache", () => {
  const price: ModelPrice = { model: "p/m", input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25, source: "server" };
  const cost = costOfTokens(price, { input: 1_000_000, output: 500_000, reasoning: 500_000, cache: { read: 1_000_000, write: 0 } });
  assert.ok(Math.abs(cost - (1 + 2 + 0.1)) < 1e-9);
  assert.ok(Math.abs(costOfTokens(price, { cacheWrite: 2_000_000 }) - 2.5) < 1e-9);
  assert.equal(priceKey("p/m#high"), "p/m");
});

test("the token estimator adds prompt, attachments and context, prices them and warns over the thresholds", async () => {
  const { runWith } = pricingWorld({ models: () => [model("m", 10)], config: { estimate: { warnUSD: 0.01, warnTokens: 1000, outputTokens: 100 } } });
  const sizes: Readonly<Record<string, number>> = { "/a.ts": 4000 };
  const estimate = await runWith((pricing) =>
    makeTokenEstimator((file) => Effect.succeed(Option.fromUndefinedOr(sizes[file]))).pipe(
      Effect.provideService(Pricing, pricing),
      Effect.flatMap((estimator) => estimator.estimate({ directory: "/w", prompt: "x".repeat(400), attachments: ["/a.ts", "/missing"], context: ["y".repeat(40)], model: "p/m" })),
    ));
  assert.deepEqual(estimate.tokens, { prompt: 100, attachments: 1000, context: 10, input: 1110, output: 100 });
  assert.ok(estimate.costUSD !== null && Math.abs(estimate.costUSD - (1110 * 10 + 100 * 20) / 1_000_000) < 1e-12);
  assert.equal(estimate.warnings.length, 2);
});

test("an unpriced model has no estimated cost", async () => {
  const { runWith } = pricingWorld({ models: () => [] });
  const estimate = await runWith((pricing) =>
    makeTokenEstimator(() => Effect.succeed(Option.none())).pipe(
      Effect.provideService(Pricing, pricing),
      Effect.flatMap((estimator) => estimator.estimate({ directory: "/w", prompt: "hello", model: "p/unknown" })),
    ));
  assert.equal(estimate.costUSD, null);
  assert.equal(estimate.tokens.output, CONFIG_DEFAULTS.estimate.outputTokens);
  assert.deepEqual(estimate.warnings, []);
});
