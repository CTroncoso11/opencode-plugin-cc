import { Schema } from "effect";

/** The isolated git worktree a job runs in (`job.worktree`). */
export const WorktreeInfo = Schema.Struct({ path: Schema.String, branch: Schema.String, base: Schema.String });
export type WorktreeInfo = typeof WorktreeInfo.Type;

export const IsolationState = Schema.Literals(["pending", "applied", "discarded", "undone"]);
export type IsolationState = typeof IsolationState.Type;

/** Where an isolated job's changes are (`job.isolation`). */
export const IsolationInfo = Schema.Struct({
  state: IsolationState,
  files: Schema.Array(Schema.String),
  stat: Schema.NullOr(Schema.String),
  tree: Schema.NullOr(Schema.String),
  patchFile: Schema.NullOr(Schema.String),
  at: Schema.String,
});
export type IsolationInfo = typeof IsolationInfo.Type;

/** Every change in a worktree since its base (`diffJobWorktree`). */
export interface WorktreeDiff {
  readonly files: ReadonlyArray<string>;
  readonly stat: string;
  readonly patch: string;
  readonly tree: string | null;
}

/** The outcome of a conflict-safe apply: nothing is written when `conflicts` is not empty. */
export interface ApplyResult {
  readonly applied: boolean;
  readonly files: ReadonlyArray<string>;
  readonly conflicts: ReadonlyArray<string>;
}

export interface DiscardResult {
  /** The folder another process still holds open (Windows), else null. */
  readonly leftover: string | null;
}

/** Files a job changed (`job.filesChanged`, `jobChanges`). */
export const ChangeSource = Schema.Literals(["git", "session", "tools"]);
export type ChangeSource = typeof ChangeSource.Type;
