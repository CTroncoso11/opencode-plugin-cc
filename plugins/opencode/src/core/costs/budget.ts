// `costs budget`: weekly and monthly budgets per project, with alerts as the
// spend passes the alert percents (50, 80 and 100 once `costs budget --set-*`
// has stored them).

import { Clock, Console, Effect, Layer } from "effect";
import { formatUSD } from "../../lib/cost.ts";
import { localDate } from "../../lib/local-day.ts";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { DEFAULT_ALERT_PERCENTS, GLOBAL_SCOPE } from "../domain/config.ts";
import {
  alertKey, BUDGET_PERIODS, describeAlert, limitOf, periodStart, periodStatus, pruneAlerts, WIZARD_ALERT_PERCENTS,
  type BudgetPeriod, type PeriodStatus,
} from "../domain/cost-budget.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { AlertStore, AlertStoreLive } from "../services/CostStore.ts";
import { CostLedger, CostLedgerLive } from "../services/CostLedger.ts";
import { Settings, SettingsLive } from "../services/Settings.ts";
import { Workspace, WorkspaceOnGit } from "../services/Workspace.ts";
import { BudgetOptions } from "./options.ts";

/** A job that just ended, whose cost the audit log does not hold yet. */
export interface PendingJob {
  readonly jobId: string;
  readonly costUSD: number;
}

/** Where each period stands against its budget; a period without a budget is left out. */
export const budgetStatuses = (workspace: string, pending?: PendingJob) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { budgets } = yield* (yield* Settings).get(workspace);
    const percents = budgets.alertPercents ?? DEFAULT_ALERT_PERCENTS;
    const alerts = yield* (yield* AlertStore).read;
    const ledger = yield* CostLedger;
    const statuses: PeriodStatus[] = [];
    for (const period of BUDGET_PERIODS) {
      const limit = limitOf(budgets, period);
      if (!limit) continue;
      const startMs = periodStart(period, now);
      const recorded = (yield* ledger.read({ workspace, sinceMs: startMs })).filter((record) => record.jobId !== pending?.jobId);
      const spent = recorded.reduce((sum, record) => sum + record.costUSD, pending?.costUSD ?? 0);
      statuses.push(periodStatus(period, startMs, limit, spent, percents, alerts[alertKey(workspace, period, startMs)] ?? []));
    }
    return { statuses, alerts, now };
  });

/** Alerts for the percents passed since the last check; each is raised once per period. Their messages. */
export const raiseBudgetAlerts = (workspace: string, pending?: PendingJob) =>
  Effect.gen(function* () {
    const { statuses, alerts, now } = yield* budgetStatuses(workspace, pending);
    const fresh = statuses.filter((status) => status.fresh.length > 0);
    if (fresh.length === 0) return [];
    const next = { ...pruneAlerts(alerts, now) };
    for (const status of fresh) next[alertKey(workspace, status.period, status.startMs)] = status.reached;
    yield* (yield* AlertStore).write(next).pipe(Effect.ignore);
    return fresh.map((status) => describeAlert(status, Math.max(...status.fresh)));
  });

const describePeriod = (status: PeriodStatus): string => {
  const name = status.period === "week" ? "Weekly" : "Monthly";
  return `- **${name}** (since ${localDate(status.startMs)}): ${formatUSD(status.spentUSD)} of ${formatUSD(status.limitUSD)} (${Math.round(status.percent)}%)`
    + (status.reached.length > 0 ? `, alerts reached: ${status.reached.map((percent) => `${percent}%`).join(", ")}` : "");
};

export function renderBudgets(statuses: ReadonlyArray<PeriodStatus>, alerts: ReadonlyArray<string>): string {
  if (statuses.length === 0) {
    return "No weekly or monthly budget is set for this project. Set one: costs budget --set-weekly <usd> --set-monthly <usd>";
  }
  return ["## Budgets (this project, plugin jobs)", "", ...statuses.map(describePeriod), ...alerts.map((alert) => `- **Alert**: ${alert}`)].join("\n");
}

const BUDGET_KEYS: Readonly<Record<BudgetPeriod, string>> = { week: "budgets.weeklyUSD", month: "budgets.monthlyUSD" };

const amountOf = (text: string, flag: string): Effect.Effect<number | undefined, UsageError> => {
  if (text === "off") return Effect.succeed(undefined);
  const amount = Number(text);
  return Number.isFinite(amount) && amount > 0
    ? Effect.succeed(amount)
    : Effect.fail(new UsageError({ message: `${flag} needs an amount in USD above 0, or "off", not "${text}".` }));
};

export const budgetCommand = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Settings | CostLedger | AlertStore | Workspace> =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, BudgetOptions);
    const scope = options.scope ?? "workspace";
    if (scope !== "workspace" && scope !== GLOBAL_SCOPE) return yield* new UsageError({ message: `--scope is workspace or global, not "${scope}".` });
    const target = scope === "workspace" ? workspace : GLOBAL_SCOPE;
    const settings = yield* Settings;
    const changes = [["week", options["set-weekly"], "--set-weekly"], ["month", options["set-monthly"], "--set-monthly"]] as const;
    for (const [period, text, flag] of changes) {
      if (text !== undefined) yield* settings.set(target, BUDGET_KEYS[period], yield* amountOf(text, flag));
    }
    if (changes.some(([, text]) => text !== undefined) && (yield* settings.get(workspace)).budgets.alertPercents === undefined) {
      yield* settings.set(target, "budgets.alertPercents", WIZARD_ALERT_PERCENTS);
    }
    const alerts = options.check ? yield* raiseBudgetAlerts(workspace) : [];
    const { statuses } = yield* budgetStatuses(workspace);
    yield* Console.log(options.json
      ? JSON.stringify({ statuses, alerts }, null, 2)
      : renderBudgets(statuses, alerts));
    return EXIT.OK;
  });

export const program = budgetCommand;
export const layer = Layer.mergeAll(SettingsLive, CostLedgerLive, AlertStoreLive, WorkspaceOnGit);
