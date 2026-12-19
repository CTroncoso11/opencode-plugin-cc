// Cross-review (setting `crossReview`): after an OpenCode write job changed
// files, tell Claude once to review the diff before it continues.

import { getConfig } from "./config.ts";
import { isFinishedJob, readJob, type StoredJob } from "./job-control.ts";
import { isStringArray, recordField, type JsonRecord } from "./json.ts";
import { loadState, updateState, type JobData, type StateData } from "./state.ts";

export const CROSS_REVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_FILES_LISTED = 15;


/** A job that needs a cross-review, in the workspace it ran in. */
export interface CrossReviewEntry {
  readonly workspace: string;
  readonly job: StoredJob;
}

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

const pendingIn = (jobs: ReadonlyArray<JobData>, sessionId: string | undefined, now: number): StoredJob[] =>
  jobs.map(readJob).filter((job) => needsCrossReview(job, sessionId, now));

/**
 * Finished write jobs that changed files and were not yet handed to Claude
 * for review. Nothing when the workspace's `crossReview` setting is off.
 */
export function pendingCrossReviews(workspace: string, { sessionId, now = Date.now() }: PendingOptions = {}): StoredJob[] {
  if (!getConfig(workspace).crossReview) return [];
  return pendingIn(loadState(workspace).jobs ?? [], sessionId, now);
}

/**
 * Mark the jobs that need a cross-review as announced in `state`; the claimed
 * entries, none when there is nothing to claim (the state is then unchanged).
 */
export function claimIn(state: StateData, workspace: string, { sessionId, now = Date.now() }: PendingOptions, notifiedAt: string): CrossReviewEntry[] {
  const claimed: CrossReviewEntry[] = [];
  const ids = new Set(pendingIn(state.jobs ?? [], sessionId, now).map((job) => job.id));
  if (ids.size === 0) return claimed;
  state.jobs = (state.jobs ?? []).map((job) => {
    if (!ids.has(job.id)) return job;
    claimed.push({ workspace, job: readJob(job) });
    return { ...job, crossReview: { notifiedAt } };
  });
  return claimed;
}

/**
 * Take the jobs that need a cross-review and mark them as announced in one
 * locked update, so hooks that run together never announce the same job twice.
 * The hook uses the program in core/cross-review.ts, which skips the write
 * when nothing is claimed.
 */
export function claimCrossReviews(
  workspace: string,
  options: PendingOptions = {},
  notifiedAt: string = new Date().toISOString(),
): CrossReviewEntry[] {
  if (!getConfig(workspace).crossReview) return [];
  let claimed: CrossReviewEntry[] = [];
  updateState(workspace, (state) => {
    claimed = claimIn(state, workspace, options, notifiedAt);
  });
  return claimed;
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
