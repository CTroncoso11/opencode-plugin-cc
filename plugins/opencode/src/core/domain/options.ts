import { Schema } from "effect";

/** `--name`: present or absent. */
export const Flag = Schema.optional(Schema.Literal(true));
/** `--name <value>` or `--name=<value>`. */
export const Value = Schema.optional(Schema.String);
/** `--name <value>`, repeatable; the values collect in order. */
export const List = Schema.optional(Schema.Array(Schema.String));
/** `--name` alone, or `--name=<value>`; never takes the next word. */
export const FlagOrValue = Schema.optional(Schema.Union([Schema.Literal(true), Schema.String]));

export type OptionField = typeof Flag | typeof Value | typeof List | typeof FlagOrValue;

const WORKSPACE_OPTIONS = { cwd: Value, workspace: Value };

export interface OptionSpec<Options> {
  readonly schema: Schema.Codec<Options, unknown>;
  readonly booleanOptions: ReadonlyArray<string>;
  readonly valueOptions: ReadonlyArray<string>;
  readonly listOptions: ReadonlyArray<string>;
  readonly optionalValueOptions: ReadonlyArray<string>;
}

const namesOf = (fields: Record<string, OptionField>, kind: OptionField) =>
  Object.keys(fields).filter((name) => fields[name] === kind);

/** The options of one subcommand; `--cwd` and `--workspace` are always added. */
export function defineOptions<const Fields extends Record<string, OptionField>>(fields: Fields) {
  return {
    schema: Schema.Struct({ ...fields, ...WORKSPACE_OPTIONS }),
    booleanOptions: namesOf(fields, Flag),
    valueOptions: namesOf(fields, Value),
    listOptions: namesOf(fields, List),
    optionalValueOptions: namesOf(fields, FlagOrValue),
  };
}

/** The decoded options of a spec made by defineOptions. */
export type OptionsOf<Spec> = Spec extends { readonly schema: Schema.Codec<infer Options, unknown> } ? Options : never;
