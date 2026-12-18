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

/** Files that differ between two snapshots; `lines` counts added plus removed lines. */
export interface SnapshotDiff {
  readonly files: ReadonlyArray<string>;
  readonly stat: string;
  readonly lines: number;
}

/** A snapshot diff with its binary-safe patch. */
export interface SnapshotPatch extends SnapshotDiff {
  readonly patch: string;
}

/** The patch of a job worktree and the tree its content was recorded as. */
export interface JobWorktreeDiff extends SnapshotPatch {
  readonly tree: string;
}

/** What `applyPatch` writes: the files and their patch. */
export interface PatchChange {
  readonly files: ReadonlyArray<string>;
  readonly patch: string;
}

export interface ApplyPatchOptions {
  readonly reverse?: boolean;
  /** Report conflicts without writing. */
  readonly checkOnly?: boolean;
  /** A folder whose files give the line ends of files new to the repository. */
  readonly eolSource?: string | undefined;
}

/** Commits or trees pinned under a job's snapshot refs, by name. */
export type SnapshotObjects = Readonly<Record<string, string | null | undefined>>;

/** The outcome of `apply`: the worktree stays when it is kept or on a conflict. */
export interface ApplyOutcome extends ApplyResult, DiscardResult {
  readonly kept: boolean;
}

/** The outcome of `discard`; `state` is the isolation state before the call, as recorded. */
export interface DiscardOutcome extends DiscardResult {
  readonly files: ReadonlyArray<string>;
  readonly state: string;
}

/** The outcome of `undo`. */
export interface UndoResult extends ApplyResult {
  readonly action: "discard" | "revert";
  /** Files that changed while the job ran, but not by OpenCode; left alone. */
  readonly skipped?: ReadonlyArray<string>;
  /** Files OpenCode changed that git ignores; they cannot be restored. */
  readonly ignored?: ReadonlyArray<string>;
  /** The server did not say which files OpenCode changed. */
  readonly unverified?: boolean;
  readonly leftover?: string | null;
}

/** A job whose changes were reverted (`job.undone`). */
export const UndoneInfo = Schema.Struct({
  at: Schema.String,
  files: Schema.optional(Schema.Array(Schema.String)),
  skipped: Schema.optional(Schema.Array(Schema.String)),
});
export type UndoneInfo = typeof UndoneInfo.Type;
