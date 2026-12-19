// What a review looks at: the target, whether it has changes, and the key of
// the review cache.

import crypto from "node:crypto";
import { Effect } from "effect";
import { branchDiff, CACHE_VERSION, LOCAL_BASES, workingTree, type ReviewClient } from "../lib/review.ts";
import type { ReviewCacheParts, ReviewTarget } from "./domain/review.ts";
import { UsageError, type CompanionFailure, type OpenCodeError } from "./errors.ts";
import { currentBranch, hasUncommittedChanges, mergeBase, resolveRev, snapshotWorktree, stagedTree } from "./git.ts";
import { request } from "./opencode/request.ts";
import { toPromise } from "./promise.ts";
import { Process, ProcessLive } from "./services/Process.ts";

export interface TargetRequest {
  readonly scope?: string | undefined;
  readonly base?: string | undefined;
}

/** The server calls a review target needs. */
export interface ReviewSource {
  readonly vcsStatus: Effect.Effect<ReadonlyArray<unknown>, OpenCodeError>;
  readonly vcsBase: Effect.Effect<{ readonly name?: string | undefined } | null | undefined, OpenCodeError>;
}

const hasChanges = (source: ReviewSource, workspace: string) =>
  Effect.gen(function* () {
    if (yield* hasUncommittedChanges(workspace)) return true;
    return (yield* source.vcsStatus).length > 0;
  });

/** A local main or master branch to diff against, unless one of them is the current branch. */
const localBase = (workspace: string, current: string | null) =>
  Effect.gen(function* () {
    if (current !== null && LOCAL_BASES.includes(current)) return null;
    for (const name of LOCAL_BASES) {
      if (yield* resolveRev(workspace, `refs/heads/${name}^{commit}`)) return name;
    }
    return null;
  });

/**
 * Decide what a review looks at. When the server detects no base branch, a
 * local main or master branch is used. Without a usable base branch (none
 * found, or the current branch is the base itself) the review falls back to
 * the working tree and says so in `note`.
 */
export const resolveReviewTarget = (
  source: ReviewSource,
  workspace: string,
  { scope = "auto", base }: TargetRequest = {},
): Effect.Effect<ReviewTarget, CompanionFailure, Process> =>
  Effect.gen(function* () {
    if (base) return branchDiff(base);
    if (scope === "staged") return { kind: "staged", label: "staged changes" };
    if (scope === "working-tree" || (scope === "auto" && (yield* hasChanges(source, workspace)))) return workingTree();
    const detected = yield* source.vcsBase.pipe(Effect.orElseSucceed(() => null));
    const name = detected?.name;
    const current = yield* currentBranch(workspace);
    if (name && name !== current) return branchDiff(name);
    const local = name ? null : yield* localBase(workspace, current);
    if (local) return branchDiff(local, `OpenCode detected no base branch, so the review uses the local ${local} branch. Pass --base <ref> to pick another one.`);
    const why = name ? `the current branch is the base branch ${name}` : "no base branch was detected";
    return workingTree(`Fell back to working tree changes because ${why}. Pass --base <ref> to review a branch diff.`);
  });

/** Reject a --base that git cannot resolve; outside a repository with commits git cannot tell, so the base is kept. */
export const assertReviewBase = (workspace: string, base: string | undefined): Effect.Effect<void, CompanionFailure, Process> =>
  Effect.gen(function* () {
    if (!base || !(yield* resolveRev(workspace, "HEAD^{commit}"))) return;
    if (!(yield* resolveRev(workspace, `${base}^{commit}`))) {
      return yield* new UsageError({ message: `--base ${base} is not a branch, tag or commit in ${workspace}.` });
    }
  });

/**
 * Whether the target has anything to review: the working tree or the staged
 * changes differ from HEAD, or HEAD has commits the base does not have. Null
 * when git cannot tell (no repository, no commit, unknown base).
 */
export const targetHasChanges = (workspace: string, target: ReviewTarget): Effect.Effect<boolean | null, CompanionFailure, Process> =>
  Effect.gen(function* () {
    const headTree = yield* resolveRev(workspace, "HEAD^{tree}");
    if (!headTree) return null;
    if (target.kind === "branch") {
      const ancestor = yield* mergeBase(workspace, target.base, "HEAD");
      return ancestor ? (yield* resolveRev(workspace, `${ancestor}^{tree}`)) !== headTree : null;
    }
    const tree = yield* (target.kind === "staged" ? stagedTree(workspace) : snapshotWorktree(workspace));
    return tree ? tree !== headTree : null;
  });

/** The content a review target covers, as git object ids. */
const targetContent = (workspace: string, target: ReviewTarget) => {
  if (target.kind === "staged") return stagedTree(workspace);
  if (target.kind === "branch") return resolveRev(workspace, `${target.base}^{commit}`);
  return snapshotWorktree(workspace);
};

/**
 * A key for the review cache: the same changes, target, model, focus and
 * adversarial model give the same key. Null when git cannot describe the
 * changes (no repository, no commit, unknown base).
 */
export const reviewCacheKey = (workspace: string, target: ReviewTarget, parts: ReviewCacheParts): Effect.Effect<string | null, CompanionFailure, Process> =>
  Effect.gen(function* () {
    const head = yield* resolveRev(workspace, "HEAD");
    const content = head ? yield* targetContent(workspace, target) : null;
    if (!content) return null;
    const material = JSON.stringify({ v: CACHE_VERSION, head, content, kind: target.kind, base: target.kind === "branch" ? target.base : null, ...parts });
    return crypto.createHash("sha256").update(material).digest("hex").slice(0, 32);
  });

const onProcess = <A>(program: Effect.Effect<A, CompanionFailure, Process>) => toPromise(program.pipe(Effect.provide(ProcessLive)));

const promiseSource = (client: ReviewClient): ReviewSource => ({
  vcsStatus: request(() => client.vcsStatus()),
  vcsBase: request(() => client.vcsBase()),
});

export const resolveReviewTargetPromise = (client: ReviewClient, workspace: string, options?: TargetRequest) =>
  onProcess(resolveReviewTarget(promiseSource(client), workspace, options));
export const assertReviewBasePromise = (workspace: string, base: string | undefined) => onProcess(assertReviewBase(workspace, base));
export const targetHasChangesPromise = (workspace: string, target: ReviewTarget) => onProcess(targetHasChanges(workspace, target));
export const reviewCacheKeyPromise = (workspace: string, target: ReviewTarget, parts: ReviewCacheParts) =>
  onProcess(reviewCacheKey(workspace, target, parts));
