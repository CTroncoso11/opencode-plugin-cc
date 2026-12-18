// Cross-review (setting `crossReview`): after an OpenCode write job changed
// files, tell Claude once to review the diff before it continues.

import { getConfig } from "./config.ts";
import { isFinishedJob, readJob, type StoredJob } from "./job-control.ts";
import { isRecord, isStringArray, type JsonRecord } from "./json.ts";
import { loadState, upsertJob } from "./state.ts";

export const CROSS_REVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_FILES_LISTED = 15;


/** A job that needs a cross-review, in the workspace it ran in. */
export interface CrossReviewEntry {
  readonly workspace: string;
  readonly job: StoredJob;
}

const recordField = (job: JsonRecord, key: string): JsonRecord | null => {
  const value = job[key];
  return isRecord(value) ? value : null;
};

/** The files a job changed (`job.filesChanged.files`). */
const changedFiles = (job: JsonRecord): string[] => {
  const files = recordField(job, "filesChanged")?.["files"];
  return isStringArray(files) ? files : [];
};

const finishedAt = (job: StoredJob): number => Date.parse(job.completedAt ?? job.updatedAt ?? "") || 0;

function needsCrossReview(job: StoredJob, sessionId: string | undefined, now: number): boolean {
  return job.type === "task"
    && isFinishedJob(job) && job.status !== "cancelled"
    && job.agent !== "plan" && recordField(job, "request")?.["isWrite"] !== false
    && changedFiles(job).length > 0
    && !recordField(job, "crossReview")?.["notifiedAt"]
    && now - finishedAt(job) <= CROSS_REVIEW_WINDOW_MS
    && (!sessionId || !job.sessionId || job.sessionId === sessionId);
}

export interface PendingOptions {
  /** The Claude session; jobs of other sessions are left out. */
  readonly sessionId?: string | undefined;
  readonly now?: number;
}

/**
 * Finished write jobs that changed files and were not yet handed to Claude
 * for review. Nothing when the workspace's `crossReview` setting is off.
 */
export function pendingCrossReviews(workspace: string, { sessionId, now = Date.now() }: PendingOptions = {}): StoredJob[] {
  if (!getConfig(workspace).crossReview) return [];
  return (loadState(workspace).jobs ?? []).map(readJob).filter((job) => needsCrossReview(job, sessionId, now));
}

function jobLine({ workspace, job }: CrossReviewEntry): string {
  const files = changedFiles(job);
  const listed = files.slice(0, MAX_FILES_LISTED).join(", ") + (files.length > MAX_FILES_LISTED ? `, and ${files.length - MAX_FILES_LISTED} more` : "");
  const label = job.title ? ` "${job.title}"` : "";
  const verify = recordField(job, "verify");
  const verifyText = verify?.["cmd"] ? ` Verify \`${String(verify["cmd"])}\` ${verify["passed"] ? "passed" : "failed"}.` : "";
  const where = job.worktree?.path
    ? `The changes are in its isolated worktree, not in the repository: git -C "${job.worktree.path}" diff ${job.worktree.base} (plus untracked files from git -C "${job.worktree.path}" status --short).`
    : `See: git -C "${workspace}" diff -- <files> (plus untracked files from git status --short).`;
  return `- Job ${job.id}${label} (${job.status ?? "unknown"}) changed ${files.length} file(s): ${listed}.${verifyText} ${where}`;
}

/** The instruction Claude gets for jobs that need a cross-review. */
export function crossReviewMessage(entries: ReadonlyArray<CrossReviewEntry>): string {
  return [
    "Cross-review (OpenCode crossReview setting): OpenCode changed files. Before you continue, review each diff yourself against the request: correctness, missed cases, tests, unrelated edits. Tell the user what you find; fix nothing unless the user asks.",
    ...entries.map(jobLine),
  ].join("\n");
}

/** Remember that Claude was told to review these jobs. */
export function markCrossReviewed(entries: ReadonlyArray<CrossReviewEntry>, notifiedAt: string = new Date().toISOString()): void {
  for (const { workspace, job } of entries) upsertJob(workspace, { id: job.id, crossReview: { notifiedAt } });
}
