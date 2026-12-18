import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Effect } from "effect";
import { JobPruner, JobPrunerLive } from "../../plugins/opencode/src/core/services/JobPruner.ts";
import { saveState } from "../../plugins/opencode/src/lib/state.ts";
import { cleanupTmpDir, createTmpDir } from "../helpers.mjs";
import { storedJobs, useDataDir } from "../support.ts";

const DAY = 86_400_000;

test("JobPruner loads the packs itself, so the jobs they retain are kept", async (t) => {
  useDataDir(t, createTmpDir("job-pruner-data"));
  const workspace = createTmpDir("job-pruner-workspace");
  t.after(() => cleanupTmpDir(workspace));
  const old = new Date(Date.now() - 30 * DAY).toISOString();
  saveState(workspace, {
    config: {},
    jobs: [
      { id: "task-old", status: "completed", completedAt: old, updatedAt: old },
      { id: "task-pending", status: "completed", completedAt: old, updatedAt: old, worktree: { path: path.join(workspace, "gone"), branch: "opencode/task-pending", base: "abc" } },
    ],
  });
  const prune = Effect.flatMap(JobPruner, (pruner) => pruner.prune(workspace, { days: 7, dryRun: false }));
  const report = await Effect.runPromise(prune.pipe(Effect.provide(JobPrunerLive)));
  assert.deepEqual(report.removedJobs, ["task-old"]);
  assert.deepEqual(storedJobs(workspace).map((job) => job.id), ["task-pending"], "the safety pack keeps a worktree not yet applied or discarded");
});
