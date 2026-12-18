// Costs pack: `--estimate` and `--dry-run` on task runs, the estimate warning
// of a run that starts, and the weekly and monthly budget alerts of a job
// that ends. The Effect code loads only when a hook needs it.

import { extendOptions } from "../args.ts";
import { getConfig } from "../config.ts";
import { messageOf } from "../errors.ts";
import { registerJobHook } from "../job-hooks.ts";
import { notifier } from "../notify.ts";
import { jobLog, onJobFinished } from "../tracked-jobs.ts";

for (const command of ["task", "run"]) extendOptions(command, { booleanOptions: ["estimate", "dry-run"] });

registerJobHook({
  id: "costs",

  async onBeforePrompt(ctx) {
    const { estimate } = getConfig(ctx.workspace);
    if (estimate.warnUSD === undefined && estimate.warnTokens === undefined) return;
    try {
      const { estimateWarnings } = await import("../../core/costs/run-estimate.ts");
      const warnings = await estimateWarnings({
        workspace: ctx.workspace, prompt: ctx.prompt, files: ctx.files, model: ctx.job.model ?? undefined,
      });
      for (const warning of warnings) ctx.log(`[estimate] ${warning}`);
      if (warnings.length > 0) ctx.update({ estimateWarnings: [...warnings] });
    } catch (error) {
      ctx.log(`[estimate] skipped: ${messageOf(error)}`);
    }
  },
});

onJobFinished(async (job, workspace) => {
  if (job.status === "cancelled") return;
  const { budgets } = getConfig(workspace);
  if (!budgets.weeklyUSD && !budgets.monthlyUSD) return;
  const { budgetAlertsFor } = await import("../../core/costs/job-finished.ts");
  const alerts = await budgetAlertsFor(workspace, { jobId: job.id, costUSD: job.usage?.costUSD ?? 0 });
  if (alerts.length === 0) return;
  const { log } = jobLog(workspace, job.id);
  for (const alert of alerts) log(`[budget] ${alert}`);
  if (getConfig(workspace).notify) notifier.send("OpenCode budget alert", alerts.join("; "));
});
