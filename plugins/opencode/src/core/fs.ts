// File writes for the Effect core: atomic JSON writes and line appends whose transient
// Windows errors are retried on a Schedule, so TestClock drives the waits.

import fs from "node:fs";
import path from "node:path";
import { Effect, Schedule } from "effect";
import { appendLine, isTransientFileError, jsonText, RETRY_ATTEMPTS, RETRY_DELAY_MS, temporaryPath } from "../lib/fs.ts";
import { appendLogLine } from "../lib/log-rotation.ts";
import { messageOf, StateError } from "./errors.ts";

const TRANSIENT_RETRY = Schedule.spaced(`${RETRY_DELAY_MS} millis`).pipe(Schedule.upTo({ times: RETRY_ATTEMPTS - 1 }));

const fileOperation = <A>(run: () => A): Effect.Effect<A, StateError> =>
  Effect.try({ try: run, catch: (cause) => new StateError({ message: messageOf(cause), cause }) }).pipe(
    Effect.retry({ schedule: TRANSIENT_RETRY, while: (error) => isTransientFileError(error.cause) }),
  );

/** Write a text file atomically: a unique temporary file, then a rename over the target. */
export const writeTextAtomic = (filePath: string, text: string): Effect.Effect<void, StateError> =>
  Effect.gen(function* () {
    const tmp = temporaryPath(filePath);
    yield* fileOperation(() => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tmp, text, "utf8");
    });
    yield* fileOperation(() => fs.renameSync(tmp, filePath)).pipe(
      Effect.tapError(() => Effect.sync(() => fs.rmSync(tmp, { force: true }))),
    );
  });

/** Write a JSON file atomically. */
export const writeJsonAtomic = (filePath: string, data: unknown): Effect.Effect<void, StateError> => writeTextAtomic(filePath, jsonText(data));

/** Append one line to a job log, rotating the log first when it is full. */
export const appendLogFileLine = (filePath: string, line: string): Effect.Effect<void, StateError> =>
  fileOperation(() => appendLogLine(filePath, line));

/** Append one line to a file, creating its folder. */
export const appendFileLine = (filePath: string, line: string): Effect.Effect<void, StateError> =>
  fileOperation(() => appendLine(filePath, line));
