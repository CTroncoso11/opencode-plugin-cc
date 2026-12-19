// The refs that pin the snapshots of jobs, so `git gc` keeps what undo and apply need.

import { Effect } from "effect";
import type { SnapshotObjects } from "./domain/worktree.ts";
import { LEGACY_SNAPSHOT_REFS, snapshotRefRoot } from "../lib/worktree-files.ts";
import { Process } from "./services/Process.ts";

/** Keep snapshot objects reachable: each job gets refs under <snapshotRefRoot>/<id>/. */
export const pinSnapshots = (workspace: string, jobId: string, objects: SnapshotObjects) =>
  Effect.gen(function* () {
    const lines = Object.entries(objects)
      .filter(([, id]) => id)
      .map(([name, id]) => `update ${snapshotRefRoot(workspace)}/${jobId}/${name} ${id}\n`);
    if (lines.length > 0) yield* (yield* Process).run("git", ["update-ref", "--stdin"], { cwd: workspace, input: lines.join("") });
  });

/** The job ids that have pinned snapshot refs under `root`, with their ref names. */
export const pinnedRefs = (workspace: string, root: string) =>
  Effect.gen(function* () {
    const { stdout, exitCode } = yield* (yield* Process).run("git", ["for-each-ref", "--format=%(refname)", `${root}/`], { cwd: workspace });
    const byJob = new Map<string, string[]>();
    if (exitCode !== 0) return byJob;
    for (const ref of stdout.split(/\r?\n/).filter(Boolean)) {
      const jobId = ref.slice(root.length + 1).split("/")[0] ?? "";
      byJob.set(jobId, [...(byJob.get(jobId) ?? []), ref]);
    }
    return byJob;
  });

/** Delete refs in one git call. */
export const deleteRefs = (workspace: string, refs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (refs.length > 0) yield* (yield* Process).run("git", ["update-ref", "--stdin"], { cwd: workspace, input: refs.map((ref) => `delete ${ref}\n`).join("") });
  });

/**
 * Drop the snapshot refs of some jobs of this workspace, also those an
 * earlier build pinned under the shared refs/opencode/jobs/.
 */
export const unpinSnapshots = (workspace: string, jobIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (jobIds.length === 0) return;
    const refs: string[] = [];
    for (const root of [snapshotRefRoot(workspace), LEGACY_SNAPSHOT_REFS]) {
      const byJob = yield* pinnedRefs(workspace, root);
      refs.push(...jobIds.flatMap((id) => byJob.get(id) ?? []));
    }
    yield* deleteRefs(workspace, refs);
  });

/** The files git ignores, which snapshots do not hold. */
export const ignoredFiles = (workspace: string, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (files.length === 0) return [];
    const { stdout } = yield* (yield* Process).run("git", ["check-ignore", "-z", "--stdin"], { cwd: workspace, input: files.join("\0") });
    return stdout.split("\0").filter(Boolean);
  });
