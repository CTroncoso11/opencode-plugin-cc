// The options of every `costs` subcommand.

import { defineOptions, Flag, List, Value, type OptionsOf } from "../domain/options.ts";

export const EstimateOptions = defineOptions({
  json: Flag, kind: Value, model: Value, file: List, "prompt-file": Value, "output-tokens": Value, base: Value,
});
export const DryRunOptions = defineOptions({
  json: Flag, model: Value, file: List, "prompt-file": Value, "output-tokens": Value, task: List, "tasks-file": Value, models: List,
});
export const BudgetOptions = defineOptions({ json: Flag, check: Flag, "set-weekly": Value, "set-monthly": Value, scope: Value });
export const ReportOptions = defineOptions({ json: Flag, csv: Flag, all: Flag, days: Value, since: Value, by: Value, out: Value });
export const WizardOptions = defineOptions({ json: Flag, provider: Value, search: Value, apply: List, "apply-suggested": Flag, scope: Value, limit: Value });
export const BatchOptions = defineOptions({
  json: Flag, all: Flag, kind: Value, model: Value, "diff-file": List, file: List, base: Value, focus: Value, "prompt-file": Value,
});
export const BillingOptions = defineOptions({ json: Flag, days: Value, since: Value });

export type EstimateFlags = OptionsOf<typeof EstimateOptions>;
export type DryRunFlags = OptionsOf<typeof DryRunOptions>;
export type BudgetFlags = OptionsOf<typeof BudgetOptions>;
export type ReportFlags = OptionsOf<typeof ReportOptions>;
export type WizardFlags = OptionsOf<typeof WizardOptions>;
export type BatchFlags = OptionsOf<typeof BatchOptions>;
export type BillingFlags = OptionsOf<typeof BillingOptions>;
