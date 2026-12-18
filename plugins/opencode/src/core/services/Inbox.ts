import { Context, Effect, Layer } from "effect";
import { appendLine } from "../../lib/fs.ts";
import { readPendingInput, sendReply, type InboxReply } from "../../lib/inbox.ts";
import { applyInboxChange, inboxChange, inboxLogLine } from "../../lib/inbox-state.ts";
import type { InboxItem } from "../domain/inbox.ts";
import type { LockTimeoutError, OpenCodeError, StateError } from "../errors.ts";
import { nowIso } from "../time.ts";
import { OpenCode, OpenCodeLive, toOpenCodeError } from "./OpenCode.ts";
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

const request = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: toOpenCodeError });

export const InboxLive = Layer.effect(Inbox, Effect.gen(function* () {
  const opencode = yield* OpenCode;
  const store = yield* StateStore;
  return {
    pending: (directory, sessionId) =>
      Effect.gen(function* () {
        const client = yield* opencode.client(directory, { start: false });
        const items = yield* request(() => readPendingInput(client, sessionId));
        return { items, send: (itemId, reply) => request(() => sendReply(client, sessionId, itemId, reply)) };
      }),
    save: (workspace, jobId, items, answered = []) =>
      Effect.gen(function* () {
        if (answered.length === 0) {
          const current = (yield* store.load(workspace)).jobs.find((job) => job.id === jobId);
          if (!inboxChange(current, items, [])) return false;
        }
        const now = yield* nowIso;
        const change = yield* store.modify(workspace, (state) => [applyInboxChange(state, jobId, items, answered, now), state] as const);
        const message = change?.message;
        if (!message) return false;
        const log = yield* store.jobLogPath(workspace, jobId);
        yield* Effect.sync(() => appendLine(log, inboxLogLine(now, message)));
        return true;
      }),
  };
}));

/** Inbox with the live OpenCode service and the locked state store. */
export const InboxWithDeps = InboxLive.pipe(Layer.provideMerge(Layer.mergeAll(OpenCodeLive, StateStoreWithLock)));
