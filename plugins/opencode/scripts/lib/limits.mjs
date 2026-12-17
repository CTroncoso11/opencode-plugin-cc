// Watchdog limits for task runs: cost, steps, changed files and lines, run time.

import { usageError } from "./errors.mjs";
import { runCommand } from "./process.mjs";
import { snapshotWorktree } from "./git.mjs";
import { formatDuration as formatElapsed } from "./job-control.mjs";
import { formatUSD } from "./cost.mjs";

export const LIMIT_FLAGS = ["max-cost", "max-steps", "max-files", "max-lines", "timeout"];

const formatDuration = (ms) => formatElapsed(ms).replace(/ 0[sm]$/, "");

const UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const PREFIXES = ["budget:", "size:", "timeout:"];

/**
 * Parse a duration such as "90s", "10m", "1h30m" or "500ms". A plain number
 * is seconds.
 * @param {string} text
 * @returns {number|null} milliseconds, or null when the text is not a duration
 */
export function parseDuration(text) {
  const value = String(text).trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1_000) || null;
  if (!/^(\d+(\.\d+)?(ms|s|m|h|d))+$/.test(value)) return null;
  let total = 0;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) total += Number(amount) * UNIT_MS[unit];
  return Math.round(total) || null;
}

const isWhole = (text) => /^\d+$/.test(String(text)) && Number(text) > 0;

/**
 * Reject bad watchdog flag values at parse time.
 * @param {Record<string, unknown>} options
 */
export function validateLimitFlags(options) {
  const cost = options["max-cost"];
  if (cost !== undefined && !(Number(cost) > 0)) throw usageError("--max-cost needs an amount in USD greater than 0, for example --max-cost 0.50.");
  for (const flag of ["max-steps", "max-files", "max-lines"]) {
    if (options[flag] !== undefined && !isWhole(options[flag])) throw usageError(`--${flag} needs a whole number greater than 0.`);
  }
  if (options.timeout !== undefined && parseDuration(String(options.timeout)) === null) {
    throw usageError(`--timeout needs a duration such as 90s, 10m or 1h30m, not "${options.timeout}".`);
  }
}

/**
 * The limits of one run: flags first, then the `limits` and `budgets.perJobUSD`
 * settings. A setting of 0 means no limit. Only the limits that apply are returned.
 * @param {Record<string, unknown>} flags
 * @param {{ limits?: object, budgets?: object }} config
 * @returns {{ maxCostUSD?: number, maxSteps?: number, maxFiles?: number, maxLines?: number, timeoutMs?: number }}
 */
export function resolveLimits(flags = {}, config = {}) {
  const fromFlag = (flag, parse) => (flags[flag] === undefined ? undefined : parse(String(flags[flag])));
  const candidates = {
    maxCostUSD: fromFlag("max-cost", Number) ?? config.budgets?.perJobUSD,
    maxSteps: fromFlag("max-steps", Number) ?? config.limits?.maxSteps,
    maxFiles: fromFlag("max-files", Number) ?? config.limits?.maxFiles,
    maxLines: fromFlag("max-lines", Number) ?? config.limits?.maxLines,
    timeoutMs: fromFlag("timeout", parseDuration) ?? config.limits?.timeoutMs,
  };
  return Object.fromEntries(Object.entries(candidates).filter(([, value]) => Number(value) > 0));
}

/**
 * Files and lines changed since a snapshot taken with snapshotWorktree.
 * Outside git, OpenCode's session diff is used.
 * @param {{ directory: string, before: string|null|undefined, client?: object, sessionId?: string }} where
 * @returns {Promise<{ files: string[], lines: number }|null>}
 */
export async function measureChanges({ directory, before, client, sessionId }) {
  if (before) {
    const after = await snapshotWorktree(directory);
    if (!after) return null;
    const numstat = await runCommand("git", ["diff", "--numstat", "--no-renames", before, after], { cwd: directory });
    if (numstat.exitCode !== 0) return null;
    const rows = numstat.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split("\t"));
    return {
      files: rows.map((row) => row.slice(2).join("\t")),
      lines: rows.reduce((sum, [added, removed]) => sum + (Number(added) || 0) + (Number(removed) || 0), 0),
    };
  }
  if (!client || !sessionId) return null;
  const diff = (await client.getSessionDiff(sessionId)) ?? [];
  return {
    files: diff.map((entry) => entry.file).filter(Boolean),
    lines: diff.reduce((sum, entry) => sum + (entry.additions ?? 0) + (entry.deletions ?? 0), 0),
  };
}

/**
 * Every limit the run has passed, as stop reasons ("budget: ...", "size: ...").
 * @param {ReturnType<typeof resolveLimits>} limits
 * @param {{ usage?: { costUSD: number, steps: number }|null, size?: { files: string[], lines: number }|null, dailyUSD?: number|null, spentBeforeUSD?: number }} seen
 * @returns {string[]}
 */
export function limitBreaches(limits, { usage, size, dailyUSD, spentBeforeUSD = 0 } = {}) {
  const reasons = [];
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
  if (size && limits.maxLines && size.lines > limits.maxLines) {
    reasons.push(`size: ${size.lines} lines changed, more than the limit of ${limits.maxLines}`);
  }
  return reasons;
}

/**
 * @param {number} timeoutMs
 * @returns {string}
 */
export function timeoutReason(timeoutMs) {
  return `timeout: the task ran longer than ${formatDuration(timeoutMs)}`;
}

/**
 * Whether a stop reason came from these watchdogs.
 * @param {string|null|undefined} reason
 * @returns {boolean}
 */
export function isWatchdogReason(reason) {
  return typeof reason === "string" && PREFIXES.some((prefix) => reason.startsWith(prefix));
}

/**
 * The limits as one line, for reports.
 * @param {ReturnType<typeof resolveLimits>|null|undefined} limits
 * @returns {string|null}
 */
export function describeLimits(limits) {
  if (!limits) return null;
  const parts = [
    limits.maxCostUSD && `max cost ${formatUSD(limits.maxCostUSD)}`,
    limits.maxSteps && `max steps ${limits.maxSteps}`,
    limits.maxFiles && `max files ${limits.maxFiles}`,
    limits.maxLines && `max lines ${limits.maxLines}`,
    limits.timeoutMs && `timeout ${formatDuration(limits.timeoutMs)}`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}
