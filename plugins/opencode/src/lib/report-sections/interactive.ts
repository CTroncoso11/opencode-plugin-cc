// Report sections for jobs that wait for an answer, and for a run that ended
// because its question was dismissed.

import type { ReportJob } from "../../core/domain/report.ts";
import { renderInbox } from "../inbox.ts";
import { registerReportSection } from "../render.ts";

function dismissedLine(job: ReportJob): string | null {
  if (!job.dismissedInput || job.status !== "failed") return null;
  return `- **Stopped**: OpenCode's question was dismissed (answer --reject), which ends its step. Continue with: followup ${job.id} "<message>"`;
}

registerReportSection({ id: "inbox", order: 150, render: renderInbox, summary: renderInbox });
registerReportSection({ id: "dismissed-input", order: 110, render: dismissedLine, summary: dismissedLine });
