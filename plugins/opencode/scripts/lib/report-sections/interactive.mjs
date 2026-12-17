// Report section for jobs that wait for an answer.

import { registerReportSection } from "../render.mjs";
import { renderInbox } from "../inbox.mjs";

registerReportSection({ id: "inbox", order: 150, render: (job) => renderInbox(job) });
