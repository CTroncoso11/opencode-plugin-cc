import { Effect, Schema } from "effect";
import { parseArgs } from "../lib/args.ts";
import { fromLegacy, UsageError, type CompanionFailure } from "./errors.ts";
import type { OptionSpec } from "./domain/options.ts";
import { Workspace } from "./services/Workspace.ts";

export { defineOptions, Flag, FlagOrValue, List, Value, type OptionsOf, type OptionSpec } from "./domain/options.ts";

export interface CommandInput<Options> {
  readonly options: Options;
  readonly positional: ReadonlyArray<string>;
  readonly workspace: string;
}

/** Parse a subcommand's arguments with its spec and resolve its workspace (--cwd or --workspace). */
export const commandInput = <Options extends { readonly cwd?: string | undefined; readonly workspace?: string | undefined }>(
  argv: ReadonlyArray<string>,
  spec: OptionSpec<Options>,
): Effect.Effect<CommandInput<Options>, CompanionFailure, Workspace> =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({ try: () => parseArgs(argv, spec), catch: fromLegacy });
    const options = yield* Schema.decodeUnknownEffect(spec.schema)(parsed.options).pipe(
      Effect.mapError((error) => new UsageError({ message: error.message })),
    );
    const workspace = yield* (yield* Workspace).resolve(options.cwd ?? options.workspace);
    return { options, positional: parsed.positional, workspace };
  });
