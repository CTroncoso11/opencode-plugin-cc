// Report sections for jobs that wait for an answer, and for a run that ended
// because its question was dismissed.

import { registerReportSection } from "../render.mjs";
import { renderInbox } from "../inbox.mjs";

/**
 * @param {object} job
 * @returns {string|null}
 */
function dismissedLine(job) {
  if (!job.dismissedInput || job.status !== "failed") return null;
  return `- **Stopped**: OpenCode's question was dismissed (answer --reject), which ends its step. Continue with: followup ${job.id} "<message>"`;
}

registerReportSection({ id: "inbox", order: 150, render: (job) => renderInbox(job), summary: (job) => renderInbox(job) });
registerReportSection({ id: "dismissed-input", order: 110, render: dismissedLine, summary: dismissedLine });
