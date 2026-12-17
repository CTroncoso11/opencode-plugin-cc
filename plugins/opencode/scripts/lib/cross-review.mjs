// Cross-review (setting `crossReview`): after an OpenCode write job changed
// files, tell Claude once to review the diff before it continues.

import { getConfig } from "./config.mjs";
import { isFinishedJob } from "./job-control.mjs";
import { loadState, upsertJob } from "./state.mjs";

export const CROSS_REVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_FILES_LISTED = 15;

/**
 * Finished write jobs that changed files and were not yet handed to Claude
 * for review. Nothing when the workspace's `crossReview` setting is off.
 * @param {string} workspace
 * @param {{ sessionId?: string, now?: number }} [opts] - sessionId: the Claude session; jobs of other sessions are left out
 * @returns {object[]}
 */
export function pendingCrossReviews(workspace, { sessionId, now = Date.now() } = {}) {
  if (!getConfig(workspace).crossReview) return [];
  return (loadState(workspace).jobs ?? []).filter((job) =>
    job.type === "task" &&
    isFinishedJob(job) && job.status !== "cancelled" &&
    job.agent !== "plan" && job.request?.isWrite !== false &&
    (job.filesChanged?.files?.length ?? 0) > 0 &&
    !job.crossReview?.notifiedAt &&
    now - (Date.parse(job.completedAt ?? job.updatedAt) || 0) <= CROSS_REVIEW_WINDOW_MS &&
    (!sessionId || !job.sessionId || job.sessionId === sessionId));
}

/**
 * The instruction Claude gets for jobs that need a cross-review.
 * @param {{ workspace: string, job: object }[]} entries
 * @returns {string}
 */
export function crossReviewMessage(entries) {
  const lines = ["Cross-review (OpenCode crossReview setting): OpenCode changed files. Before you continue, review each diff yourself against the request: correctness, missed cases, tests, unrelated edits. Tell the user what you find; fix nothing unless the user asks."];
  for (const { workspace, job } of entries) {
    const files = job.filesChanged.files;
    const listed = files.slice(0, MAX_FILES_LISTED).join(", ") + (files.length > MAX_FILES_LISTED ? `, and ${files.length - MAX_FILES_LISTED} more` : "");
    const label = job.title ? ` "${job.title}"` : "";
    const verify = job.verify?.cmd ? ` Verify \`${job.verify.cmd}\` ${job.verify.passed ? "passed" : "failed"}.` : "";
    const where = job.worktree?.path
      ? `The changes are in its isolated worktree, not in the repository: git -C "${job.worktree.path}" diff ${job.worktree.base} (plus untracked files from git -C "${job.worktree.path}" status --short).`
      : `See: git -C "${workspace}" diff -- <files> (plus untracked files from git status --short).`;
    lines.push(`- Job ${job.id}${label} (${job.status}) changed ${files.length} file(s): ${listed}.${verify} ${where}`);
  }
  return lines.join("\n");
}

/**
 * Remember that Claude was told to review these jobs.
 * @param {{ workspace: string, job: object }[]} entries
 */
export function markCrossReviewed(entries) {
  const notifiedAt = new Date().toISOString();
  for (const { workspace, job } of entries) upsertJob(workspace, { id: job.id, crossReview: { notifiedAt } });
}
