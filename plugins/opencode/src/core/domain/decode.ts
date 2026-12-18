import { Effect, Option, Schema } from "effect";

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

export const asRecord = (raw: unknown): Readonly<Record<string, unknown>> | undefined => Option.getOrUndefined(decodeRecord(raw));

/**
 * A lenient decoder for records that several companion versions write: a
 * known field that does not match its schema is left out, unknown keys pass
 * through, and a value that is not an object, or lacks a required field, is
 * none.
 */
type Field = Schema.Struct.Fields[string] & { readonly DecodingServices: never };

export function lenientDecoder<const Fields extends Readonly<Record<string, Field>>>(fields: Fields) {
  const whole = Schema.decodeUnknownOption(
    Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]),
  );
  const checks = Object.entries(fields).map(([key, field]) => [key, Schema.decodeUnknownOption(Schema.Struct({ [key]: field }))] as const);
  return (raw: unknown) => {
    const record = asRecord(raw);
    if (record === undefined) return whole(raw);
    const valid: Record<string, unknown> = { ...record };
    for (const [key, check] of checks) {
      if (key in valid && Option.isNone(check(valid))) delete valid[key];
    }
    return whole(valid);
  };
}

/** An optional nested field that is left out when it does not decode, so its parent still decodes. */
export const optionalLenient = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.optional(schema.pipe(Schema.catchDecoding(() => Effect.succeedNone)));
