// Changes to a workspace's queue file, made under its lock.

import { Effect } from "effect";
import { queueFile, readQueue, reconcileQueue, type QueueFile } from "../lib/queue.ts";
import { fromLegacy, type CompanionFailure } from "./errors.ts";
import { writeJsonAtomic } from "./fs.ts";
import { FileLock } from "./services/FileLock.ts";
import { nowIso } from "./time.ts";

/**
 * Read, change and write the queue file under its lock; the lock is dropped
 * on interruption too. A failed change writes nothing.
 */
export const changeQueue = <A, E>(workspace: string, change: (queue: QueueFile, now: string) => Effect.Effect<A, E>): Effect.Effect<A, E | CompanionFailure, FileLock> =>
  Effect.scoped(Effect.gen(function* () {
    const file = queueFile(workspace);
    yield* (yield* FileLock).lock(`${file}.lock`);
    const now = yield* nowIso;
    const queue = readQueue(workspace);
    const result = yield* change(queue, now);
    yield* Effect.uninterruptible(writeJsonAtomic(file, queue));
    return result;
  }));

export const modifyQueue = <A>(workspace: string, change: (queue: QueueFile, now: string) => A): Effect.Effect<A, CompanionFailure, FileLock> =>
  changeQueue(workspace, (queue, now) => Effect.try({ try: () => change(queue, now), catch: fromLegacy }));

/**
 * Take a stopped runner off the queue and bring its items in line with their
 * jobs. A runner that was killed (always the case on Windows) cannot do it.
 */
export const releaseStoppedRunner = (workspace: string, runnerId: string) =>
  modifyQueue(workspace, (queue, now) => {
    if (queue.runner === runnerId) queue.runner = null;
    reconcileQueue(workspace, queue, now);
  }).pipe(Effect.ignore);
