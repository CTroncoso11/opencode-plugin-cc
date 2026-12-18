// The model list of the OpenCode server, as `models` and `config` read it.

import { Schema } from "effect";

/** One price tier of a model, USD per 1M tokens; a missing price reads as free, like a zero one. */
export const ModelCost = Schema.Struct({
  input: Schema.optional(Schema.Number),
  output: Schema.optional(Schema.Number),
  cache: Schema.optional(Schema.Struct({ read: Schema.optional(Schema.Number), write: Schema.optional(Schema.Number) })),
  tier: Schema.optional(Schema.Unknown),
});
export type ModelCost = typeof ModelCost.Type;

/** The fields of a listed model the companion uses; a field that does not decode is left out. */
export const ModelEntryFields = {
  id: Schema.String,
  providerID: Schema.String,
  modelID: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  enabled: Schema.optional(Schema.Boolean),
  type: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Struct({ context: Schema.optional(Schema.Number), output: Schema.optional(Schema.Number) })),
  cost: Schema.optional(Schema.Array(ModelCost)),
  variants: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String }))),
} satisfies Schema.Struct.Fields;

export const ModelEntry = Schema.Struct(ModelEntryFields);
export type ModelEntry = typeof ModelEntry.Type;

/** The server's models for a directory and its default model. */
export interface ModelCatalog {
  readonly models: ReadonlyArray<ModelEntry>;
  /** How many models the server listed, `models` plus the ones that did not decode. */
  readonly listed: number;
  /** False when the list was still changing after the last read. */
  readonly complete: boolean;
  /** "provider/model[#variant]", or null when the server has none or cannot say. */
  readonly serverDefault: string | null;
}
