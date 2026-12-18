// Watchdog limits for task runs: cost, steps, changed files and lines, run time.

import type { Budgets, ConfigLimits } from "../core/domain/config.ts";
import type { DailyBudget, Limits } from "../core/domain/limits.ts";
import type { Usage } from "../core/domain/usage.ts";
import { spentSince, startOfDay } from "./audit.ts";
import { getConfig, MAX_TIMEOUT_MS } from "./config.ts";
import { formatUSD } from "./cost.ts";
import { usageError } from "./errors.ts";
import { formatDuration, watchdogStopKind } from "./jobs.ts";
import { isRecord, isStringArray } from "./json.ts";
import { listWorkspaceStates } from "./state.ts";

export type { DailyBudget, Limits };

export const LIMIT_FLAGS: ReadonlyArray<string> = ["max-cost", "max-steps", "max-files", "max-lines", "timeout"];

const shortDuration = (ms: number): string => formatDuration(ms).replace(/ 0[sm]$/, "");

const UNIT_MS = [86_400_000, 3_600_000, 60_000, 1_000, 1];
const AMOUNT = "(\\d+(?:\\.\\d+)?)";
const DURATION = new RegExp(`^(?:${AMOUNT}d)?(?:${AMOUNT}h)?(?:${AMOUNT}m(?!s))?(?:${AMOUNT}s)?(?:${AMOUNT}ms)?$`);

/**
 * Parse a duration such as "90s", "10m", "1h30m" or "500ms" to milliseconds.
 * A plain number is seconds. Units go from days down to milliseconds, each at
 * most once. Null when the text is not a duration.
 */
export function parseDuration(text: string): number | null {
  const value = String(text).trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1_000) || null;
  const match = DURATION.exec(value);
  if (!match) return null;
  const total = UNIT_MS.reduce((sum, unit, i) => sum + Number(match[i + 1] ?? 0) * unit, 0);
  return Math.round(total) || null;
}

export const isWhole = (value: unknown): boolean => /^\d+$/.test(String(value)) && Number(value) > 0;

/** Reject bad watchdog flag values at parse time. */
export function validateLimitFlags(options: Readonly<Record<string, unknown>>): void {
  const cost = options["max-cost"];
  if (cost !== undefined && !(Number.isFinite(Number(cost)) && Number(cost) > 0)) {
    throw usageError("--max-cost needs an amount in USD greater than 0, for example --max-cost 0.50.");
  }
  for (const flag of ["max-steps", "max-files", "max-lines"]) {
    if (options[flag] !== undefined && !isWhole(options[flag])) throw usageError(`--${flag} needs a whole number greater than 0.`);
  }
  const timeout = options["timeout"];
  if (timeout !== undefined) {
    const timeoutMs = parseDuration(String(timeout));
    if (timeoutMs === null) throw usageError(`--timeout needs a duration such as 90s, 10m or 1h30m, not "${String(timeout)}".`);
    if (timeoutMs > MAX_TIMEOUT_MS) throw usageError(`--timeout can be at most ${MAX_TIMEOUT_MS / 86_400_000}d.`);
  }
}

export interface LimitSettings {
  readonly limits?: ConfigLimits | undefined;
  readonly budgets?: Budgets | undefined;
}

type LimitKey = keyof Limits;

/**
 * The limits of one run: flags first, then the `limits` and `budgets.perJobUSD`
 * settings. A setting of 0 means no limit. Only the limits that apply are
 * returned. The timeout is capped at MAX_TIMEOUT_MS.
 */
export function resolveLimits(flags: Readonly<Record<string, unknown>> = {}, config: LimitSettings = {}): Limits {
  const fromFlag = (flag: string, parse: (text: string) => number | null): number | null | undefined =>
    (flags[flag] === undefined ? undefined : parse(String(flags[flag])));
  const candidates: ReadonlyArray<readonly [LimitKey, number | null | undefined]> = [
    ["maxCostUSD", fromFlag("max-cost", Number) ?? config.budgets?.perJobUSD],
    ["maxSteps", fromFlag("max-steps", Number) ?? config.limits?.maxSteps],
    ["maxFiles", fromFlag("max-files", Number) ?? config.limits?.maxFiles],
    ["maxLines", fromFlag("max-lines", Number) ?? config.limits?.maxLines],
    ["timeoutMs", fromFlag("timeout", parseDuration) ?? config.limits?.timeoutMs],
  ];
  const limits: Partial<Record<LimitKey, number>> = {};
  for (const [key, value] of candidates) {
    if (value !== null && value !== undefined && Number(value) > 0) limits[key] = key === "timeoutMs" ? Math.min(value, MAX_TIMEOUT_MS) : value;
  }
  return limits;
}

/**
 * The daily budget (`budgets.dailyUSD`) and what the plugin's jobs spent today
 * in every workspace. `reason` is set when today's spend already reached it.
 */
export function dailyBudget(workspace: string): DailyBudget {
  const configured = getConfig(workspace).budgets.dailyUSD;
  const dailyUSD = configured !== undefined && configured > 0 ? configured : null;
  const spentUSD = dailyUSD ? spentSince(startOfDay()) : 0;
  const reason = dailyUSD && spentUSD >= dailyUSD
    ? `budget: today's spend ${formatUSD(spentUSD)} already reached the daily budget of ${formatUSD(dailyUSD)}`
    : null;
  return { dailyUSD, spentUSD, reason };
}

export type RunUsage = Pick<Usage, "costUSD" | "steps">;

/** Files and lines a run changed; `lines` is unknown for some sources. */
export interface ChangeSize {
  readonly files: ReadonlyArray<string>;
  readonly lines?: number | undefined;
}

export interface Observed {
  readonly usage?: RunUsage | null | undefined;
  readonly size?: ChangeSize | null | undefined;
  readonly dailyUSD?: number | null | undefined;
  readonly spentBeforeUSD?: number | undefined;
}

/** The usage of a stored job record, when it has one. */
export const runUsageOf = (value: unknown): RunUsage | null =>
  isRecord(value) && typeof value["costUSD"] === "number" && typeof value["steps"] === "number"
    ? { costUSD: value["costUSD"], steps: value["steps"] }
    : null;

/**
 * What other jobs spent that the daily budget of a run planned at
 * `plannedAtMs` does not count yet: the audit lines written since then, and
 * the usage running jobs recorded today in every workspace (a parent job is
 * left out: its children count).
 */
export function othersSpendUSD(plannedAtMs: number, exceptJobId: string): number {
  const dayStart = startOfDay();
  const live = listWorkspaceStates().flatMap((entry) => entry.jobs).reduce((sum, job) => {
    if (job.id === exceptJobId || job["auditedAt"] || job["parallel"]) return sum;
    if (!(Date.parse(String(job["updatedAt"] ?? "")) >= dayStart)) return sum;
    return sum + (runUsageOf(job["usage"])?.costUSD ?? 0);
  }, 0);
  return spentSince(Math.max(plannedAtMs, dayStart)) + live;
}

/** The measured changes of a stored job record (`filesChanged`), when it has them. */
export function changeSizeOf(value: unknown): ChangeSize | null {
  if (!isRecord(value) || !isStringArray(value["files"])) return null;
  const lines = value["lines"];
  return { files: value["files"], ...(typeof lines === "number" ? { lines } : {}) };
}

/** Every limit the run has passed, as stop reasons ("budget: ...", "size: ..."). */
export function limitBreaches(limits: Limits, { usage, size, dailyUSD, spentBeforeUSD = 0 }: Observed = {}): string[] {
  const reasons: string[] = [];
  if (usage && limits.maxCostUSD && usage.costUSD > limits.maxCostUSD) {
    reasons.push(`budget: job cost ${formatUSD(usage.costUSD)} passed the limit of ${formatUSD(limits.maxCostUSD)}`);
  }
  if (usage && limits.maxSteps && usage.steps > limits.maxSteps) {
    reasons.push(`budget: ${usage.steps} steps passed the limit of ${limits.maxSteps}`);
  }
  if (usage && dailyUSD && spentBeforeUSD + usage.costUSD > dailyUSD) {
    reasons.push(`budget: today's spend ${formatUSD(spentBeforeUSD + usage.costUSD)} passed the daily budget of ${formatUSD(dailyUSD)}`);
  }
  if (size && limits.maxFiles && size.files.length > limits.maxFiles) {
    reasons.push(`size: ${size.files.length} files changed, more than the limit of ${limits.maxFiles}`);
  }
  if (size?.lines !== undefined && limits.maxLines && size.lines > limits.maxLines) {
    reasons.push(`size: ${size.lines} lines changed, more than the limit of ${limits.maxLines}`);
  }
  return reasons;
}

export function timeoutReason(timeoutMs: number): string {
  return `timeout: the task ran longer than ${shortDuration(timeoutMs)}`;
}

/** Whether a stop reason came from these watchdogs. */
export function isWatchdogReason(reason: string | null | undefined): boolean {
  return watchdogStopKind(reason) !== null;
}

/** The limits as one line, for reports. */
export function describeLimits(limits: Limits | null | undefined): string | null {
  if (!limits) return null;
  const parts = [
    limits.maxCostUSD && `max cost ${formatUSD(limits.maxCostUSD)}`,
    limits.maxSteps && `max steps ${limits.maxSteps}`,
    limits.maxFiles && `max files ${limits.maxFiles}`,
    limits.maxLines && `max lines ${limits.maxLines}`,
    limits.timeoutMs && `timeout ${shortDuration(limits.timeoutMs)}`,
  ].filter((part) => typeof part === "string");
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** How often a running session's usage is read when no event wakes the watch; OPENCODE_WATCHDOG_INTERVAL_MS overrides it. */
export const watchIntervalMs = (): number => Number(process.env["OPENCODE_WATCHDOG_INTERVAL_MS"] ?? 10_000);
