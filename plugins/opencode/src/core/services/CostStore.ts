import fs from "node:fs";
import path from "node:path";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { dataRoot } from "../../lib/state.ts";
import { BatchFile } from "../domain/batch.ts";
import { AlertFile } from "../domain/cost-budget.ts";
import type { StateError } from "../errors.ts";
import { writeJsonAtomic } from "../fs.ts";

export const ALERTS_FILE = "budget-alerts.json";
export const BATCHES_FILE = "batches.json";

const readFile = <A, I>(schema: Schema.Codec<A, I>, file: string): Option.Option<A> => {
  try {
    return Schema.decodeUnknownOption(schema)(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return Option.none();
  }
};

/** The budget alerts already raised; a missing or unreadable file is none. */
export class AlertStore extends Context.Service<AlertStore, {
  readonly read: Effect.Effect<AlertFile>;
  readonly write: (alerts: AlertFile) => Effect.Effect<void, StateError>;
}>()("opencode/AlertStore") {}

export const AlertStoreLive = Layer.sync(AlertStore, () => {
  const file = path.join(dataRoot(), ALERTS_FILE);
  return {
    read: Effect.sync(() => Option.getOrElse(readFile(AlertFile, file), () => ({}))),
    write: (alerts) => writeJsonAtomic(file, alerts),
  };
});

/** The submitted batches; a missing or unreadable file is none. */
export class BatchStore extends Context.Service<BatchStore, {
  readonly read: Effect.Effect<BatchFile>;
  readonly write: (file: BatchFile) => Effect.Effect<void, StateError>;
}>()("opencode/BatchStore") {}

export const BatchStoreLive = Layer.sync(BatchStore, () => {
  const file = path.join(dataRoot(), BATCHES_FILE);
  return {
    read: Effect.sync(() => Option.getOrElse(readFile(BatchFile, file), () => ({ batches: [] }))),
    write: (batches) => writeJsonAtomic(file, batches),
  };
});
