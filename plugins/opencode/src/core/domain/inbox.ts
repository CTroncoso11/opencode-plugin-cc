import { Schema } from "effect";

export { WAITING_STATUS } from "../../lib/inbox.ts";

export const InboxOption = Schema.Struct({ value: Schema.String, label: Schema.String, description: Schema.NullOr(Schema.String) });

export const InboxField = Schema.Struct({
  key: Schema.String,
  type: Schema.String,
  title: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  required: Schema.Boolean,
  options: Schema.Array(InboxOption),
  custom: Schema.Boolean,
  url: Schema.optional(Schema.String),
});
export type InboxField = typeof InboxField.Type;

/** A question or form OpenCode waits on. */
export const FormItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["question", "form"]),
  title: Schema.String,
  fields: Schema.Array(InboxField),
});
export type FormItem = typeof FormItem.Type;

/** A permission request OpenCode waits on. */
export const PermissionItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literal("permission"),
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  save: Schema.Array(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type PermissionItem = typeof PermissionItem.Type;

/** One entry of `job.inbox`, answered with the `answer` subcommand. */
export const InboxItem = Schema.Union([FormItem, PermissionItem]);
export type InboxItem = typeof InboxItem.Type;
