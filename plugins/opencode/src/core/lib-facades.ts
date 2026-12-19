// The programs of core as promises, for the facades in src/lib (process, git,
// git-state, workspace). The last step of the move to Effect switches the
// callers to the programs and deletes this file with the facades.

import { Effect } from "effect";
import type { PrivateIndexEnv } from "../lib/git.ts";
import type { DetachedOptions, RunOptions } from "../lib/process.ts";
import * as git from "./git.ts";
import { toPromise } from "./promise.ts";
import { commandFailed, type CompanionFailure } from "./errors.ts";
import { GitLive } from "./services/Git.ts";
import { ProcessLive, run, spawnOrphan as spawnOrphanProgram, type Process } from "./services/Process.ts";
import { resolveJobWorkspace as resolveJobWorkspaceProgram, resolveWorkspace as resolveWorkspaceProgram } from "./services/Workspace.ts";

const onProcess = <A>(program: Effect.Effect<A, CompanionFailure, Process>) => toPromise(program.pipe(Effect.provide(ProcessLive)));

export const runCommand = (cmd: string, args: string[], opts: RunOptions) => onProcess(run(cmd, args, opts));

export const spawnOrphan = (cmd: string, args: string[], opts: DetachedOptions) => onProcess(spawnOrphanProgram(cmd, args, opts));

export const gitOutput = (...args: Parameters<typeof git.gitOutput>) => onProcess(git.gitOutput(...args));
export const getGitRoot = (...args: Parameters<typeof git.getGitRoot>) => onProcess(git.getGitRoot(...args));
export const withPrivateIndex = <T>(cwd: string, fn: (env: PrivateIndexEnv) => Promise<T | null>) =>
  onProcess(git.withPrivateIndex(cwd, (env) => Effect.tryPromise({ try: () => fn(env), catch: commandFailed })));
export const snapshotWorktree = (...args: Parameters<typeof git.snapshotWorktree>) => onProcess(git.snapshotWorktree(...args));
export const diffSnapshots = (...args: Parameters<typeof git.diffSnapshots>) => onProcess(git.diffSnapshots(...args));
export const worktreeChanges = (...args: Parameters<typeof git.worktreeChanges>) => onProcess(git.worktreeChanges(...args));
export const resolveRev = (...args: Parameters<typeof git.resolveRev>) => onProcess(git.resolveRev(...args));
export const currentBranch = (...args: Parameters<typeof git.currentBranch>) => onProcess(git.currentBranch(...args));
export const hasUncommittedChanges = (...args: Parameters<typeof git.hasUncommittedChanges>) => onProcess(git.hasUncommittedChanges(...args));
export const stagedTree = (...args: Parameters<typeof git.stagedTree>) => onProcess(git.stagedTree(...args));
export const worktreeFingerprint = (...args: Parameters<typeof git.worktreeFingerprint>) => onProcess(git.worktreeFingerprint(...args));
export const mergeBase = (...args: Parameters<typeof git.mergeBase>) => onProcess(git.mergeBase(...args));

export const resolveWorkspace = (cwd?: string) => toPromise(resolveWorkspaceProgram(cwd).pipe(Effect.provide(GitLive)));
export const resolveJobWorkspace = (cwd?: string) => toPromise(resolveJobWorkspaceProgram(cwd).pipe(Effect.provide(GitLive)));
