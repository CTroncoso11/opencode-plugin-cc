import { Effect, Schema } from "effect";
import { parseArgs } from "../../scripts/lib/args.mjs";
import { fromLegacy, UsageError, type CompanionFailure } from "./errors.ts";
import { Workspace } from "./services/Workspace.ts";

export const Flag = Schema.optional(Schema.Literal(true));
export const Value = Schema.optional(Schema.String);
type OptionField = typeof Flag | typeof Value;

const WORKSPACE_OPTIONS = { cwd: Value, workspace: Value };

/** The options of one subcommand: `--name` flags and `--name <value>` options. */
export function defineOptions<const Fields extends Record<string, OptionField>>(fields: Fields) {
  const names = Object.keys(fields);
  return {
    schema: Schema.Struct({ ...fields, ...WORKSPACE_OPTIONS }),
    booleanOptions: names.filter((name) => fields[name] === Flag),
    valueOptions: names.filter((name) => fields[name] === Value),
  };
}

export interface CommandInput<Options> {
  readonly options: Options;
  readonly positional: ReadonlyArray<string>;
  readonly workspace: string;
}

/** Parse a subcommand's arguments and resolve its workspace (--cwd or --workspace). */
export const commandInput = <Options extends { readonly cwd?: string | undefined; readonly workspace?: string | undefined }>(
  argv: ReadonlyArray<string>,
  spec: {
    readonly schema: Schema.Codec<Options, unknown>;
    readonly booleanOptions: ReadonlyArray<string>;
    readonly valueOptions: ReadonlyArray<string>;
  },
): Effect.Effect<CommandInput<Options>, CompanionFailure, Workspace> =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: () => parseArgs([...argv], { booleanOptions: [...spec.booleanOptions], valueOptions: [...spec.valueOptions] }),
      catch: fromLegacy,
    });
    const options = yield* Schema.decodeUnknownEffect(spec.schema)(parsed.options).pipe(
      Effect.mapError((error) => new UsageError({ message: error.message })),
    );
    const workspace = yield* (yield* Workspace).resolve(options.cwd ?? options.workspace);
    return { options, positional: parsed.positional, workspace };
  });
