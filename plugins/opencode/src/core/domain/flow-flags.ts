// The options of the flow, tdd, fanout-split and judge subcommands.

import { defineOptions, Flag, Value, type OptionsOf } from "./options.ts";

const MODEL_AND_LIMITS = { model: Value, "max-cost": Value, "max-steps": Value, timeout: Value } as const;

export const FlowOptions = defineOptions({ json: Flag, "dry-run": Flag });
export const TddOptions = defineOptions({
  ...MODEL_AND_LIMITS, verify: Value, "verify-retries": Value, "test-model": Value, "prompt-file": Value, title: Value, apply: Flag, json: Flag,
});
export const FanoutSplitOptions = defineOptions({
  ...MODEL_AND_LIMITS, "planner-model": Value, "max-tasks": Value, verify: Value, apply: Flag, background: Flag, "dry-run": Flag, "prompt-file": Value, title: Value, json: Flag,
});
export const JudgeOptions = defineOptions({
  weights: Value, "max-cost": Value, "max-steps": Value, timeout: Value, rubric: Value, "rubric-model": Value, "no-rubric": Flag, pick: Flag, json: Flag,
});

export type FlowFlags = OptionsOf<typeof FlowOptions>;
export type TddFlags = OptionsOf<typeof TddOptions>;
export type FanoutSplitFlags = OptionsOf<typeof FanoutSplitOptions>;
export type JudgeFlags = OptionsOf<typeof JudgeOptions>;
