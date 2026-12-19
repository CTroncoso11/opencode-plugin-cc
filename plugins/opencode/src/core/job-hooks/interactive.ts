// Relays OpenCode questions and permission requests of detached task runs
// (the registration is in src/lib/job-hooks/interactive.ts).

import { Effect } from "effect";
import { saveInbox } from "../../lib/inbox-state.ts";
import { readPendingInput, WAITING_STATUS } from "../../lib/inbox.ts";
import { findJob } from "../../lib/job-control.ts";
import { announceWaiting } from "../../lib/tracked-jobs.ts";
import type { JobContext } from "../domain/hooks.ts";
import { attemptPromise, commandFailed } from "../errors.ts";
import { settledPromise } from "../promise.ts";

const isWaiting = (ctx: JobContext): boolean => findJob(ctx.workspace, ctx.job.id)?.status === WAITING_STATUS;

/** Copy what the session waits for into the job's inbox, and announce the first wait. A server that does not answer leaves the inbox as it is. */
export const relayPendingInput = (ctx: JobContext) =>
  Effect.gen(function* () {
    if (!ctx.promptOptions.relayInput) return;
    const items = yield* settledPromise((signal) => readPendingInput(ctx.client, ctx.sessionId, signal), commandFailed).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (!items) return;
    const waitedBefore = isWaiting(ctx);
    saveInbox(ctx.workspace, ctx.job.id, items);
    if (!waitedBefore && isWaiting(ctx)) {
      yield* Effect.forkDetach(attemptPromise(() => announceWaiting(ctx.workspace, ctx.job.id)).pipe(Effect.ignore));
    }
  });

/** A run that ends has no open question: clear the inbox. */
export const clearInbox = (ctx: JobContext): void => {
  if (!ctx.promptOptions.relayInput) return;
  const inbox = findJob(ctx.workspace, ctx.job.id)?.["inbox"];
  if (Array.isArray(inbox) && inbox.length > 0) ctx.update({ inbox: [] });
};
