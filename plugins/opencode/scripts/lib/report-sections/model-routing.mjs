import { registerReportSection } from "../render.mjs";

registerReportSection({
  id: "model-routing",
  order: 150,
  render: (job) => {
    const routing = job.routing;
    if (!routing) return null;
    const lines = [];
    if (routing.profile) lines.push(`- **Profile**: ${routing.profile} (${routing.source})`);
    if (routing.from) lines.push(`- **Escalated From**: ${routing.from}`);
    const escalation = routing.escalation;
    if (escalation?.to) {
      lines.push(`- **Escalated To**: ${escalation.to} (${escalation.profile ? `profile ${escalation.profile}, ` : ""}${escalation.model})`);
    } else if (escalation?.reason) {
      lines.push(`- **Not Escalated**: ${escalation.reason}`);
    }
    return lines.length > 0 ? ["### Model Routing", "", ...lines].join("\n") : null;
  },
});
