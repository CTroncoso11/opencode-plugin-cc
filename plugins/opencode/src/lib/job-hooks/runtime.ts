// Live progress for status, the session's background jobs, and a light prune
// of old jobs after each task run. The programs are in core/job-hooks/runtime.ts.

import { finishRuntime, noteProgress, prepareRuntime } from "../../core/job-hooks/runtime.ts";
import { registerJobHook } from "../job-hooks.ts";

registerJobHook({
  id: "runtime",
  onBeforePrompt: prepareRuntime,
  onProgress: noteProgress,
  onAfterRun: finishRuntime,
});
