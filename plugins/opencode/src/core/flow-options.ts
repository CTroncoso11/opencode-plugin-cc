// Option helpers shared by tdd, fanout-split and judge.

import { Effect } from "effect";
import { readPrompt } from "../lib/args.ts";
import { UsageError, type CompanionFailure } from "./errors.ts";
import { legacy } from "./legacy.ts";

interface Limits {
  readonly "max-cost"?: string | undefined;
  readonly "max-steps"?: string | undefined;
  readonly timeout?: string | undefined;
}

/** The task flags of --max-cost, --max-steps and --timeout; `task` checks their values. */
export function limitFlags(options: Limits): string[] {
  return (["max-cost", "max-steps", "timeout"] as const).flatMap((name) => (options[name] === undefined ? [] : [`--${name}`, options[name]]));
}

/** The text of a command: its words, or --prompt-file. */
export const promptText = (
  options: Readonly<Record<string, unknown>>,
  positional: ReadonlyArray<string>,
  what: string,
): Effect.Effect<string, CompanionFailure> =>
  Effect.gen(function* () {
    const text = yield* legacy(() => readPrompt(options, positional));
    if (!text) return yield* new UsageError({ message: `No ${what}. Pass it as text or with --prompt-file <path>.` });
    return text;
  });

/** A whole number of 1 or more from an option; the default when it is absent. */
export const countOption = (name: string, value: string | undefined, fallback: number): Effect.Effect<number, UsageError> => {
  const count = value === undefined ? fallback : Number(value);
  return Number.isInteger(count) && count >= 1 ? Effect.succeed(count) : Effect.fail(new UsageError({ message: `--${name} must be a whole number of 1 or more.` }));
};
