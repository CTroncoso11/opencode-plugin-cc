import { Effect } from "effect";
import * as git from "../../plugins/opencode/src/core/git.ts";
import { commandFailed } from "../../plugins/opencode/src/core/errors.ts";
import type { SnapshotDiff } from "../../plugins/opencode/src/core/domain/worktree.ts";
import type { GitOptions, PrivateIndexEnv } from "../../plugins/opencode/src/lib/git.ts";
import { onProcess } from "./process.ts";

export const gitOutput = (cwd: string, args: string[], opts: GitOptions = {}) => onProcess(git.gitOutput(cwd, args, opts));
export const getGitRoot = (cwd: string) => onProcess(git.getGitRoot(cwd));
export const withPrivateIndex = <T>(cwd: string, fn: (env: PrivateIndexEnv) => Promise<T | null>) =>
  onProcess(git.withPrivateIndex(cwd, (env) => Effect.tryPromise({ try: () => fn(env), catch: commandFailed })));
export const snapshotWorktree = (cwd: string) => onProcess(git.snapshotWorktree(cwd));
export const diffSnapshots = (cwd: string, before: string, after: string, paths?: ReadonlyArray<string>): Promise<SnapshotDiff | null> =>
  onProcess(git.diffSnapshots(cwd, before, after, paths));
export const worktreeChanges = (cwd: string, before: string | null | undefined): Promise<SnapshotDiff | null> => onProcess(git.worktreeChanges(cwd, before));

export const resolveRev = (cwd: string, rev: string) => onProcess(git.resolveRev(cwd, rev));
export const currentBranch = (cwd: string) => onProcess(git.currentBranch(cwd));
export const hasUncommittedChanges = (cwd: string) => onProcess(git.hasUncommittedChanges(cwd));
export const stagedTree = (cwd: string) => onProcess(git.stagedTree(cwd));
export const worktreeFingerprint = (cwd: string) => onProcess(git.worktreeFingerprint(cwd));
export const mergeBase = (cwd: string, a: string, b: string) => onProcess(git.mergeBase(cwd, a, b));
