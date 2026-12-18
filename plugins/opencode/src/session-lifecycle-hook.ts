#!/usr/bin/env node

// Session lifecycle hook for the OpenCode companion. On SessionEnd it closes
// out the jobs whose worker process is gone.

import process from "node:process";
import { isActiveJob, workspaceJobs } from "./lib/job-control.ts";
import { isProcessAlive } from "./lib/process.ts";
import { upsertJob } from "./lib/state.ts";
import { resolveWorkspace } from "./lib/workspace.ts";

const event = process.argv[2];

async function main(): Promise<void> {
  if (event !== "SessionEnd") return;
  const workspace = await resolveWorkspace();
  for (const job of workspaceJobs(workspace).filter(isActiveJob)) {
    if (job.pid && !isProcessAlive(job.pid)) {
      upsertJob(workspace, {
        id: job.id,
        status: "failed",
        completedAt: new Date().toISOString(),
        errorMessage: "Session ended while job was running",
      });
    }
  }
}

// A hook never blocks the session: errors end it quietly.
main().catch(() => process.exit(0));
