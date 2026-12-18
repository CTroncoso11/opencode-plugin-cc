// In-memory Worktree and JobHealer services for the flows hardening tests.

import { Effect, Layer, Option } from "effect";
import { GitError, WorktreeConflictError } from "../../../plugins/opencode/src/core/errors.ts";
import type { ApplyResult, DiscardResult, JobWorktreeDiff, WorktreeInfo } from "../../../plugins/opencode/src/core/domain/worktree.ts";
import { JobHealer } from "../../../plugins/opencode/src/core/services/JobHealer.ts";
import { Process } from "../../../plugins/opencode/src/core/services/Process.ts";
import { Worktree } from "../../../plugins/opencode/src/core/services/Worktree.ts";

export interface WorktreeBehavior {
  /** Worktree paths whose apply conflicts, with the files. */
  readonly conflicts?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Worktree paths whose apply fails with a git error. */
  readonly applyFails?: ReadonlyArray<string>;
  /** Worktree paths whose diff fails with a git error. */
  readonly diffFails?: ReadonlyArray<string>;
  /** Worktree paths whose discard fails or leaves the folder. */
  readonly discardFails?: ReadonlyArray<string>;
  readonly leftover?: ReadonlyArray<string>;
  readonly diff?: Partial<JobWorktreeDiff>;
}

export interface WorktreeCalls {
  readonly applied: string[];
  readonly discarded: string[];
  readonly diffed: string[];
}

const unused = () => Effect.die("not used by the flows tests");

export function fakeWorktree(behavior: WorktreeBehavior = {}) {
  const calls: WorktreeCalls = { applied: [], discarded: [], diffed: [] };
  const layer = Layer.succeed(Worktree, {
    acquire: unused, exists: unused, patch: unused, applyPatch: unused, pin: unused, unpin: unused, ignored: unused,
    present: () => Effect.succeed(true),
    diff: (_repo, worktree: WorktreeInfo) => behavior.diffFails?.includes(worktree.path)
      ? Effect.fail(new GitError({ message: `cannot diff ${worktree.path}` }))
      : Effect.sync(() => {
        calls.diffed.push(worktree.path);
        return { files: ["a.txt"], stat: " a.txt | 1 +\n 1 file changed, 1 insertion(+)", lines: 1, patch: "diff --git a/a.txt b/a.txt\n+x\n", tree: "tree", ...behavior.diff };
      }),
    apply: (_repo, worktree: WorktreeInfo) => {
      const conflicts = behavior.conflicts?.[worktree.path];
      if (conflicts) return Effect.fail(new WorktreeConflictError({ message: "conflict", conflicts }));
      if (behavior.applyFails?.includes(worktree.path)) return Effect.fail(new GitError({ message: `cannot apply ${worktree.path}` }));
      return Effect.sync((): ApplyResult => {
        calls.applied.push(worktree.path);
        return { applied: true, files: ["a.txt"], conflicts: [] };
      });
    },
    discard: (_repo, worktree: WorktreeInfo) => behavior.discardFails?.includes(worktree.path)
      ? Effect.fail(new GitError({ message: `cannot discard ${worktree.path}` }))
      : Effect.sync((): DiscardResult => {
        calls.discarded.push(worktree.path);
        return { leftover: behavior.leftover?.includes(worktree.path) ? worktree.path : null };
      }),
  });
  return { calls, layer };
}

/** A Process where every worker is gone unless `alive` lists its pid. */
export const fakeProcess = (alive: ReadonlyArray<number> = []) =>
  Layer.succeed(Process, {
    which: () => Effect.succeed(Option.none()),
    run: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
    isAlive: (pid) => Effect.succeed(alive.includes(pid)),
    runsScript: () => Effect.succeed(false),
    killTree: () => Effect.void,
    spawnOrphan: () => Effect.die("not used by the flows tests"),
    scoped: () => Effect.die("not used by the flows tests"),
  });

/** A JobHealer that counts the heal calls. */
export function fakeHealer() {
  const healed: Array<ReadonlyArray<string> | undefined> = [];
  const layer = Layer.succeed(JobHealer, {
    heal: (_workspace, jobIds) => Effect.sync(() => void healed.push(jobIds)),
    healable: () => Effect.succeed([]),
    healEach: () => Effect.succeed([]),
  });
  return { healed, layer };
}
