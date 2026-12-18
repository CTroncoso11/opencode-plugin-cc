import { Context, Effect, Layer } from "effect";
import { sendNotification } from "../../../scripts/lib/notify.mjs";

export interface Notification {
  readonly title: string;
  readonly body: string;
}

/** Desktop notifications (`--notify`, `notify` setting). Never fails. */
export class Notifier extends Context.Service<Notifier, {
  /** Whether a notifier process was started. */
  readonly notify: (notification: Notification) => Effect.Effect<boolean>;
}>()("opencode/Notifier") {}

export const NotifierLive = Layer.succeed(Notifier, {
  notify: ({ title, body }) => Effect.sync(() => sendNotification(title, body)),
});

/** For runs that must stay quiet, and for tests. */
export const NotifierSilent = Layer.succeed(Notifier, { notify: () => Effect.succeed(false) });
