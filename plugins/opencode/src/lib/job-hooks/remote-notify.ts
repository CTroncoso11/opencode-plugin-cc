// Notifications to ntfy, Discord or Slack when a job ends (the `notifications` setting).

import { onJobFinished } from "../tracked-jobs.ts";

onJobFinished(async (job, workspace) => {
  const { notifyRemoteJob } = await import("../../core/remote-notify.ts");
  await notifyRemoteJob(job, workspace);
});
