// The OpenCode background jobs of a job's session.

import { describeBackgroundJobs } from "../progress-text.ts";
import { registerReportSection } from "../render.ts";

registerReportSection({
  id: "background-jobs",
  order: 350,
  render: (job) => {
    const lines = describeBackgroundJobs(job.backgroundJobs);
    return lines.length ? ["### OpenCode Background Jobs", "", ...lines.map((line) => `- ${line}`)].join("\n") : null;
  },
  summary: (job) => {
    const lines = describeBackgroundJobs(job.backgroundJobs);
    return lines.length ? `- **OpenCode Background Jobs**: ${lines.join("; ")}` : null;
  },
});
