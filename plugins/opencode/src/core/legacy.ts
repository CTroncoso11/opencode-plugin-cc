// Calls into the promise-based modules of src/lib, from Effect.

import { Effect, Schema } from "effect";
import type { OptionSchema } from "../lib/args.ts";
import { commandContext, type CommandContext, type StartsJob } from "../lib/cli.ts";
import { loadExtensions } from "../lib/extensions.ts";
import { withRunSignal } from "../lib/run-signal.ts";
import type { OptionSpec } from "./domain/options.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "./errors.ts";
import { settledPromise } from "./promise.ts";

/** A synchronous call that may throw a CompanionError. */
export const legacy = <A>(run: () => A): Effect.Effect<A, CompanionFailure> => Effect.try({ try: run, catch: fromLegacy });

/**
 * An asynchronous call that may reject with a CompanionError. Interruption
 * aborts the run signal of the code it starts (a task run deep inside is
 * interrupted too) and waits until that code has settled.
 */
export const legacyPromise = <A>(run: () => Promise<A>): Effect.Effect<A, CompanionFailure> =>
  settledPromise((signal) => withRunSignal(signal, run), fromLegacy);

/** Load the extension packs: their report sections, job hooks, option extensions and job listeners. */
export const loadPacks: Effect.Effect<void, CompanionFailure> = legacyPromise(loadExtensions);

export interface ExtendedInput<Options> {
  /** The options typed by the command's spec; `raw` keeps every parsed option, in argument order. */
  readonly options: Options;
  readonly raw: CommandContext["options"];
  readonly positional: CommandContext["positional"];
  readonly workspace: string;
}

/**
 * Parse a subcommand's arguments with src/lib/args.ts (the packs'
 * extra options and validators included), then type them with its spec.
 */
export const extendedCommandInput = <Options>(
  argv: ReadonlyArray<string>,
  spec: OptionSpec<Options>,
  schema: OptionSchema,
  command: string,
  { startsJob = false }: { readonly startsJob?: StartsJob } = {},
): Effect.Effect<ExtendedInput<Options>, CompanionFailure> =>
  Effect.gen(function* () {
    const context = yield* legacyPromise(() => commandContext(argv, schema, command, { startsJob }));
    const options = yield* Schema.decodeUnknownEffect(spec.schema)(context.options).pipe(
      Effect.mapError((error) => new UsageError({ message: error.message })),
    );
    return { options, raw: context.options, positional: context.positional, workspace: context.workspace };
  });
