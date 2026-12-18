// Success and failure counts per model and task type, kept in
// `<data dir>/routing-stats.json` under a lock: adaptive routing reads them,
// every finished task run adds one outcome.

import fs from "node:fs";
import path from "node:path";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { dataRoot } from "../../lib/state.ts";
import { EMPTY_STATS, recordOutcome, RoutingStats as RoutingStatsFile, type TaskType } from "../domain/routing.ts";
import type { LockTimeoutError, StateError } from "../errors.ts";
import { writeJsonAtomic } from "../fs.ts";
import { FileLock, FileLockLive } from "./FileLock.ts";

export const ROUTING_STATS_FILE = "routing-stats.json";

export const routingStatsPath = (): string => path.join(dataRoot(), ROUTING_STATS_FILE);

export class RoutingStats extends Context.Service<RoutingStats, {
  /** The recorded outcomes; a missing or unreadable file is empty. */
  readonly read: Effect.Effect<RoutingStatsFile>;
  /** Add one outcome of a model on a type of task. */
  readonly record: (model: string, type: TaskType, ok: boolean) => Effect.Effect<void, StateError | LockTimeoutError>;
}>()("opencode/RoutingStats") {}

const decode = Schema.decodeUnknownOption(RoutingStatsFile);

const readFile = (file: string): RoutingStatsFile => {
  try {
    return Option.getOrElse(decode(JSON.parse(fs.readFileSync(file, "utf8"))), () => EMPTY_STATS);
  } catch {
    return EMPTY_STATS;
  }
};

export const RoutingStatsLive = Layer.effect(RoutingStats, Effect.gen(function* () {
  const locks = yield* FileLock;
  return {
    read: Effect.sync(() => readFile(routingStatsPath())),
    record: (model, type, ok) =>
      Effect.scoped(Effect.gen(function* () {
        const file = routingStatsPath();
        yield* locks.lock(`${file}.lock`);
        yield* Effect.uninterruptible(writeJsonAtomic(file, recordOutcome(readFile(file), model, type, ok)));
      })),
  };
}));

export const RoutingStatsWithLock = RoutingStatsLive.pipe(Layer.provide(FileLockLive));

/** The outcomes for promise-based callers (the task job hook in src/lib). */
export const readRoutingStats = (): Promise<RoutingStatsFile> =>
  Effect.runPromise(Effect.flatMap(RoutingStats, (stats) => stats.read).pipe(Effect.provide(RoutingStatsWithLock)));

export const recordRoutingOutcome = (model: string, type: TaskType, ok: boolean): Promise<void> =>
  Effect.runPromise(Effect.flatMap(RoutingStats, (stats) => stats.record(model, type, ok)).pipe(Effect.provide(RoutingStatsWithLock)));
