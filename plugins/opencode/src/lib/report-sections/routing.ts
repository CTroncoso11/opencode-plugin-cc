// Routing report lines: why a model ran a task, and the verdict of a review
// with a warning when two reviews disagree.

import { verdictLines, verdictRecordOf } from "../../core/domain/verdict.ts";
import { stringField } from "../json.ts";
import { registerReportSection, type ReportJob } from "../render.ts";

function routingLines(job: ReportJob): string | null {
  const tier = stringField(job.routing, "tier");
  const reason = stringField(job.routing, "reason");
  const record = verdictRecordOf(job["verdict"]);
  const lines = [tier && `- **Routed**: ${tier}${reason ? `: ${reason}` : ""}`, ...(record ? verdictLines(record) : [])];
  return lines.filter(Boolean).join("\n") || null;
}

registerReportSection({ id: "routing", order: 161, render: routingLines, summary: routingLines });
