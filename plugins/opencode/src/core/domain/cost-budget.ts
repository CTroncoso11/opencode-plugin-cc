// Weekly and monthly budgets per project, and the alerts they raise.

import { Schema } from "effect";
import type { Budgets } from "./config.ts";
import { weekStart } from "./cost-report.ts";

export const BUDGET_PERIODS = ["week", "month"] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];

/** Alerts already raised, by "<workspace>|<period>|<period start>" (`<data dir>/budget-alerts.json`). */
export const AlertFile = Schema.Record(Schema.String, Schema.Array(Schema.Number));
export type AlertFile = typeof AlertFile.Type;

/** The alert percents `costs budget --set-*` stores when none are set. */
export const WIZARD_ALERT_PERCENTS: ReadonlyArray<number> = [50, 80, 100];

const MAX_ALERT_AGE_MS = 70 * 86_400_000;

export const monthStart = (ms: number): number => {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
};

export const periodStart = (period: BudgetPeriod, ms: number): number => (period === "week" ? weekStart(ms) : monthStart(ms));

export interface PeriodStatus {
  readonly period: BudgetPeriod;
  readonly startMs: number;
  readonly limitUSD: number;
  readonly spentUSD: number;
  readonly percent: number;
  /** The alert percents the spend has reached, ascending. */
  readonly reached: ReadonlyArray<number>;
  /** Reached now and not alerted before. */
  readonly fresh: ReadonlyArray<number>;
}

export const alertKey = (workspace: string, period: BudgetPeriod, startMs: number): string => `${workspace}|${period}|${startMs}`;

export const limitOf = (budgets: Budgets, period: BudgetPeriod): number | undefined =>
  (period === "week" ? budgets.weeklyUSD : budgets.monthlyUSD) || undefined;

/** The status of one period's budget against what was spent in it. */
export function periodStatus(
  period: BudgetPeriod, startMs: number, limitUSD: number, spentUSD: number, percents: ReadonlyArray<number>, alerted: ReadonlyArray<number>,
): PeriodStatus {
  const percent = (spentUSD / limitUSD) * 100;
  const reached = [...percents].filter((p) => percent >= p).sort((a, b) => a - b);
  return { period, startMs, limitUSD, spentUSD, percent, reached, fresh: reached.filter((p) => !alerted.includes(p)) };
}

export const describeAlert = (status: PeriodStatus, percent: number): string =>
  `${status.period}ly budget ${percent}% reached: $${status.spentUSD.toFixed(2)} of $${status.limitUSD.toFixed(2)}`;

/** The alerts that are still of this or the last periods; older ones are dropped. */
export function pruneAlerts(alerts: AlertFile, nowMs: number): AlertFile {
  return Object.fromEntries(Object.entries(alerts).filter(([key]) => {
    const startMs = Number(key.split("|").at(-1));
    return Number.isFinite(startMs) && nowMs - startMs <= MAX_ALERT_AGE_MS;
  }));
}
