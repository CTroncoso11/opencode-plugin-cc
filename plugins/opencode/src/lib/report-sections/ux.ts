// UX pack: title, recipe, follow-up chain, attachments and the OpenCode deep link.

import { isActiveJob, jobTitle } from "../jobs.ts";
import { registerReportSection, type ReportJob } from "../render.ts";

/** The link that opens a session in the OpenCode app. */
export function sessionDeepLink(sessionId: string | null | undefined): string | null {
  return sessionId ? `opencode://session/${encodeURIComponent(sessionId)}` : null;
}

function renderDetails(job: ReportJob): string | null {
  const title = jobTitle(job);
  const link = sessionDeepLink(job.opencodeSessionId);
  const lines = [
    title && `- **Title**: ${title}`,
    job.recipe && `- **Recipe**: ${job.recipe}`,
    job.parentJobId && `- **Follow-up of**: ${job.parentJobId}`,
    job.files?.length && `- **Attached**: ${job.files.join(", ")}`,
    link && `- **Open in OpenCode**: ${link}`,
    job.type === "task" && job.opencodeSessionId && !isActiveJob(job) && `- **Continue**: followup ${job.id} "<message>"`,
  ];
  return lines.filter(Boolean).join("\n") || null;
}

registerReportSection({ id: "ux-details", order: 110, render: renderDetails, summary: renderDetails });
