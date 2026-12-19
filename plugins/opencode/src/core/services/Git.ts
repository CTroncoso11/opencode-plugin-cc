import { Context, Effect, Layer, Option } from "effect";
import { diffSnapshots, getGitRoot, snapshotWorktree, worktreeChanges } from "../git.ts";
import type { SnapshotDiff } from "../domain/worktree.ts";
import { Process, ProcessLive } from "./Process.ts";

export type { SnapshotDiff };

/** Read-only git queries of a folder. None means not a repository, or git failed. */
export class Git extends Context.Service<Git, {
  readonly root: (directory: string) => Effect.Effect<Option.Option<string>>;
  /** The whole working tree as a git tree id, without touching the user's index. */
  readonly snapshot: (directory: string) => Effect.Effect<Option.Option<string>>;
  readonly diff: (directory: string, before: string, after: string, paths?: ReadonlyArray<string>) => Effect.Effect<Option.Option<SnapshotDiff>>;
  /** Changes in the working tree since a snapshot. */
  readonly changes: (directory: string, before: string) => Effect.Effect<Option.Option<SnapshotDiff>>;
}>()("opencode/Git") {}

export const GitOnProcess = Layer.effect(Git, Effect.gen(function* () {
  const proc = yield* Process;
  const onProcess = <A>(program: Effect.Effect<A | null, never, Process>) =>
    program.pipe(Effect.provideService(Process, proc), Effect.map(Option.fromNullishOr));
  return {
    root: (directory) => onProcess(getGitRoot(directory)),
    snapshot: (directory) => onProcess(snapshotWorktree(directory)),
    diff: (directory, before, after, paths) => onProcess(diffSnapshots(directory, before, after, paths)),
    changes: (directory, before) => onProcess(worktreeChanges(directory, before)),
  };
}));

export const GitLive = GitOnProcess.pipe(Layer.provide(ProcessLive));
