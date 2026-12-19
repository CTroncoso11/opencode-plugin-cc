// Notifications to ntfy, Discord or Slack when a job ends or waits (the `notifications` setting).
// The program is in core/job-hooks/remote-notify.ts.

import { notifyJob } from "../../core/job-hooks/remote-notify.ts";
import { toPromise } from "../../core/promise.ts";
import { onJobFinished, onJobWaiting } from "../tracked-jobs.ts";
import type { JobFinishedListener } from "../../core/domain/hooks.ts";

const notify: JobFinishedListener = (job, workspace) => toPromise(notifyJob(job, workspace));

onJobFinished(notify);
onJobWaiting(notify);
