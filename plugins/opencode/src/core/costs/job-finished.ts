// The budget check a finished job triggers (lib/job-hooks/costs.ts), for the
// promise-based job hooks.

import { Effect, Layer } from "effect";
import { CostLedgerLive } from "../services/CostLedger.ts";
import { AlertStoreLive } from "../services/CostStore.ts";
import { SettingsLive } from "../services/Settings.ts";
import { raiseBudgetAlerts, type PendingJob } from "./budget.ts";

const layer = Layer.mergeAll(SettingsLive, CostLedgerLive, AlertStoreLive);

/** The budget alerts a job that just ended raises, with the job's own cost counted. */
export const budgetAlertsFor = (workspace: string, pending: PendingJob): Promise<ReadonlyArray<string>> =>
  Effect.runPromise(raiseBudgetAlerts(workspace, pending).pipe(Effect.provide(layer)));
