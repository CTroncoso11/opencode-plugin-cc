#!/usr/bin/env node

// Session lifecycle hook for the OpenCode companion. On SessionEnd it closes
// out the jobs whose worker process is gone: a job whose session finished on
// the server is healed from it, the rest fail. A job that waits for an
// answer needs no worker and is kept.

import process from "node:process";
import { isActiveJob, readJob, workspaceJobs, type StoredJob } from "./lib/job-control.ts";
import { isProcessAlive } from "./lib/process.ts";
import { upsertJobWhen } from "./lib/state.ts";
import { resolveWorkspace } from "./lib/workspace.ts";

const event = process.argv[2];

const orphaned = (job: StoredJob | undefined): boolean =>
  isActiveJob(job) && job?.status !== "waiting-input" && !!job?.pid && !isProcessAlive(job.pid);

async function main(): Promise<void> {
  if (event !== "SessionEnd") return;
  const workspace = await resolveWorkspace();
  const stuck = workspaceJobs(workspace).filter(orphaned);
  if (stuck.length === 0) return;
  const { healJobs } = await import("./lib/auto-heal.ts");
  await healJobs(workspace, stuck).catch(() => undefined);
  for (const job of workspaceJobs(workspace).filter(orphaned)) {
    upsertJobWhen(workspace, {
      id: job.id,
      status: "failed",
      phase: "failed",
      completedAt: new Date().toISOString(),
      errorMessage: "Session ended while job was running",
    }, (current) => orphaned(current && readJob(current)));
  }
}

// A hook never blocks the session: errors end it quietly.
main().catch(() => process.exit(0));
