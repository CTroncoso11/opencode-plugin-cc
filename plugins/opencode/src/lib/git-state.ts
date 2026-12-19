// Read-only git facts for review targets, the review cache and the stop gate.
// The programs are in core/git.ts; the promise functions here are facades.

import type { WorktreeFingerprint } from "../core/git.ts";

export type { WorktreeFingerprint };

const facades = () => import("../core/lib-facades.ts");

/** The object id a revision (e.g. "HEAD", "main^{commit}", "HEAD^{tree}") names, or null. */
export const resolveRev = (cwd: string, rev: string): Promise<string | null> => facades().then((f) => f.resolveRev(cwd, rev));

/** The checked-out branch, or null (detached HEAD or no git). */
export const currentBranch = (cwd: string): Promise<string | null> => facades().then((f) => f.currentBranch(cwd));

/** Whether anything is uncommitted (untracked files count); null outside git. */
export const hasUncommittedChanges = (cwd: string): Promise<boolean | null> => facades().then((f) => f.hasUncommittedChanges(cwd));

/** The tree the index (the staged changes) would commit, written from a private copy of the index. */
export const stagedTree = (cwd: string): Promise<string | null> => facades().then((f) => f.stagedTree(cwd));

/** The working tree's content, HEAD and HEAD's tree; null outside git. */
export const worktreeFingerprint = (cwd: string): Promise<WorktreeFingerprint | null> => facades().then((f) => f.worktreeFingerprint(cwd));

/** The best common ancestor commit, or null. */
export const mergeBase = (cwd: string, a: string, b: string): Promise<string | null> => facades().then((f) => f.mergeBase(cwd, a, b));
