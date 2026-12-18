import { Context, Effect, Layer, Option } from "effect";
import { diffSnapshots, getGitRoot, snapshotWorktree, worktreeChanges } from "../../../scripts/lib/git.mjs";

/** Files that differ between two snapshots; `lines` counts added plus removed lines. */
export interface SnapshotDiff {
  readonly files: ReadonlyArray<string>;
  readonly stat: string;
  readonly lines: number;
}

/** Read-only git queries of a folder. None means not a repository, or git failed. */
export class Git extends Context.Service<Git, {
  readonly root: (directory: string) => Effect.Effect<Option.Option<string>>;
  /** The whole working tree as a git tree id, without touching the user's index. */
  readonly snapshot: (directory: string) => Effect.Effect<Option.Option<string>>;
  readonly diff: (directory: string, before: string, after: string, paths?: ReadonlyArray<string>) => Effect.Effect<Option.Option<SnapshotDiff>>;
  /** Changes in the working tree since a snapshot. */
  readonly changes: (directory: string, before: string) => Effect.Effect<Option.Option<SnapshotDiff>>;
}>()("opencode/Git") {}

export const GitLive = Layer.succeed(Git, {
  root: (directory) => Effect.promise(() => getGitRoot(directory)).pipe(Effect.map(Option.fromNullishOr)),
  snapshot: (directory) => Effect.promise(() => snapshotWorktree(directory)).pipe(Effect.map(Option.fromNullishOr)),
  diff: (directory, before, after, paths) =>
    Effect.promise(() => diffSnapshots(directory, before, after, paths ? [...paths] : undefined)).pipe(Effect.map(Option.fromNullishOr)),
  changes: (directory, before) => Effect.promise(() => worktreeChanges(directory, before)).pipe(Effect.map(Option.fromNullishOr)),
});
