import fs from "node:fs";
import path from "node:path";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { dataRoot } from "../../lib/state.ts";
import { BatchFile } from "../domain/batch.ts";
import { AlertFile } from "../domain/cost-budget.ts";
import type { LockTimeoutError, StateError } from "../errors.ts";
import { writeJsonAtomic } from "../fs.ts";
import { lockFile } from "./FileLock.ts";

export const ALERTS_FILE = "budget-alerts.json";
export const BATCHES_FILE = "batches.json";

const readFile = <A, I>(schema: Schema.Codec<A, I>, file: string): Option.Option<A> => {
  try {
    return Schema.decodeUnknownOption(schema)(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return Option.none();
  }
};

/** Read, change and write a file under its lock, so two processes never lose each other's change. */
const updateLocked = <A, I>(schema: Schema.Codec<A, I>, file: string, empty: A, change: (current: A) => A): Effect.Effect<void, StateError | LockTimeoutError> =>
  Effect.scoped(Effect.gen(function* () {
    yield* lockFile(`${file}.lock`);
    yield* Effect.uninterruptible(writeJsonAtomic(file, change(Option.getOrElse(readFile(schema, file), () => empty))));
  }));

/** The budget alerts already raised; a missing or unreadable file is none. */
export class AlertStore extends Context.Service<AlertStore, {
  readonly read: Effect.Effect<AlertFile>;
  readonly update: (change: (alerts: AlertFile) => AlertFile) => Effect.Effect<void, StateError | LockTimeoutError>;
}>()("opencode/AlertStore") {}

export const AlertStoreLive = Layer.sync(AlertStore, () => {
  const file = path.join(dataRoot(), ALERTS_FILE);
  return {
    read: Effect.sync(() => Option.getOrElse(readFile(AlertFile, file), () => ({}))),
    update: (change) => updateLocked(AlertFile, file, {}, change),
  };
});

/** The submitted batches; a missing or unreadable file is none. */
export class BatchStore extends Context.Service<BatchStore, {
  readonly read: Effect.Effect<BatchFile>;
  readonly update: (change: (file: BatchFile) => BatchFile) => Effect.Effect<void, StateError | LockTimeoutError>;
}>()("opencode/BatchStore") {}

export const BatchStoreLive = Layer.sync(BatchStore, () => {
  const file = path.join(dataRoot(), BATCHES_FILE);
  return {
    read: Effect.sync(() => Option.getOrElse(readFile(BatchFile, file), () => ({ batches: [] }))),
    update: (change) => updateLocked(BatchFile, file, { batches: [] }, change),
  };
});
