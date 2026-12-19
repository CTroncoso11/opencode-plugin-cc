// Costs pack: the estimate warning of a run that starts, and the weekly and
// monthly budget alerts of a job that ends (the registration is in
// src/lib/job-hooks/costs.ts).

import { Effect, Layer } from "effect";
import { getConfig } from "../../lib/config.ts";
import { notifier } from "../../lib/notify.ts";
import { jobLog } from "../../lib/tracked-jobs.ts";
import { raiseBudgetAlerts } from "../costs/budget.ts";
import { estimatePrompt } from "../costs/estimate.ts";
import type { JobContext } from "../domain/hooks.ts";
import type { JobRecord } from "../domain/job.ts";
import { commandFailed, defectsAsFailures } from "../errors.ts";
import { CostLedgerLive } from "../services/CostLedger.ts";
import { AlertStoreLive } from "../services/CostStore.ts";
import { ProcessLive } from "../services/Process.ts";
import { SettingsLive } from "../services/Settings.ts";
import { TokenEstimatorWithServer } from "../services/TokenEstimator.ts";

const estimateLayer = Layer.mergeAll(SettingsLive, TokenEstimatorWithServer, ProcessLive);
const budgetLayer = Layer.mergeAll(SettingsLive, CostLedgerLive, AlertStoreLive);

/** Log the warnings of the estimate of a run that starts (`estimate.warnUSD`, `estimate.warnTokens`) and keep them on the job; a failed estimate is logged and skipped. */
export const warnAboutEstimate = (ctx: JobContext) =>
  Effect.gen(function* () {
    const { estimate } = getConfig(ctx.workspace);
    if (estimate.warnUSD === undefined && estimate.warnTokens === undefined) return;
    const { warnings } = yield* estimatePrompt({
      workspace: ctx.workspace, prompt: ctx.prompt, files: ctx.files, model: ctx.options.model ?? ctx.job.model ?? undefined,
    }).pipe(Effect.provide(estimateLayer));
    for (const warning of warnings) ctx.log(`[estimate] ${warning}`);
    if (warnings.length > 0) ctx.update({ estimateWarnings: [...warnings] });
  }).pipe(
    defectsAsFailures,
    Effect.catch((failure) => Effect.sync(() => ctx.log(`[estimate] skipped: ${failure.message}`))),
  );

/** The weekly and monthly budget alerts a job that ended raises, with the job's own cost counted; never fails. */
export const alertAboutBudget = (job: JobRecord, workspace: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (job.status === "cancelled") return;
    const { budgets } = getConfig(workspace);
    if (!budgets.weeklyUSD && !budgets.monthlyUSD) return;
    const { log } = jobLog(workspace, job.id);
    yield* Effect.gen(function* () {
      const alerts = yield* raiseBudgetAlerts(workspace, { jobId: job.id, costUSD: job.usage?.costUSD ?? 0 }).pipe(Effect.provide(budgetLayer));
      if (alerts.length === 0) return;
      for (const alert of alerts) log(`[budget] ${alert}`);
      if (getConfig(workspace).notify) notifier.send("OpenCode budget alert", alerts.join("; "));
    }).pipe(Effect.catchDefect((defect) => Effect.fail(commandFailed(defect))), Effect.catch((failure) => Effect.sync(() => log(`[budget] skipped: ${failure.message}`))));
  }).pipe(Effect.catchDefect(() => Effect.void));
