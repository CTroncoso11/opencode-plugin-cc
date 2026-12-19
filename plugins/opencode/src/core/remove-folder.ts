// Remove a folder; on Windows a file another process holds open fails the
// removal for a moment, so a busy folder is tried again.

import fs from "node:fs/promises";
import { type Duration, Effect, Schedule } from "effect";
import { errorCode } from "../lib/errors.ts";
import { gitError } from "./errors.ts";

const BUSY: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"]);

export interface RemoveRetry {
  /** How many more times to try after the first. */
  readonly retries: number;
  readonly every: Duration.Input;
}

/** Remove a folder and everything in it; a missing folder is not an error. */
export const removeFolder = (folder: string, { retries, every }: RemoveRetry) =>
  Effect.tryPromise({ try: () => fs.rm(folder, { recursive: true, force: true }), catch: (cause) => cause }).pipe(
    Effect.retry({ schedule: Schedule.spaced(every), times: retries, while: (cause) => BUSY.has(errorCode(cause) ?? "") }),
    Effect.mapError(gitError),
  );
