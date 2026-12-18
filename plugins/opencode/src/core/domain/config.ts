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
export const Budgets = Schema.Struct({
  dailyUSD: Schema.optional(Schema.Number),
  perJobUSD: Schema.optional(Schema.Number),
  weeklyUSD: Schema.optional(Schema.Number),
  monthlyUSD: Schema.optional(Schema.Number),
  alertPercents: Schema.optional(Schema.Array(Count)),
});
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

export const EstimateSettings = Schema.Struct({
  warnUSD: Schema.optional(Schema.Number),
  warnTokens: Schema.optional(Count),
  outputTokens: Schema.optional(Count),
});
export const FallbackPrice = Schema.Struct({
  model: Schema.String,
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.optional(Schema.Number),
  cacheWrite: Schema.optional(Schema.Number),
});
export const PricingSettings = Schema.Struct({ ttlMs: Schema.optional(Count), fallback: Schema.optional(Schema.Array(FallbackPrice)) });
export const RoutingSettings = Schema.Struct({
  cheapFirst: Schema.optional(Schema.Boolean),
  cheapModel: Schema.optional(ModelRef),
  reviewSmallModel: Schema.optional(ModelRef),
  reviewLargeModel: Schema.optional(ModelRef),
  reviewLargeLines: Schema.optional(Count),
  planModel: Schema.optional(ModelRef),
  buildModel: Schema.optional(ModelRef),
  fallback: Schema.optional(Schema.Array(Schema.String)),
  adaptive: Schema.optional(Schema.Boolean),
  localModel: Schema.optional(ModelRef),
  warnDisagreement: Schema.optional(Schema.Boolean),
});
export const SessionSettings = Schema.Struct({ sticky: Schema.optional(Schema.Boolean), stickyTtlMs: Schema.optional(Count) });
export const CacheSettings = Schema.Struct({ resultTtlMs: Schema.optional(Count) });
export const PromptSettings = Schema.Struct({
  maxChars: Schema.optional(Count),
  maxFileBytes: Schema.optional(Count),
  maxFiles: Schema.optional(Count),
  inputTokenBudget: Schema.optional(Count),
});
export const CodegraphSettings = Schema.Struct({ enabled: Schema.optional(Schema.Boolean) });
export const VerifySettings = Schema.Struct({ relatedTests: Schema.optional(Schema.Boolean), maxRetries: Schema.optional(Count) });
export const StallAction = Schema.Literals(["warn", "abort"]);
export const StallSettings = Schema.Struct({
  idleMs: Schema.optional(Count),
  repeatLimit: Schema.optional(Count),
  action: Schema.optional(StallAction),
});
export const CheckpointSettings = Schema.Struct({ intervalSteps: Schema.optional(Count) });
export const WorktreePoolSettings = Schema.Struct({ size: Schema.optional(Count) });
export const NOTIFICATION_EVENTS = ["completed", "failed", "stopped", "waiting", "budget"] as const;
export const NotificationEvent = Schema.Literals(NOTIFICATION_EVENTS);
export const NotificationSettings = Schema.Struct({
  ntfy: Schema.optional(Schema.String),
  discord: Schema.optional(Schema.String),
  slack: Schema.optional(Schema.String),
  events: Schema.optional(Schema.Array(NotificationEvent)),
  minSeconds: Schema.optional(Count),
});
export const APPROVAL_ACTIONS = ["allow", "ask", "deny"] as const;
export const ApprovalRule = Schema.Struct({ path: Schema.String, action: Schema.Literals(APPROVAL_ACTIONS) });
export const TeamSettings = Schema.Struct({ configFile: Schema.optional(Schema.String) });
export const BatchSettings = Schema.Struct({ enabled: Schema.optional(Schema.Boolean), maxTasks: Schema.optional(Count) });
/** Names of environment variables that hold billing API keys; the keys themselves are never stored. */
export const BillingSettings = Schema.Struct({
  compare: Schema.optional(Schema.Boolean),
  keys: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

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
  estimate: Schema.optional(EstimateSettings),
  pricing: Schema.optional(PricingSettings),
  routing: Schema.optional(RoutingSettings),
  sessions: Schema.optional(SessionSettings),
  cache: Schema.optional(CacheSettings),
  prompt: Schema.optional(PromptSettings),
  codegraph: Schema.optional(CodegraphSettings),
  verify: Schema.optional(VerifySettings),
  stall: Schema.optional(StallSettings),
  checkpoints: Schema.optional(CheckpointSettings),
  worktreePool: Schema.optional(WorktreePoolSettings),
  notifications: Schema.optional(NotificationSettings),
  approvalRules: Schema.optional(Schema.Array(ApprovalRule)),
  team: Schema.optional(TeamSettings),
  batch: Schema.optional(BatchSettings),
  billing: Schema.optional(BillingSettings),
});
export type ConfigSettings = typeof ConfigSettings.Type;

export type CommandModels = typeof CommandModels.Type;
export type Budgets = typeof Budgets.Type;
export type ConfigLimits = typeof ConfigLimits.Type;
export type GateSettings = typeof GateSettings.Type;
export type Retention = typeof Retention.Type;
export type Recipe = typeof Recipe.Type;
export type ReportMode = typeof ReportMode.Type;
export type EstimateSettings = typeof EstimateSettings.Type;
export type FallbackPrice = typeof FallbackPrice.Type;
export type PricingSettings = typeof PricingSettings.Type;
export type RoutingSettings = typeof RoutingSettings.Type;
export type SessionSettings = typeof SessionSettings.Type;
export type CacheSettings = typeof CacheSettings.Type;
export type PromptSettings = typeof PromptSettings.Type;
export type CodegraphSettings = typeof CodegraphSettings.Type;
export type VerifySettings = typeof VerifySettings.Type;
export type StallAction = typeof StallAction.Type;
export type StallSettings = typeof StallSettings.Type;
export type CheckpointSettings = typeof CheckpointSettings.Type;
export type WorktreePoolSettings = typeof WorktreePoolSettings.Type;
export type NotificationEvent = typeof NotificationEvent.Type;
export type NotificationSettings = typeof NotificationSettings.Type;
export type ApprovalRule = typeof ApprovalRule.Type;
export type TeamSettings = typeof TeamSettings.Type;
export type BatchSettings = typeof BatchSettings.Type;
export type BillingSettings = typeof BillingSettings.Type;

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
  readonly estimate: EstimateSettings;
  readonly pricing: PricingSettings;
  readonly routing: RoutingSettings;
  readonly sessions: SessionSettings;
  readonly cache: CacheSettings;
  readonly prompt: PromptSettings;
  readonly codegraph: CodegraphSettings;
  readonly verify: VerifySettings;
  readonly stall: StallSettings;
  readonly checkpoints: CheckpointSettings;
  readonly worktreePool: WorktreePoolSettings;
  readonly notifications: NotificationSettings;
  readonly approvalRules: ReadonlyArray<ApprovalRule>;
  readonly team: TeamSettings;
  readonly batch: BatchSettings;
  readonly billing: BillingSettings;
}

export type ConfigKey = keyof Config;

export const DAY_MS = 86_400_000;

/** The spend percents of a budget that alert when `budgets.alertPercents` is unset. */
export const DEFAULT_ALERT_PERCENTS: ReadonlyArray<number> = [50, 80, 100];

export const CONFIG_DEFAULTS: Config = Object.freeze<Config>({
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
  estimate: { outputTokens: 2000 },
  pricing: { ttlMs: DAY_MS, fallback: [] },
  routing: { cheapFirst: false, reviewLargeLines: 400, fallback: [], adaptive: false, warnDisagreement: true },
  sessions: { sticky: false, stickyTtlMs: 1_800_000 },
  cache: { resultTtlMs: 0 },
  prompt: {},
  codegraph: { enabled: false },
  verify: { relatedTests: false },
  stall: { idleMs: 300_000, repeatLimit: 5, action: "warn" },
  checkpoints: { intervalSteps: 0 },
  worktreePool: { size: 0 },
  notifications: { events: ["completed", "failed", "stopped"], minSeconds: 30 },
  approvalRules: [],
  team: {},
  batch: { enabled: false, maxTasks: 10 },
  billing: { compare: false, keys: {} },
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
