// The options of every subcommand, the extension packs' flags included, as
// one Schema per subcommand. A subcommand ported to Effect parses its argv
// with its spec here (commandInput in cli.ts), so every group reads the same
// option names and types.

import { defineOptions, Flag, FlagOrValue, List, Value, type OptionsOf } from "./options.ts";

const REPORT = { summary: Flag, full: Flag } as const;
const LIMITS = { "max-cost": Value, "max-steps": Value, "max-files": Value, "max-lines": Value, timeout: Value } as const;
const SAFETY = { isolate: Flag, "allow-protected": Flag, "allow-secrets": Flag, "allow-path": List } as const;
const SESSION = {
  write: Flag, background: Flag, wait: Flag, "resume-last": Flag, fresh: Flag,
  model: Value, agent: Value, "prompt-file": Value, "resume-job": Value, "max-wait": Value,
} as const;
const VERIFY = { verify: Value, "verify-retries": Value } as const;
const PARENT = { base: Value, title: Value, verify: Value, setup: Value, "max-wait": Value, "job-id": Value, background: Flag } as const;

export const SetupOptions = defineOptions({ json: Flag, "enable-review-gate": Flag, "disable-review-gate": Flag });
export const StatusOptions = defineOptions({ json: Flag, all: Flag, status: Value, title: Value, limit: Value });
export const ResultOptions = defineOptions({ ...REPORT });
export const WaitAndResultOptions = defineOptions({ json: Flag, ...REPORT, "max-wait": Value });
export const CancelOptions = defineOptions({});
export const HealOptions = defineOptions({ json: Flag, "dry-run": Flag, all: Flag });
export const DoctorOptions = defineOptions({ json: Flag, fix: Flag, verbose: Flag });
export const ConfigOptions = defineOptions({
  json: Flag, "unset-model": Flag, "set-model": Value, set: Value, unset: Value, scope: Value,
});
export const TaskOptions = defineOptions({
  ...SESSION, ...REPORT, ...LIMITS, ...SAFETY, ...VERIFY,
  "plan-first": Flag, approve: Flag, "no-questions": Flag, unattended: Flag, notify: Flag,
  title: Value, recipe: Value, file: List, escalate: FlagOrValue,
});
export const RunOptions = TaskOptions;
export const TaskWorkerOptions = defineOptions({ "job-id": Value });
export const TaskResumeCandidateOptions = defineOptions({ json: Flag });
export const ReviewOptions = defineOptions({
  wait: Flag, background: Flag, adversarial: Flag, "no-cache": Flag, notify: Flag, ...REPORT,
  base: Value, scope: Value, model: Value, "prompt-file": Value, focus: Value, title: Value,
});
export const AnswerOptions = defineOptions({ reject: Flag, json: Flag, item: Value, field: List });
export const ApplyOptions = defineOptions({ keep: Flag, json: Flag });
export const ApproveOptions = defineOptions({
  background: Flag, wait: Flag, model: Value, "prompt-file": Value, "max-wait": Value, ...VERIFY,
});
export const BestOfOptions = defineOptions({ ...PARENT, models: List });
export const CostOptions = defineOptions({ json: Flag, all: Flag, days: Value, since: Value });
export const DiscardOptions = defineOptions({ json: Flag });
export const FanoutOptions = defineOptions({ ...PARENT, apply: Flag, "tasks-file": Value, concurrency: Value, task: List });
export const FollowupOptions = defineOptions({ ...SESSION });
export const ModelsOptions = defineOptions({ json: Flag, all: Flag, provider: Value, search: Value });
export const PruneOptions = defineOptions({ "dry-run": Flag, all: Flag, json: Flag, days: Value, "max-jobs": Value });
export const QueueOptions = defineOptions({
  json: Flag, wait: Flag, "stop-on-failure": Flag, all: Flag, title: Value, verify: Value, "max-wait": Value, "job-id": Value,
});
export const StatuslineOptions = defineOptions({ json: Flag, all: Flag });
export const SyncRulesOptions = defineOptions({ check: Flag, "dry-run": Flag, remove: Flag, json: Flag, target: Value, source: List });
export const UndoOptions = defineOptions({ "dry-run": Flag, json: Flag });

export type SetupFlags = OptionsOf<typeof SetupOptions>;
export type StatusFlags = OptionsOf<typeof StatusOptions>;
export type ResultFlags = OptionsOf<typeof ResultOptions>;
export type WaitAndResultFlags = OptionsOf<typeof WaitAndResultOptions>;
export type HealFlags = OptionsOf<typeof HealOptions>;
export type DoctorFlags = OptionsOf<typeof DoctorOptions>;
export type ConfigFlags = OptionsOf<typeof ConfigOptions>;
export type TaskFlags = OptionsOf<typeof TaskOptions>;
export type ReviewFlags = OptionsOf<typeof ReviewOptions>;
export type AnswerFlags = OptionsOf<typeof AnswerOptions>;
export type ApplyFlags = OptionsOf<typeof ApplyOptions>;
export type ApproveFlags = OptionsOf<typeof ApproveOptions>;
export type BestOfFlags = OptionsOf<typeof BestOfOptions>;
export type CostFlags = OptionsOf<typeof CostOptions>;
export type DiscardFlags = OptionsOf<typeof DiscardOptions>;
export type FanoutFlags = OptionsOf<typeof FanoutOptions>;
export type FollowupFlags = OptionsOf<typeof FollowupOptions>;
export type ModelsFlags = OptionsOf<typeof ModelsOptions>;
export type PruneFlags = OptionsOf<typeof PruneOptions>;
export type QueueFlags = OptionsOf<typeof QueueOptions>;
export type StatuslineFlags = OptionsOf<typeof StatuslineOptions>;
export type SyncRulesFlags = OptionsOf<typeof SyncRulesOptions>;
export type UndoFlags = OptionsOf<typeof UndoOptions>;
