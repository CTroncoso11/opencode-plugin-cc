// UX pack: title, recipe, follow-up chain, attachments and the OpenCode deep link.

import { registerReportSection } from "../render.mjs";
import { jobTitle } from "../job-filters.mjs";
import { isActiveJob } from "../job-control.mjs";

/**
 * The link that opens a session in the OpenCode app.
 * @param {string|null|undefined} sessionId
 * @returns {string|null}
 */
export function sessionDeepLink(sessionId) {
  return sessionId ? `opencode://session/${encodeURIComponent(sessionId)}` : null;
}

function renderDetails(job) {
  const title = jobTitle(job);
  const link = sessionDeepLink(job.opencodeSessionId);
  const lines = [
    title && `- **Title**: ${title}`,
    job.recipe && `- **Recipe**: ${job.recipe}`,
    job.parentJobId && `- **Follow-up of**: ${job.parentJobId}`,
    job.files?.length > 0 && `- **Attached**: ${job.files.join(", ")}`,
    link && `- **Open in OpenCode**: ${link}`,
    job.type === "task" && job.opencodeSessionId && !isActiveJob(job) && `- **Continue**: followup ${job.id} "<message>"`,
  ];
  return lines.filter(Boolean).join("\n") || null;
}

registerReportSection({ id: "ux-details", order: 110, render: renderDetails, summary: renderDetails });

