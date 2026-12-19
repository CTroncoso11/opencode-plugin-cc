// Watchdogs for task runs: --max-files, --max-lines and --timeout. The timeout
// is checked on each progress poll, so it cannot fire after OpenCode has
// answered. The cost, step and daily limits are enforced by the budget watch
// of the task runner (core/budget-watch.ts); this hook reports them in the
// warnings of a finished run. The programs are in core/job-hooks/cost-limits.ts.

import { checkLimits, reportLimits, startWatch } from "../../core/job-hooks/cost-limits.ts";
import { extendOptions } from "../args.ts";
import { registerJobHook } from "../job-hooks.ts";
import { LIMIT_FLAGS, validateLimitFlags } from "../limits.ts";

for (const command of ["task", "run"]) extendOptions(command, { valueOptions: LIMIT_FLAGS, validate: validateLimitFlags });

registerJobHook({
  id: "cost-limits",
  onBeforePrompt: startWatch,
  onProgress: checkLimits,
  onAfterRun: reportLimits,
});
