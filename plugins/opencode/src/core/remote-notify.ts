// Send a finished job to the services in the `notifications` setting.

import { Clock, Effect, Layer } from "effect";
import { CONFIG_DEFAULTS } from "./domain/config.ts";
import { MIN_NOTIFY_SECONDS, remoteMessage, remoteRequests, type RemoteTarget } from "./domain/remote-notify.ts";
import type { JobRecord } from "./domain/job.ts";
import { Http, HttpLive, post } from "./services/Http.ts";
import { Settings, SettingsLive } from "./services/Settings.ts";

export interface RemoteDelivery {
  readonly target: RemoteTarget;
  readonly ok: boolean;
  readonly reason?: string;
}

/** Notify every configured service of the job's ending or of its wait for input; a service that fails does not stop the others, and nothing fails. */
export const notifyRemote = (job: JobRecord, workspace: string): Effect.Effect<ReadonlyArray<RemoteDelivery>, never, Settings | Http> =>
  Effect.gen(function* () {
    const { notifications } = yield* (yield* Settings).get(workspace);
    const message = remoteMessage(job, notifications.events ?? CONFIG_DEFAULTS.notifications.events ?? [], {
      minSeconds: notifications.minSeconds ?? MIN_NOTIFY_SECONDS,
      nowMs: yield* Clock.currentTimeMillis,
    });
    if (!message) return [];
    return yield* Effect.forEach(
      remoteRequests(notifications, message),
      ({ target, request }) => post(request).pipe(Effect.match({
        onFailure: ({ message }): RemoteDelivery => ({ target, ok: false, reason: message }),
        onSuccess: (): RemoteDelivery => ({ target, ok: true }),
      })),
      { concurrency: "unbounded" },
    );
  });

export const layer = Layer.mergeAll(SettingsLive, HttpLive);

/** For the promise-based job listeners of src/lib. */
export const notifyRemoteJob = (job: JobRecord, workspace: string): Promise<ReadonlyArray<RemoteDelivery>> =>
  Effect.runPromise(notifyRemote(job, workspace).pipe(Effect.provide(layer)));
