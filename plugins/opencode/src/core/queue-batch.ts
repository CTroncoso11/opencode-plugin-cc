// Batching of small queued tasks (`batch.enabled`): when a queued task ends,
// the next small queued task is set to continue its OpenCode session, up to
// `batch.maxTasks` tasks per session. Each task keeps its own job, status and
// result; the shared session saves the session start and warms the provider cache.

import { Effect, Layer, Option, Schema } from "effect";
import { queueFile, readQueue } from "../lib/queue.ts";
import { batchable } from "./domain/prompt-pack.ts";
import type { CompanionFailure } from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { FileLock, FileLockLive } from "./services/FileLock.ts";
import { Settings, SettingsLive } from "./services/Settings.ts";

export const BatchMark = Schema.Struct({ sessionId: Schema.String, index: Schema.Number });
export type BatchMark = typeof BatchMark.Type;

export const batchMarkOf = (request: Readonly<Record<string, unknown>>): Option.Option<BatchMark> =>
  Schema.decodeUnknownOption(BatchMark)(request["batch"]);

export interface FinishedQueuedTask {
  readonly workspace: string;
  readonly sessionId: string;
  /** The position of the finished task in its session's batch; 0 for the first. */
  readonly index: number;
  /** The finished task may share its session: it was small and ran in the workspace. */
  readonly shareable: boolean;
}

/** Hand the finished task's session to the next queued task; the batch mark it gets, if any. */
export const chainNextQueued = ({ workspace, sessionId, index, shareable }: FinishedQueuedTask): Effect.Effect<Option.Option<BatchMark>, CompanionFailure, FileLock | Settings> =>
  Effect.gen(function* () {
    const { batch } = yield* (yield* Settings).get(workspace);
    const maxTasks = batch.maxTasks ?? 10;
    if (!batch.enabled || !shareable || index + 1 >= maxTasks) return Option.none<BatchMark>();
    return yield* Effect.scoped(Effect.gen(function* () {
      const file = queueFile(workspace);
      yield* (yield* FileLock).lock(`${file}.lock`);
      const queue = readQueue(workspace);
      const at = queue.items.findIndex((item) => item.status === "queued");
      const next = queue.items[at];
      if (!next || !batchable(next.request)) return Option.none<BatchMark>();
      const mark: BatchMark = { sessionId, index: index + 1 };
      queue.items[at] = { ...next, request: { ...next.request, resumeSessionId: sessionId, batch: mark } };
      yield* writeJsonAtomic(file, queue);
      return Option.some(mark);
    }));
  });

/** batchMarkOf for the promise-based job hooks. */
export const batchMarkOrNull = (request: Readonly<Record<string, unknown>>): BatchMark | null => Option.getOrNull(batchMarkOf(request));

/** chainNextQueued for the promise-based job hooks. */
export const chainNextQueuedPromise = (finished: FinishedQueuedTask): Promise<BatchMark | null> =>
  Effect.runPromise(chainNextQueued(finished).pipe(Effect.map(Option.getOrNull), Effect.provide(Layer.mergeAll(FileLockLive, SettingsLive))));
