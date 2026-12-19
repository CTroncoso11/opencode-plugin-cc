#!/usr/bin/env node

// Session lifecycle hook for the OpenCode companion. On SessionEnd it closes
// out the jobs whose worker process is gone: a job whose session finished on
// the server is healed from it, the rest fail. A job that waits for an
// answer needs no worker and is kept.

import process from "node:process";
import { Effect } from "effect";
import { attempt } from "./core/errors.ts";
import { runHook } from "./core/hook-main.ts";
import { GitLive } from "./core/services/Git.ts";
import { JobHealer, JobHealerLive } from "./core/services/JobHealer.ts";
import { resolveWorkspace } from "./core/services/Workspace.ts";
import { isActiveJob, readJob, workspaceJobs, type StoredJob } from "./lib/job-control.ts";
import { isProcessAlive } from "./lib/process.ts";
import { upsertJobWhen } from "./lib/state.ts";

const event = process.argv[2];

const orphaned = (job: StoredJob | undefined): boolean =>
  isActiveJob(job) && job?.status !== "waiting-input" && !!job?.pid && !isProcessAlive(job.pid);

const failOrphans = (workspace: string) =>
  Effect.forEach(workspaceJobs(workspace).filter(orphaned), (job) =>
    attempt(() => upsertJobWhen(workspace, {
      id: job.id,
      status: "failed",
      phase: "failed",
      completedAt: new Date().toISOString(),
      errorMessage: "Session ended while job was running",
    }, (current) => orphaned(current && readJob(current)))));

const program = Effect.gen(function* () {
  if (event !== "SessionEnd") return;
  const workspace = yield* resolveWorkspace().pipe(Effect.provide(GitLive));
  const stuck = workspaceJobs(workspace).filter(orphaned);
  if (stuck.length === 0) return;
  yield* Effect.flatMap(JobHealer, (healer) => healer.heal(workspace, stuck.map((job) => job.id))).pipe(Effect.provide(JobHealerLive), Effect.ignore);
  yield* failOrphans(workspace);
});

// A hook never blocks the session: errors end it quietly.
void runHook(program, () => process.exit(0));
