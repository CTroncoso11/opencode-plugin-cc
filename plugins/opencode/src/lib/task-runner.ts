// Runs one task job to the end (src/core/task-runner.ts). The Effect code
// loads on the first run, so the modules that import this one stay light.

import type { TrackedResult } from "./tracked-jobs.ts";
import { runSignal } from "./run-signal.ts";

export async function runTask(workspace: string, jobId: string, request: unknown): Promise<TrackedResult> {
  const { runTaskPromise } = await import("../core/task-runner.ts");
  return runTaskPromise(workspace, jobId, request, runSignal());
}
