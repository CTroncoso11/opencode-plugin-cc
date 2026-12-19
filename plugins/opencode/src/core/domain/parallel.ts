// Parent jobs that run several task jobs (fanout, best-of, queue): the
// snapshot of their children in `job.parallel`, and the queue file.

import type { ModelChoice } from "./config.ts";

export type ParallelKind = "fanout" | "best-of" | "queue";

export interface EntryWorktree {
  readonly path: string;
  readonly branch: string;
}

/** One child of a parent job, as `job.parallel.children` stores it. */
export interface ParallelEntry {
  readonly n: number;
  readonly jobId: string;
  readonly label: string;
  readonly title: string;
  readonly model: string | null;
  readonly status: string;
  readonly files: ReadonlyArray<string>;
  readonly insertions: number;
  readonly deletions: number;
  readonly costUSD: number | null;
  readonly tokens: number | null;
  readonly durationMs: number | null;
  readonly verify: { readonly passed: boolean } | null;
  readonly overlaps: ReadonlyArray<string>;
  readonly applied: boolean | null;
  readonly conflicts: ReadonlyArray<string>;
  readonly discarded: boolean;
  readonly error: string | null;
  readonly worktree: EntryWorktree | null;
  readonly picked?: boolean;
  readonly emptyRemoved?: boolean;
}

/** `job.parallel` of a parent job. */
export interface ParallelInfo {
  readonly kind: ParallelKind;
  readonly base: string | null;
  readonly children: ReadonlyArray<ParallelEntry>;
}

/** What a child task asks for, as `task` builds it. */
export type ChildRequest = {
  readonly taskText: string;
  readonly agentName: string;
  readonly isWrite: boolean;
  readonly resumeSessionId: null;
  readonly model: string | null;
  readonly profile: string | null;
  /** What chose the model; a model the caller named is never replaced by routing. */
  readonly routing: Readonly<Pick<ModelChoice, "profile" | "source">>;
  readonly flags: Readonly<Record<string, unknown>>;
};

/** A child to create: its entry label, job title and request (a queue item's request is read back from its file). */
export interface ChildSpec<Request extends Readonly<Record<string, unknown>> = ChildRequest> {
  readonly label: string;
  readonly title: string;
  readonly request: Request;
}

/** What an apply of several children did. */
export interface ParallelApplyOutcome {
  readonly applied: ReadonlyArray<ParallelEntry>;
  readonly conflicted: ReadonlyArray<ParallelEntry>;
  readonly skipped: ReadonlyArray<ParallelEntry>;
}

export interface QueueItem {
  readonly id: string;
  readonly title: string;
  readonly request: Readonly<Record<string, unknown>>;
  status: string;
  jobId: string | null;
  readonly addedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** queue.json of a workspace: the items, and the runner job that owns them. */
export interface QueueFile {
  items: QueueItem[];
  runner: string | null;
}
