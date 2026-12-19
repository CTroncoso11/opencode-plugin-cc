import fs from "node:fs";
import path from "node:path";
import { Context, Effect, Exit, Layer, Option, type Scope } from "effect";
import { literalPathspec } from "../../lib/git.ts";
import { crlfFiles, jobWorktreePath, keepLineEnds, parseApplyConflicts, readBytes } from "../../lib/worktree-files.ts";
import { unlinkSharedModules } from "../../lib/worktree-pool-files.ts";
import type {
  ApplyPatchOptions, ApplyResult, DiscardResult, JobWorktreeDiff, PatchChange, SnapshotObjects, SnapshotPatch, WorktreeInfo,
} from "../domain/worktree.ts";
import { GitError, WorktreeConflictError } from "../errors.ts";
import { gitOutput, gitSucceeds, gitText } from "../git.ts";
import { apiOf } from "../opencode/client.ts";
import { removeFolder } from "../remove-folder.ts";
import { deleteRefs, ignoredFiles, pinnedRefs, pinSnapshots, unpinSnapshots } from "../snapshot-refs.ts";
import { Git, GitLive } from "./Git.ts";
import { OpenCode, OpenCodeLive } from "./OpenCode.ts";
import { Process, ProcessLive } from "./Process.ts";
import { WorktreePool, WorktreePoolLive } from "./WorktreePool.ts";

export { deleteRefs, ignoredFiles, pinnedRefs, pinSnapshots, unpinSnapshots };

/** What to do with a scoped job worktree when its scope closes after success. */
export type WorktreePolicy = "apply" | "keep";

/** Job worktrees: a branch `opencode/<jobId>` checked out in the plugin data dir, and the snapshots of jobs. */
export class Worktree extends Context.Service<Worktree, {
  /**
   * A new worktree at `base`. On release: a successful scope with policy
   * "apply" applies the changes (conflicts leave them in place), "keep"
   * keeps the worktree; a failed or interrupted scope discards it.
   */
  readonly acquire: (repo: string, jobId: string, base: string, policy: WorktreePolicy) => Effect.Effect<WorktreeInfo, GitError, Scope.Scope>;
  readonly diff: (repo: string, worktree: WorktreeInfo) => Effect.Effect<JobWorktreeDiff, GitError>;
  /** Apply every change or none; conflicts fail with the files. */
  readonly apply: (repo: string, worktree: WorktreeInfo) => Effect.Effect<ApplyResult, WorktreeConflictError | GitError>;
  /** Remove the worktree and its branch; a folder still in use is the leftover. */
  readonly discard: (repo: string, worktree: WorktreeInfo) => Effect.Effect<DiscardResult, GitError>;
  /** Whether the worktree folder exists. */
  readonly present: (worktree: WorktreeInfo) => Effect.Effect<boolean>;
  /** Whether the worktree folder or its branch still exists. */
  readonly exists: (repo: string, worktree: WorktreeInfo) => Effect.Effect<boolean, GitError>;
  /** The binary-safe patch between two commits or trees, optionally only some paths. */
  readonly patch: (repo: string, from: string, to: string, paths?: ReadonlyArray<string>) => Effect.Effect<SnapshotPatch, GitError>;
  /**
   * Apply (or reverse) a patch to the working tree: every file or none; conflicts are reported, not failed.
   * Every check comes first and can be interrupted; the step that writes the files cannot.
   */
  readonly applyPatch: (repo: string, change: PatchChange, options?: ApplyPatchOptions) => Effect.Effect<ApplyResult, GitError>;
  /** Keep snapshot objects of a job reachable, so `git gc` keeps them. */
  readonly pin: (repo: string, jobId: string, objects: SnapshotObjects) => Effect.Effect<void, GitError>;
  /** Drop the snapshot refs of jobs. */
  readonly unpin: (repo: string, jobIds: ReadonlyArray<string>) => Effect.Effect<void, GitError>;
  /** The files git ignores. */
  readonly ignored: (repo: string, files: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, GitError>;
}>()("opencode/Worktree") {}

/** What the worktree programs run on. */
export const WorktreeEnv = Layer.mergeAll(ProcessLive, GitLive, OpenCodeLive, WorktreePoolLive);

/** The services the worktree programs need. */
export type WorktreeServices = Process | Git | OpenCode | WorktreePool;

const DIRECTORY_REMOVAL = { retries: 5, every: "200 millis" } as const;

const commitOf = (repo: string, rev: string) => gitOutput(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev]);

const branchExists = (repo: string, branch: string) => gitSucceeds(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);

/**
 * Remove a worktree folder and, when given, its branch. Missing pieces are
 * ignored. A folder another process still holds open is left behind, and
 * returned.
 */
const dropWorktree = (repo: string, worktreePath: string, branch: string | null) =>
  Effect.gen(function* () {
    unlinkSharedModules(worktreePath);
    yield* gitSucceeds(repo, ["worktree", "remove", "--force", worktreePath]);
    const leftover = yield* removeFolder(worktreePath, DIRECTORY_REMOVAL).pipe(Effect.as(null), Effect.orElseSucceed(() => worktreePath));
    yield* gitSucceeds(repo, ["worktree", "prune"]);
    if (branch) yield* gitSucceeds(repo, ["branch", "-D", branch]);
    return { leftover } satisfies DiscardResult;
  });

/**
 * Create a worktree on a new branch `opencode/<jobId>` at `base` (any
 * commit-ish, recorded as its commit id). Uncommitted changes in the
 * repository are not copied. A failure or an interruption removes the folder
 * and the branch this call made; a folder or branch that was there before is
 * left alone.
 */
export const createJobWorktree = (repo: string, jobId: string, base = "HEAD"): Effect.Effect<WorktreeInfo, GitError, WorktreeServices> =>
  Effect.gen(function* () {
    const commit = yield* commitOf(repo, `${base}^{commit}`);
    if (!commit) return yield* new GitError({ message: `Cannot create a worktree: "${base}" is not a commit in ${repo}.` });
    const worktreePath = jobWorktreePath(repo, jobId);
    const branch = `opencode/${jobId}`;
    const info: WorktreeInfo = { path: worktreePath, branch, base: commit };
    const hadFolder = fs.existsSync(worktreePath);
    const hadBranch = yield* branchExists(repo, branch);
    const make = Effect.gen(function* () {
      if (yield* (yield* WorktreePool).claim(repo, worktreePath, branch, commit)) return info;
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
      yield* gitText(repo, ["worktree", "add", "--quiet", "-b", branch, worktreePath, commit]);
      return info;
    });
    const undo = hadFolder
      ? (hadBranch ? Effect.void : gitSucceeds(repo, ["branch", "-D", branch]))
      : dropWorktree(repo, worktreePath, hadBranch ? null : branch);
    return yield* make.pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.ignore(undo))));
  });

/** The changes between two commits or trees, optionally only some paths, with a binary-safe patch. */
export const snapshotPatch = (repo: string, from: string, to: string, paths?: ReadonlyArray<string>): Effect.Effect<SnapshotPatch, GitError, Git | Process> =>
  Effect.gen(function* () {
    const changes = yield* (yield* Git).diff(repo, from, to, paths);
    if (Option.isNone(changes)) return yield* new GitError({ message: `Cannot compare ${from} with ${to}.` });
    const { pathspec, env } = literalPathspec(paths);
    const patch = changes.value.files.length > 0
      ? yield* gitText(repo, ["diff", "--binary", "--no-renames", "--full-index", from, to, ...pathspec], { env })
      : "";
    return { ...changes.value, patch };
  });

/** Everything the job changed in its worktree since `base`, committed or not, untracked files included. */
export const diffJobWorktree = (repo: string, worktree: WorktreeInfo): Effect.Effect<JobWorktreeDiff, GitError, Git | Process> =>
  Effect.gen(function* () {
    const tree = yield* (yield* Git).snapshot(worktree.path);
    if (Option.isNone(tree)) return yield* new GitError({ message: `Cannot read the job worktree at ${worktree.path}.` });
    return { ...yield* snapshotPatch(repo, worktree.base, tree.value), tree: tree.value };
  });

/**
 * Apply a patch to the repository's working tree, or reverse it. Nothing is
 * written unless every file applies cleanly; the index is never touched.
 * Lines keep their LF line ends when git would convert them to CRLF. The
 * check runs first and can be interrupted. The write is one uninterruptible
 * step, so the working tree is fully changed or not changed.
 */
export const applyPatch = (
  repo: string,
  { files, patch }: PatchChange,
  { reverse = false, checkOnly = false, eolSource }: ApplyPatchOptions = {},
): Effect.Effect<ApplyResult, GitError, Process> =>
  Effect.gen(function* () {
    if (files.length === 0) return { applied: !checkOnly, files, conflicts: [] };
    const processes = yield* Process;
    const mode = reverse ? ["--reverse"] : [];
    const crlf = crlfFiles(patch, files);
    const lfFiles = checkOnly ? [] : files.filter((file) => !crlf.has(file));
    const before = new Map(lfFiles.map((file) => [file, readBytes(path.join(repo, file))] as const));
    const apply = (args: ReadonlyArray<string>) => processes.run("git", ["apply", ...args, "--binary", ...mode, "-"], { cwd: repo, input: patch });
    const conflicted = (stderr: string): ApplyResult => {
      const conflicts = parseApplyConflicts(stderr);
      return { applied: false, files, conflicts: conflicts.length > 0 ? conflicts : files };
    };
    const check = yield* apply(["--check"]);
    if (check.exitCode !== 0) return conflicted(check.stderr);
    if (checkOnly) return { applied: false, files, conflicts: [] };
    return yield* Effect.uninterruptible(Effect.gen(function* () {
      const written = yield* apply([]);
      if (written.exitCode !== 0) return conflicted(written.stderr);
      keepLineEnds(repo, lfFiles, before, eolSource);
      return { applied: true, files, conflicts: [] };
    }));
  });

/** Apply the job's changes to the repository's working tree. Nothing is written unless every file applies cleanly. */
export const applyJobWorktree = (repo: string, worktree: WorktreeInfo): Effect.Effect<ApplyResult, GitError, Git | Process> =>
  Effect.gen(function* () {
    const { files, patch } = yield* diffJobWorktree(repo, worktree);
    return yield* applyPatch(repo, { files, patch }, { eolSource: worktree.path });
  });

/** Ask a running OpenCode server to let go of a directory it worked in; on Windows the server keeps it open, so it cannot be deleted. */
const releaseDirectory = (repo: string, directory: string) =>
  Effect.gen(function* () {
    const client = yield* (yield* OpenCode).client(repo, { start: false });
    yield* apiOf(client).releaseDirectory(directory);
  }).pipe(Effect.ignore);

/** Remove the job's worktree and its branch. Missing pieces are ignored. A folder another process still holds open is left behind, and returned. */
export const discardJobWorktree = (repo: string, worktree: WorktreeInfo): Effect.Effect<DiscardResult, never, Process | OpenCode> =>
  Effect.gen(function* () {
    if (fs.existsSync(worktree.path)) yield* releaseDirectory(repo, worktree.path);
    return yield* dropWorktree(repo, worktree.path, worktree.branch || null);
  });

/** Whether the worktree folder or its branch still exists. */
export const worktreeExists = (repo: string, worktree: WorktreeInfo): Effect.Effect<boolean, never, Process> =>
  Effect.gen(function* () {
    if (fs.existsSync(worktree.path)) return true;
    return worktree.branch ? yield* branchExists(repo, worktree.branch) : false;
  });

const applyOrConflict = (repo: string, worktree: WorktreeInfo): Effect.Effect<ApplyResult, WorktreeConflictError | GitError, Git | Process> =>
  applyJobWorktree(repo, worktree).pipe(
    Effect.flatMap((result) => result.conflicts.length > 0
      ? Effect.fail(new WorktreeConflictError({ message: `Conflicts in ${result.conflicts.join(", ")}; nothing was applied.`, conflicts: result.conflicts }))
      : Effect.succeed(result)),
  );

const live = <A, E, R extends WorktreeServices>(program: Effect.Effect<A, E, R>) => Effect.provide(program, WorktreeEnv);

export const WorktreeLive = Layer.succeed(Worktree, {
  acquire: (repo, jobId, base, policy) =>
    Effect.acquireRelease(
      live(createJobWorktree(repo, jobId, base)),
      (worktree, exit) => {
        if (Exit.isFailure(exit)) return Effect.ignore(live(discardJobWorktree(repo, worktree)));
        return policy === "apply" ? Effect.ignore(live(applyOrConflict(repo, worktree))) : Effect.void;
      },
      { interruptible: true },
    ),
  diff: (repo, worktree) => live(diffJobWorktree(repo, worktree)),
  apply: (repo, worktree) => live(applyOrConflict(repo, worktree)),
  discard: (repo, worktree) => live(discardJobWorktree(repo, { ...worktree })),
  present: (worktree) => Effect.sync(() => fs.existsSync(worktree.path)),
  exists: (repo, worktree) => live(worktreeExists(repo, worktree)),
  patch: (repo, from, to, paths) => live(snapshotPatch(repo, from, to, paths)),
  applyPatch: (repo, change, options) => live(applyPatch(repo, change, options)),
  pin: (repo, jobId, objects) => live(pinSnapshots(repo, jobId, objects)),
  unpin: (repo, jobIds) => live(unpinSnapshots(repo, jobIds)),
  ignored: (repo, files) => live(ignoredFiles(repo, files)),
});
