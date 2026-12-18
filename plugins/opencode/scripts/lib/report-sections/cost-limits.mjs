// Report sections: tokens, cost and cache use; watchdog limits and stops.

import { registerReportSection } from "../render.mjs";
import { formatCount, formatUSD, totalTokens } from "../cost.mjs";
import { describeLimits, isWatchdogReason } from "../limits.mjs";

/**
 * @param {import("../usage.mjs").SessionUsage & { cacheSavingsUSD?: number|null }|null|undefined} usage
 * @returns {string|null}
 */
const hasUsage = (usage) => Boolean(usage?.tokens) && Boolean(usage.steps || usage.costUSD || totalTokens(usage.tokens));

export function renderUsage(usage) {
  if (!hasUsage(usage)) return null;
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
 * One line with cost, tokens, steps and cache use, for summary reports.
 * @param {import("../usage.mjs").SessionUsage|null|undefined} usage
 * @returns {string|null}
 */
export function summarizeUsage(usage) {
  if (!hasUsage(usage)) return null;
  const cache = usage.cacheHitRatio === null || usage.cacheHitRatio === undefined ? "" : ` · ${Math.round(usage.cacheHitRatio * 100)}% from cache`;
  return `- **Cost**: ${formatUSD(usage.costUSD)} · ${formatCount(totalTokens(usage.tokens))} tokens · ${usage.steps ?? 0} steps${cache}`;
}

/**
 * How far the size limits could be checked, when not with git.
 * @param {object} job
 * @returns {string|null}
 */
function sizeCheckNote(job) {
  if (!job.limits?.maxFiles && !job.limits?.maxLines) return null;
  if (!job.filesChanged) return "the changes could not be measured, so the file and line limits were not checked";
  if (job.filesChanged.source === "tools") {
    return "no git repository: counted from OpenCode's edit and write tools; changes made by shell commands are not counted";
  }
  return null;
}

/**
 * @param {object} job
 * @returns {string|null}
 */
function limitLines(job, setLabel) {
  const set = describeLimits(job.limits);
  const stopped = isWatchdogReason(job.stopReason) ? job.stopReason : null;
  const warnings = Array.isArray(job.limitWarnings) ? job.limitWarnings : [];
  return [
    ...(set ? [`- **${setLabel}**: ${set}`] : []),
    ...(stopped ? [`- **Stopped**: ${stopped}`] : []),
    ...warnings.map((warning) => `- **Passed after the run**: ${warning}`),
  ];
}

export function renderLimits(job) {
  const lines = limitLines(job, "Set");
  if (lines.length === 0) return null;
  const sizeNote = sizeCheckNote(job);
  return ["### Limits", "", ...lines, ...(sizeNote ? [`- **Size check**: ${sizeNote}`] : [])].join("\n");
}

registerReportSection({ id: "usage", order: 250, render: (job) => renderUsage(job.usage), summary: (job) => summarizeUsage(job.usage) });
registerReportSection({ id: "limits", order: 260, render: renderLimits, summary: (job) => limitLines(job, "Limits").join("\n") || null });
