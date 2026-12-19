// Notifications to ntfy, Discord or Slack when a job ends or waits (the
// `notifications` setting; the registration is in src/lib/job-hooks/remote-notify.ts).

import { Console, Effect } from "effect";
import type { JobRecord } from "../domain/job.ts";
import { layer, notifyRemote } from "../remote-notify.ts";

/** Send the job to every configured service and report each failed delivery on stderr; never fails. */
export const notifyJob = (job: JobRecord, workspace: string): Effect.Effect<void> =>
  notifyRemote(job, workspace).pipe(
    Effect.provide(layer),
    Effect.flatMap((deliveries) => Effect.forEach(
      deliveries.filter(({ ok }) => !ok),
      ({ target, reason }) => Console.error(`Notification to ${target} failed: ${reason}`),
      { discard: true },
    )),
  );
