// Control pack: stall detection, checkpoints (--checkpoint-every), the step
// timeline that `history` shows and rolls back, the hand-off hint of a
// stalled job, and the time breakdown of a run. The programs are in
// core/job-hooks/control.ts, the pure core in core/domain/control.ts.

import { controlOf } from "../../core/domain/control.ts";
import { controlLimits, followStep, watchIdle } from "../../core/job-hooks/control.ts";
import { extendOptions } from "../args.ts";
import { usageError } from "../errors.ts";
import { registerJobHook } from "../job-hooks.ts";
import { isWhole } from "../limits.ts";
import { upsertJob } from "../state.ts";
import { registerStepHook } from "../step-hooks.ts";
import { onJobFinished } from "../tracked-jobs.ts";

const COUNT_FLAGS = ["checkpoint-every", "stall-steps"] as const;

extendOptions("task", {
  valueOptions: [...COUNT_FLAGS],
  validate: (options) => {
    for (const flag of COUNT_FLAGS) {
      if (options[flag] !== undefined && !isWhole(options[flag])) throw usageError(`--${flag} needs a whole number greater than 0.`);
    }
  },
});

registerStepHook({ id: "control", onStep: followStep });

registerJobHook({ id: "control", onProgress: watchIdle });

export { controlLimits };

onJobFinished((job, workspace) => {
  const control = controlOf(job);
  const ended = control.runEndedAt;
  const finished = Date.parse(job.completedAt ?? "");
  if (!control.time || ended === undefined || !Number.isFinite(finished)) return;
  upsertJob(workspace, { id: job.id, control: { ...control, time: { ...control.time, verifyMs: Math.max(0, finished - ended) } } });
});
