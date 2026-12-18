// Open a URL or a file with the desktop's default application, or run a program that shows it.

import { Effect } from "effect";
import { openerFor } from "./domain/opener.ts";
import { CommandFailedError } from "./errors.ts";
import { CompanionConfig } from "./services/CompanionConfig.ts";
import { Process } from "./services/Process.ts";

/** Run `command` and fail with `failure` when it does not exit 0. */
export const runShowing = (command: string, args: ReadonlyArray<string>, failure: string) =>
  Effect.gen(function* () {
    const result = yield* (yield* Process).run(command, args);
    if (result.exitCode !== 0) return yield* new CommandFailedError({ message: `${failure}${result.stderr.trim() ? `: ${result.stderr.trim()}` : ""}` });
  });

/** Open `target` (a URL or a file path) with its default application. */
export const openTarget = (target: string) =>
  Effect.gen(function* () {
    const { command, args } = openerFor((yield* CompanionConfig).platform, target);
    yield* runShowing(command, args, `Could not open ${target}`);
  });
