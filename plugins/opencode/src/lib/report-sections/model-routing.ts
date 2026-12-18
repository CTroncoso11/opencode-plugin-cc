import type { ReportJob } from "../../core/domain/report.ts";
import { registerReportSection } from "../render.ts";

/** The routing lines of a job: profile, escalation, chain. */
function jobRoutingLines(job: ReportJob): string[] {
  const routing = job.routing;
  if (!routing) return [];
  const lines: string[] = [];
  if (routing.profile) lines.push(`- **Profile**: ${routing.profile} (${routing.source})`);
  if (routing.from) lines.push(`- **Escalated From**: ${routing.from}`);
  const escalation = routing.escalation;
  if (escalation?.to) {
    lines.push(`- **Escalated To**: ${escalation.to} (${escalation.profile ? `profile ${escalation.profile}, ` : ""}${escalation.model})`);
  } else if (escalation?.reason) {
    lines.push(`- **Not Escalated**: ${escalation.reason}`);
  }
  const chain = routing.chain;
  if (chain) {
    const usage = chain.usage ? `, $${+chain.usage.costUSD.toFixed(4)}, ${chain.usage.steps} steps` : "";
    lines.push(`- **Chain**: ${chain.attempts} attempts${usage}`);
  }
  return lines;
}

registerReportSection({
  id: "model-routing",
  order: 160,
  render: (job) => {
    const lines = jobRoutingLines(job);
    return lines.length > 0 ? ["### Model Routing", "", ...lines].join("\n") : null;
  },
  summary: (job) => jobRoutingLines(job).join("\n") || null,
});
