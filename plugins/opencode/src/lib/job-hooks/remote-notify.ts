// Notifications to ntfy, Discord or Slack when a job ends or waits (the `notifications` setting).

import { onJobFinished, onJobWaiting } from "../tracked-jobs.ts";
import type { JobFinishedListener } from "../../core/domain/hooks.ts";

const notify: JobFinishedListener = async (job, workspace) => {
  const { notifyRemoteJob } = await import("../../core/remote-notify.ts");
  for (const { target, ok, reason } of await notifyRemoteJob(job, workspace)) {
    if (!ok) process.stderr.write(`Notification to ${target} failed: ${reason}\n`);
  }
};

onJobFinished(notify);
onJobWaiting(notify);
