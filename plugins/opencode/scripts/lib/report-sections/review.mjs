// Review report lines: review cache use and the adversarial reviewer.

import { registerReportSection } from "../render.mjs";

/**
 * @param {{ hit?: boolean, bypassed?: boolean, sourceJobId?: string, createdAt?: string, savedUSD?: number|null }|null} cache
 * @returns {string|null}
 */
function cacheLine(cache) {
  if (cache?.hit) {
    const saved = typeof cache.savedUSD === "number" ? `, saved $${cache.savedUSD.toFixed(4)}` : "";
    return `- **Review Cache**: hit, reused ${cache.sourceJobId} from ${cache.createdAt}${saved} (--no-cache runs a fresh review)`;
  }
  return cache?.bypassed ? "- **Review Cache**: skipped (--no-cache)" : null;
}

function renderReviewLines(job) {
  const review = job.type === "review" ? job.review : null;
  if (!review) return null;
  const lines = [cacheLine(review.cache)];
  if (review.adversarial) {
    lines.push(
      `- **Adversarial Model**: ${review.adversarial.model ?? "agent default"} (${review.adversarial.source})`,
      `- **Adversarial Session**: ${review.adversarial.sessionId ?? "none"}`,
    );
  }
  return lines.filter(Boolean).join("\n") || null;
}

registerReportSection({ id: "review", order: 110, render: renderReviewLines, summary: renderReviewLines });
