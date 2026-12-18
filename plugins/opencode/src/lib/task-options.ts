import type { OptionSchema } from "./args.ts";
import { jobLabels } from "./job-labels.ts";

/** The base options of `task`; the packs add theirs with extendOptions. `run`, `followup` and the flows share them. */
export const TASK_SCHEMA: OptionSchema = {
  valueOptions: ["model", "agent", "prompt-file", "resume-job", "max-wait", "name"],
  booleanOptions: ["write", "background", "wait", "resume-last", "fresh", "progress", "quiet"],
  listOptions: ["tag"],
  validators: [(options) => void jobLabels(options)],
};
