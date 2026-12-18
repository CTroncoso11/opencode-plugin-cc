// Routing report lines: why a model ran a task, and the verdict of a review
// with a warning when two reviews disagree.

import { Schema } from "effect";
import { Verdict, verdictLines, type VerdictRecord } from "../../core/domain/verdict.ts";
import { isRecord, stringField } from "../json.ts";
import { registerReportSection, type ReportJob } from "../render.ts";

const decodeVerdict = Schema.decodeUnknownOption(Verdict);

const verdictOf = (value: unknown): Verdict | null => {
  const decoded = decodeVerdict(value);
  return decoded._tag === "Some" ? decoded.value : null;
};

const recordOf = (value: unknown): VerdictRecord | null => {
  if (!isRecord(value)) return null;
  const warning = stringField(value, "warning");
  return { review: verdictOf(value["review"]), adversarial: verdictOf(value["adversarial"]), disagreement: null, warning: warning ?? null };
};

function routingLines(job: ReportJob): string | null {
  const tier = stringField(job.routing, "tier");
  const reason = stringField(job.routing, "reason");
  const record = recordOf(job["verdict"]);
  const lines = [tier && `- **Routed**: ${tier}${reason ? `: ${reason}` : ""}`, ...(record ? verdictLines(record) : [])];
  return lines.filter(Boolean).join("\n") || null;
}

registerReportSection({ id: "routing", order: 161, render: routingLines, summary: routingLines });
