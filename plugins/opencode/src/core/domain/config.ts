// Plugin settings: global values in <data dir>/config.json, workspace
// overrides in the workspace state (`state.settings`).

import { Schema } from "effect";

const ModelRef = Schema.NullOr(Schema.String);
const Count = Schema.Number;

export const CommandModels = Schema.Struct({
  task: Schema.optional(ModelRef),
  review: Schema.optional(ModelRef),
  gate: Schema.optional(ModelRef),
  verify: Schema.optional(ModelRef),
});
export const Budgets = Schema.Struct({ dailyUSD: Schema.optional(Schema.Number), perJobUSD: Schema.optional(Schema.Number) });
export const ConfigLimits = Schema.Struct({
  maxFiles: Schema.optional(Count),
  maxLines: Schema.optional(Count),
  maxSteps: Schema.optional(Count),
  timeoutMs: Schema.optional(Count),
});
export const GateSettings = Schema.Struct({ model: Schema.optional(ModelRef), skipUnchanged: Schema.optional(Schema.Boolean) });
export const Retention = Schema.Struct({ days: Schema.optional(Count), maxJobs: Schema.optional(Count) });
export const Recipe = Schema.Struct({ prompt: Schema.String, model: Schema.optional(ModelRef), agent: Schema.optional(Schema.String) });
export const ReportMode = Schema.Literals(["full", "summary"]);

/** The values one scope stores; every key is optional. */
export const ConfigSettings = Schema.Struct({
  defaultModel: Schema.optional(ModelRef),
  profiles: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  commandModels: Schema.optional(CommandModels),
  escalate: Schema.optional(Schema.Array(Schema.String)),
  budgets: Schema.optional(Budgets),
  limits: Schema.optional(ConfigLimits),
  protectedPaths: Schema.optional(Schema.Array(Schema.String)),
  gate: Schema.optional(GateSettings),
  reportMode: Schema.optional(ReportMode),
  notify: Schema.optional(Schema.Boolean),
  retention: Schema.optional(Retention),
  crossReview: Schema.optional(Schema.Boolean),
  recipes: Schema.optional(Schema.Record(Schema.String, Recipe)),
});
export type ConfigSettings = typeof ConfigSettings.Type;

export type CommandModels = typeof CommandModels.Type;
export type Budgets = typeof Budgets.Type;
export type ConfigLimits = typeof ConfigLimits.Type;
export type GateSettings = typeof GateSettings.Type;
export type Retention = typeof Retention.Type;
export type Recipe = typeof Recipe.Type;
export type ReportMode = typeof ReportMode.Type;

/** The merged settings of a workspace: defaults, global values, workspace overrides. */
export interface Config {
  readonly defaultModel: string | null;
  readonly profiles: Readonly<Record<string, string>>;
  readonly commandModels: CommandModels;
  readonly escalate: ReadonlyArray<string>;
  readonly budgets: Budgets;
  readonly limits: ConfigLimits;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly gate: GateSettings;
  readonly reportMode: ReportMode;
  readonly notify: boolean;
  readonly retention: Retention;
  readonly crossReview: boolean;
  readonly recipes: Readonly<Record<string, Recipe>>;
}

export type ConfigKey = keyof Config;

export const CONFIG_DEFAULTS: Config = Object.freeze({
  defaultModel: null,
  profiles: {},
  commandModels: {},
  escalate: [],
  budgets: {},
  limits: {},
  protectedPaths: [],
  gate: { skipUnchanged: true },
  reportMode: "full",
  notify: false,
  retention: { maxJobs: 50 },
  crossReview: false,
  recipes: {},
});

/** The commands with their own model setting (`commandModels`). */
export const ROUTED_COMMANDS = ["task", "review", "gate", "verify"] as const;
export type RoutedCommand = (typeof ROUTED_COMMANDS)[number];

export const GLOBAL_SCOPE = "global";
/** "global", or the workspace path of an override. */
export type ConfigScope = string;

/** Where a command's model came from (`configuredModel`). */
export interface ModelChoice {
  readonly model: string | undefined;
  readonly source: string;
  readonly profile: string | null;
}
