// Review report lines: review cache use and the adversarial reviewer.

import { isRecord, type JsonRecord } from "../json.ts";
import { registerReportSection, type ReportJob } from "../render.ts";

const text = (value: unknown, fallback: string): string => (typeof value === "string" ? value : fallback);

function cacheLine(cache: unknown): string | null {
  if (!isRecord(cache)) return null;
  if (cache["hit"]) {
    const savedUSD = cache["savedUSD"];
    const saved = typeof savedUSD === "number" ? `, saved $${savedUSD.toFixed(4)}` : "";
    return `- **Review Cache**: hit, reused ${String(cache["sourceJobId"])} from ${String(cache["createdAt"])}${saved} (--no-cache runs a fresh review)`;
  }
  return cache["bypassed"] ? "- **Review Cache**: skipped (--no-cache)" : null;
}

function adversaryLines(adversarial: JsonRecord): string[] {
  return [
    `- **Adversarial Model**: ${text(adversarial["model"], "agent default")} (${String(adversarial["source"])})`,
    `- **Adversarial Session**: ${text(adversarial["sessionId"], "none")}`,
  ];
}

function renderReviewLines(job: ReportJob): string | null {
  const review = job.type === "review" ? job.review : null;
  if (!review) return null;
  const adversarial = review["adversarial"];
  const lines = [cacheLine(review["cache"]), ...(isRecord(adversarial) ? adversaryLines(adversarial) : [])];
  return lines.filter(Boolean).join("\n") || null;
}

registerReportSection({ id: "review", order: 110, render: renderReviewLines, summary: renderReviewLines });
