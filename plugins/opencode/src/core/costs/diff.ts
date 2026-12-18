import { Effect } from "effect";
import { CommandFailedError, UsageError } from "../errors.ts";
import { Process } from "../services/Process.ts";

export const MAX_DIFF_CHARS = 400_000;

/** The changes of the working tree against `base` (default HEAD), as git prints them. */
export const readDiff = (workspace: string, base: string | undefined) =>
  Effect.gen(function* () {
    const args = base ? ["diff", `${base}...HEAD`] : ["diff", "HEAD"];
    const result = yield* (yield* Process).run("git", args, { cwd: workspace });
    if (result.exitCode !== 0) return yield* new CommandFailedError({ message: `git ${args.join(" ")} failed: ${result.stderr.trim()}` });
    return result.stdout;
  });

/** A diff that is not empty and fits what one request may hold. */
export const checkDiff = (diff: string, what: string): Effect.Effect<string, UsageError> => {
  if (diff.trim() === "") return Effect.fail(new UsageError({ message: `${what} has no changes.` }));
  if (diff.length > MAX_DIFF_CHARS) {
    return Effect.fail(new UsageError({ message: `${what} is ${diff.length} characters; a request takes at most ${MAX_DIFF_CHARS}. Review a smaller range with --base.` }));
  }
  return Effect.succeed(diff);
};
