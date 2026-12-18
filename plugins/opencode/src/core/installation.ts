import { Effect } from "effect";
import { Process } from "./services/Process.ts";

/** The output of `opencode --version`; null when it fails. */
export const opencodeVersion = (binary: string) =>
  Effect.gen(function* () {
    const result = yield* (yield* Process).run(binary, ["--version"]);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  });
