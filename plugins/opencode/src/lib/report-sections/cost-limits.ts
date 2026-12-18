// Report sections: tokens, cost and cache use; watchdog limits and stops.

import type { ReportJob } from "../../core/domain/report.ts";
import type { Usage } from "../../core/domain/usage.ts";
import { formatCount, formatUSD, totalTokens } from "../cost.ts";
import { describeLimits, isWatchdogReason } from "../limits.ts";
import { registerReportSection } from "../render.ts";

type LimitedJob = Pick<ReportJob, "limits" | "filesChanged" | "stopReason" | "limitWarnings">;

const hasUsage = (usage: Usage | null | undefined): usage is Usage =>
  Boolean(usage?.tokens) && Boolean(usage?.steps || usage?.costUSD || totalTokens(usage?.tokens));

const cachePercent = (ratio: number): number => Math.round(ratio * 100);

export function renderUsage(usage: Usage | null | undefined): string | null {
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
    const saved = (usage.cacheSavingsUSD ?? 0) > 0 ? `, saved about ${formatUSD(usage.cacheSavingsUSD)}` : "";
    lines.push(`- **Cache**: ${cachePercent(usage.cacheHitRatio)}% of prompt tokens read from cache${saved}`);
  }
  return lines.join("\n");
}

/** One line with cost, tokens, steps and cache use, for summary reports. */
export function summarizeUsage(usage: Usage | null | undefined): string | null {
  if (!hasUsage(usage)) return null;
  const cache = usage.cacheHitRatio === null || usage.cacheHitRatio === undefined ? "" : ` · ${cachePercent(usage.cacheHitRatio)}% from cache`;
  return `- **Cost**: ${formatUSD(usage.costUSD)} · ${formatCount(totalTokens(usage.tokens))} tokens · ${usage.steps ?? 0} steps${cache}`;
}

/** How far the size limits could be checked, when not with git. */
function sizeCheckNote(job: LimitedJob): string | null {
  if (!job.limits?.maxFiles && !job.limits?.maxLines) return null;
  if (!job.filesChanged) return "the changes could not be measured, so the file and line limits were not checked";
  if (job.filesChanged["source"] === "tools") {
    return "no git repository: counted from OpenCode's edit and write tools; changes made by shell commands are not counted";
  }
  return null;
}

function limitLines(job: LimitedJob, setLabel: string): string[] {
  const set = describeLimits(job.limits);
  const stopped = isWatchdogReason(job.stopReason) ? job.stopReason : null;
  const warnings = Array.isArray(job.limitWarnings) ? job.limitWarnings : [];
  return [
    ...(set ? [`- **${setLabel}**: ${set}`] : []),
    ...(stopped ? [`- **Stopped**: ${stopped}`] : []),
    ...warnings.map((warning) => `- **Passed after the run**: ${warning}`),
  ];
}

export function renderLimits(job: LimitedJob): string | null {
  const lines = limitLines(job, "Set");
  if (lines.length === 0) return null;
  const sizeNote = sizeCheckNote(job);
  return ["### Limits", "", ...lines, ...(sizeNote ? [`- **Size check**: ${sizeNote}`] : [])].join("\n");
}

registerReportSection({ id: "usage", order: 250, render: (job) => renderUsage(job.usage), summary: (job) => summarizeUsage(job.usage) });
registerReportSection({ id: "limits", order: 260, render: renderLimits, summary: (job) => limitLines(job, "Limits").join("\n") || null });
