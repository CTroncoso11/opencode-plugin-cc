// Report sections for --verify and --plan-first.

import { registerReportSection } from "../render.mjs";

const VERIFY_OUTPUT_LINES = 40;

/**
 * @param {{ passed?: boolean|null, attempts?: number }} verify
 * @returns {string}
 */
function verifyResult(verify) {
  const attempts = verify.attempts ?? 0;
  return verify.passed === true
    ? `passed${attempts > 1 ? ` on attempt ${attempts}` : ""}`
    : verify.passed === false ? `failed (${attempts} attempt${attempts === 1 ? "" : "s"})` : "not run";
}

registerReportSection({
  id: "verify",
  order: 260,
  summary: (job) => (job.verify?.cmd ? `- **Verify**: \`${job.verify.cmd}\` ${verifyResult(job.verify)}` : null),
  render(job) {
    const verify = job.verify;
    if (!verify?.cmd) return null;
    const lines = ["### Verify", "", `- **Command**: \`${verify.cmd}\``, `- **Result**: ${verifyResult(verify)}`];
    if (verify.passed === false && verify.output) {
      lines.push("", "```", verify.output.split(/\r?\n/).slice(-VERIFY_OUTPUT_LINES).join("\n"), "```");
    }
    return lines.join("\n");
  },
});

function renderPlanApproval(job) {
  const approval = job.planApproval;
  if (!approval || job.status !== "completed") return null;
  if (approval.status === "approved") {
    return ["### Plan", "", `Approved; job ${approval.approvedBy ?? "unknown"} builds it in the same OpenCode session.`].join("\n");
  }
  if (approval.status === "superseded") {
    return ["### Plan", "", `Revised; approve the revised plan of job ${approval.supersededBy} instead.`].join("\n");
  }
  if (approval.status !== "pending") return null;
  return [
    "### Plan awaiting approval",
    "",
    "OpenCode only planned; no file was changed. To build this plan in the same OpenCode session:",
    "",
    `- approve: \`approve ${job.id} [notes]\` (or \`task --resume-job ${job.id} --approve\`)`,
    `- revise: \`task --resume-job ${job.id} --plan-first "<feedback>"\``,
  ].join("\n");
}

registerReportSection({ id: "plan-approval", order: 350, render: renderPlanApproval, summary: renderPlanApproval });
