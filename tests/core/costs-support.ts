// Fakes for the costs programs: ledger, stores, HTTP, price table, and a runner with a TestConsole and TestClock.

import { Effect, Fiber, Layer, Option } from "effect";
import { TestClock, TestConsole } from "effect/testing";
import type { BatchFile } from "../../plugins/opencode/src/core/domain/batch.ts";
import type { HttpRequest, HttpResponse } from "../../plugins/opencode/src/core/domain/http.ts";
import type { AlertFile } from "../../plugins/opencode/src/core/domain/cost-budget.ts";
import type { LedgerRecord } from "../../plugins/opencode/src/core/domain/cost-report.ts";
import { buildPriceTable, lookupPrice, type ModelPrice } from "../../plugins/opencode/src/core/domain/pricing.ts";
import { CostLedger } from "../../plugins/opencode/src/core/services/CostLedger.ts";
import { AlertStore, BatchStore } from "../../plugins/opencode/src/core/services/CostStore.ts";
import { Http, HttpError } from "../../plugins/opencode/src/core/services/Http.ts";
import { EMPTY_STATS, type RoutingStats as RecordedStats } from "../../plugins/opencode/src/core/domain/routing.ts";
import { Pricing } from "../../plugins/opencode/src/core/services/Pricing.ts";
import { RoutingStats } from "../../plugins/opencode/src/core/services/RoutingStats.ts";
import { makeTokenEstimator, TokenEstimator } from "../../plugins/opencode/src/core/services/TokenEstimator.ts";
import { makeWorld, type World } from "./fakes.ts";

export const price = (model: string, input: number, output: number): ModelPrice => ({ model, input, output, cacheRead: 0, cacheWrite: 0, source: "server" });

export interface CostWorld extends World {
  readonly records?: ReadonlyArray<LedgerRecord>;
  readonly prices?: ReadonlyArray<ModelPrice>;
  readonly alerts?: AlertFile;
  readonly batches?: BatchFile;
  /** Answers every HTTP call; a string is a failed call. */
  readonly http?: (request: HttpRequest) => HttpResponse | string;
  readonly fileSizes?: Readonly<Record<string, number>>;
  /** The recorded outcomes adaptive routing reads. */
  readonly stats?: RecordedStats;
}

export function makeCostWorld(world: CostWorld = {}) {
  const base = makeWorld(world);
  const stores = { alerts: world.alerts ?? {}, batches: world.batches ?? { batches: [] } };
  const requests: HttpRequest[] = [];
  const table = buildPriceTable(world.prices ?? [], [], null, false);
  const pricing = Layer.succeed(Pricing, {
    table: () => Effect.succeed(table),
    price: (_directory, model) => Effect.succeed(Option.fromNullishOr(lookupPrice(table, model))),
    refresh: () => Effect.succeed(table),
  });
  const services = Layer.mergeAll(
    Layer.succeed(CostLedger, {
      read: (filter = {}) => Effect.succeed((world.records ?? []).filter((record) =>
        (filter.workspace === undefined || record.repo === filter.workspace)
        && (filter.sinceMs === undefined || record.atMs >= filter.sinceMs)
        && (filter.untilMs === undefined || record.atMs < filter.untilMs))),
    }),
    Layer.succeed(AlertStore, {
      read: Effect.sync(() => stores.alerts),
      update: (change) => Effect.sync(() => void (stores.alerts = change(stores.alerts))),
    }),
    Layer.succeed(BatchStore, {
      read: Effect.sync(() => stores.batches),
      update: (change) => Effect.sync(() => void (stores.batches = change(stores.batches))),
    }),
    Layer.succeed(Http, {
      send: (request) => Effect.suspend(() => {
        requests.push(request);
        const answer = world.http?.(request) ?? "no HTTP in this test";
        return typeof answer === "string" ? Effect.fail(new HttpError({ message: answer })) : Effect.succeed(answer);
      }),
    }),
    pricing,
    Layer.succeed(RoutingStats, { read: Effect.succeed(world.stats ?? EMPTY_STATS), record: () => Effect.void }),
    Layer.effect(TokenEstimator, makeTokenEstimator((file) => Effect.succeed(Option.fromNullishOr(world.fileSizes?.[file])))).pipe(
      Layer.provide(Layer.mergeAll(pricing, base.layer)),
    ),
  );
  return { layer: Layer.mergeAll(base.layer, services), recorder: base.recorder, stores, requests };
}

export interface Captured<A> {
  readonly value: A;
  readonly stdout: ReadonlyArray<string>;
  readonly stderr: ReadonlyArray<string>;
}

/** Run a program on test Layers with a TestConsole and a TestClock set to `nowMs`. */
export function runAt<A, E, R>(nowMs: number, program: Effect.Effect<A, E, R>, layer: Layer.Layer<R>): Promise<Captured<A>> {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const fiber = yield* Effect.forkChild(program);
      yield* Effect.yieldNow;
      const value = yield* Fiber.join(fiber);
      return {
        value,
        stdout: (yield* TestConsole.logLines).map(String),
        stderr: (yield* TestConsole.errorLines).map(String),
      };
    }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer, TestClock.layer()))),
  );
}

/** The value at a path of keys and array indexes; undefined when a step is missing. */
export const valueAt = (value: unknown, ...keys: ReadonlyArray<string | number>): unknown =>
  keys.reduce<unknown>((current, key) => (typeof current === "object" && current !== null ? Reflect.get(current, key) : undefined), value);
