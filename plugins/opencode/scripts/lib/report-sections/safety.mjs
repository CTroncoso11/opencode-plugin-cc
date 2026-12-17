// Safety pack report sections: edit rules, isolated worktree, undo.

import fs from "node:fs";
import { registerReportSection } from "../render.mjs";

const MAX_PATCH_LINES = 150;

registerReportSection({
  id: "edit-rules",
  order: 260,
  render: (job) => {
    const rules = job.editRules;
    const outside = job.editViolations ?? [];
    if (!rules?.allow?.length && !rules?.allowProtected && outside.length === 0) return null;
    const lines = ["### Edit Rules", ""];
    if (rules?.allow?.length) lines.push(`- **Allowed paths**: ${rules.allow.join(", ")}`);
    if (rules?.allowProtected) lines.push("- **Protected paths**: edits allowed (--allow-protected)");
    if (outside.length > 0) {
      lines.push(`- **Warning**: files changed outside the edit rules (shell commands are not limited by them): ${outside.join(", ")}`);
    }
    return lines.join("\n");
  },
});

/**
 * @param {string|null|undefined} file
 * @returns {string|null}
 */
function readPatch(file) {
  try {
    return file ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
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
    if (state === "pending") {
      lines.push("", `Next: \`apply ${job.id}\` copies the changes into the workspace; \`discard ${job.id}\` removes the worktree.`);
    }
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
});
