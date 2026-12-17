// Report sections: tokens, cost and cache use; watchdog limits and stops.

import { registerReportSection } from "../render.mjs";
import { formatCount, formatUSD, totalTokens } from "../cost.mjs";
import { describeLimits, isWatchdogReason } from "../limits.mjs";

/**
 * @param {import("../usage.mjs").SessionUsage & { cacheSavingsUSD?: number|null }|null|undefined} usage
 * @returns {string|null}
 */
export function renderUsage(usage) {
  if (!usage?.tokens || (!usage.steps && !usage.costUSD && !totalTokens(usage.tokens))) return null;
  const { input, output, reasoning, cacheRead, cacheWrite } = usage.tokens;
  const lines = [
    "### Usage",
    "",
    `- **Cost**: ${formatUSD(usage.costUSD)}`,
    `- **Tokens**: ${formatCount(input)} input · ${formatCount(output)} output · ${formatCount(reasoning)} reasoning · ${formatCount(cacheRead)} cache read · ${formatCount(cacheWrite)} cache write`,
    `- **Steps**: ${usage.steps ?? 0}`,
  ];
  if (usage.cacheHitRatio !== null && usage.cacheHitRatio !== undefined) {
    const saved = usage.cacheSavingsUSD > 0 ? `, saved about ${formatUSD(usage.cacheSavingsUSD)}` : "";
    lines.push(`- **Cache**: ${Math.round(usage.cacheHitRatio * 100)}% of prompt tokens read from cache${saved}`);
  }
  return lines.join("\n");
}

/**
 * @param {object} job
 * @returns {string|null}
 */
export function renderLimits(job) {
  const set = describeLimits(job.limits);
  const stopped = isWatchdogReason(job.stopReason) ? job.stopReason : null;
  const warnings = Array.isArray(job.limitWarnings) ? job.limitWarnings : [];
  if (!set && !stopped && warnings.length === 0) return null;
  return [
    "### Limits",
    "",
    ...(set ? [`- **Set**: ${set}`] : []),
    ...(stopped ? [`- **Stopped**: ${stopped}`] : []),
    ...warnings.map((warning) => `- **Passed after the run**: ${warning}`),
  ].join("\n");
}

registerReportSection({ id: "usage", order: 250, render: (job) => renderUsage(job.usage) });
registerReportSection({ id: "limits", order: 260, render: renderLimits });
