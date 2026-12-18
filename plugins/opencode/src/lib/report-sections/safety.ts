// Safety pack report sections: edit rules, isolated worktree, undo.

import fs from "node:fs";
import { registerReportSection, type ReportJob } from "../render.ts";

const MAX_PATCH_LINES = 150;

function editRuleLines(job: ReportJob): string[] {
  const rules = job.editRules;
  const outside = job.editViolations ?? [];
  const lines: string[] = [];
  if (rules?.allow?.length) lines.push(`- **Allowed paths**: ${rules.allow.join(", ")}`);
  if (rules?.allowProtected) lines.push("- **Protected paths**: edits allowed (--allow-protected)");
  if (outside.length > 0) {
    lines.push(`- **Warning**: files changed outside the edit rules (shell commands are not limited by them): ${outside.join(", ")}`);
  }
  return lines;
}

registerReportSection({
  id: "edit-rules",
  order: 260,
  render: (job) => {
    const lines = editRuleLines(job);
    return lines.length > 0 ? ["### Edit Rules", "", ...lines].join("\n") : null;
  },
  summary: (job) => editRuleLines(job).join("\n") || null,
});

function readPatch(file: string | null | undefined): string | null {
  try {
    return file ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}

const UNFINISHED = new Set(["failed", "cancelled"]);

function nextStep(job: ReportJob): string {
  const choices = `\`apply ${job.id}\` copies the changes into the workspace; \`discard ${job.id}\` removes the worktree.`;
  return UNFINISHED.has(job.status ?? "") ? `Next: the job ${job.status}, so review the changes before you apply them. ${choices}` : `Next: ${choices}`;
}

registerReportSection({
  id: "isolation",
  order: 320,
  render: (job) => {
    if (!job.worktree) return null;
    const info = job.isolation;
    const state = info?.state ?? "pending";
    const lines = [
      "### Isolated Worktree",
      "",
      `- **Branch**: ${job.worktree.branch}`,
      `- **Path**: ${job.worktree.path}`,
      `- **State**: ${state}`,
    ];
    if (info?.patchFile) lines.push(`- **Patch**: ${info.patchFile}`);
    const patch = state === "pending" ? readPatch(info?.patchFile) : null;
    if (patch) {
      const patchLines = patch.replace(/\s+$/, "").split(/\r?\n/);
      lines.push("", "```diff", ...patchLines.slice(0, MAX_PATCH_LINES), "```");
      if (patchLines.length > MAX_PATCH_LINES) {
        lines.push(`(${patchLines.length - MAX_PATCH_LINES} more lines in the patch file)`);
      }
    } else if (state === "pending" && info && info.files.length === 0) {
      lines.push("", "The job changed no files in its worktree.");
    }
    if (state === "pending") lines.push("", nextStep(job));
    return lines.join("\n");
  },
  summary: (job) => {
    if (!job.worktree) return null;
    const info = job.isolation;
    const state = info?.state ?? "pending";
    const files = info?.files ? `, ${info.files.length} file(s) changed` : "";
    const lines = [`- **Isolated Worktree**: ${state}${files}, branch ${job.worktree.branch}${info?.patchFile ? ` (patch: ${info.patchFile})` : ""}`];
    if (state === "pending") lines.push(`- **Next**: ${nextStep(job).replace(/^Next: /, "")}`);
    return lines.join("\n");
  },
});

registerReportSection({
  id: "undo",
  order: 330,
  render: (job) => {
    if (!job.undone) return null;
    const files = job.undone.files ?? [];
    const skipped = job.undone.skipped ?? [];
    const lines = [`### Undone\n\nReverted ${files.length} file(s) at ${job.undone.at}${files.length ? `: ${files.join(", ")}` : ""}.`];
    if (skipped.length > 0) lines.push(`Left alone (changed while the job ran, but not by OpenCode): ${skipped.join(", ")}.`);
    return lines.join("\n");
  },
  summary: (job) => (job.undone ? `- **Undone**: ${(job.undone.files ?? []).length} file(s) at ${job.undone.at}` : null),
});
