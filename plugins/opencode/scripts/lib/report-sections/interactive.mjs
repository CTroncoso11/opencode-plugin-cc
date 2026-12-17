// Report sections for jobs that wait for an answer.

import { listReportSections, registerReportSection } from "../render.mjs";
import { isWaitingForInput, renderInbox } from "../inbox.mjs";

registerReportSection({ id: "inbox", order: 150, render: (job) => renderInbox(job) });

// A paused job has no output yet; hide the empty output block.
const output = listReportSections().find((section) => section.id === "output");
if (output) {
  registerReportSection({
    ...output,
    render: (job, resultData) => (isWaitingForInput(job) ? null : output.render(job, resultData)),
  });
}
