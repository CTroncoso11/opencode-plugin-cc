import { Context, Effect, Layer } from "effect";
import type { InboxReply } from "../../lib/inbox.ts";
import { applyInboxChange, inboxLogLine } from "../../lib/inbox-state.ts";
import type { InboxItem } from "../domain/inbox.ts";
import type { LockTimeoutError, OpenCodeError, StateError } from "../errors.ts";
import { appendLogFileLine } from "../fs.ts";
import { nowIso } from "../time.ts";
import { apiOf } from "../opencode/client.ts";
import { readPendingInput, sendReply } from "../opencode/inbox.ts";
import { toPlainOpenCodeError } from "../opencode/request.ts";
import { OpenCode, OpenCodeLive } from "./OpenCode.ts";
import { StateStore, StateStoreWithLock } from "./StateStore.ts";

/** What one session waits on, and how to answer it. */
export interface PendingInbox {
  readonly items: ReadonlyArray<InboxItem>;
  readonly send: (itemId: string, reply: InboxReply) => Effect.Effect<void, OpenCodeError>;
}

/** The questions and permission requests a job's OpenCode session waits on. */
export class Inbox extends Context.Service<Inbox, {
  /** What the session waits on, read from a running service (never starts one) in `directory`. */
  readonly pending: (directory: string, sessionId: string) => Effect.Effect<PendingInbox, OpenCodeError>;
  /**
   * Save the waiting items on the job and switch it between running and
   * waiting-input, under the state lock; `answered` are item IDs just
   * replied to. Whether the record changed.
   */
  readonly save: (
    workspace: string, jobId: string, items: ReadonlyArray<InboxItem>, answered?: ReadonlyArray<string>,
  ) => Effect.Effect<boolean, StateError | LockTimeoutError>;
}>()("opencode/Inbox") {}

/** What the answer subcommand prints: the client's own message, without its error name. */
const plainly = (error: OpenCodeError): OpenCodeError => toPlainOpenCodeError(error.cause ?? error);

export const InboxLive = Layer.effect(Inbox, Effect.gen(function* () {
  const opencode = yield* OpenCode;
  const store = yield* StateStore;
  return {
    pending: (directory, sessionId) =>
      Effect.gen(function* () {
        const api = apiOf(yield* opencode.client(directory, { start: false }));
        const items = yield* readPendingInput(api, sessionId).pipe(Effect.mapError(plainly));
        return {
          items,
          send: (itemId, reply) => sendReply(api, sessionId, itemId, reply).pipe(Effect.mapError(plainly)),
        };
      }),
    save: (workspace, jobId, items, answered = []) =>
      Effect.gen(function* () {
        const now = yield* nowIso;
        const change = yield* store.modify(workspace, (state) => {
          const applied = applyInboxChange(state, jobId, items, answered, now);
          return [applied, applied ? state : null] as const;
        });
        const message = change?.message;
        if (!message) return false;
        yield* appendLogFileLine(yield* store.jobLogPath(workspace, jobId), inboxLogLine(now, message));
        return true;
      }),
  };
}));

/** Inbox with the live OpenCode service and the locked state store. */
export const InboxWithDeps = InboxLive.pipe(Layer.provideMerge(Layer.mergeAll(OpenCodeLive, StateStoreWithLock)));
