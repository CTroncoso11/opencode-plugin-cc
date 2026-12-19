// What a session waits on (questions, permission requests) and the answers.

import { Effect } from "effect";
import { formItem, permissionItem, type InboxItem, type InboxReply } from "../../lib/inbox.ts";

type Listing<E> = Effect.Effect<ReadonlyArray<unknown> | null | undefined, E>;

/** The calls that read what a session waits on. */
export interface PendingInputSource<E> {
  readonly listForms: (sessionId: string) => Listing<E>;
  readonly listPermissions: (sessionId: string) => Listing<E>;
}

/** Everything the session waits on: permission requests first, then forms (the question tool opens a form). */
export const readPendingInput = <E>(source: PendingInputSource<E>, sessionId: string): Effect.Effect<InboxItem[], E> =>
  Effect.all([source.listPermissions(sessionId), source.listForms(sessionId)], { concurrency: "unbounded" }).pipe(
    Effect.map(([permissions, forms]) => [...(permissions ?? []).map(permissionItem), ...(forms ?? []).map(formItem)]),
  );

type FormAnswer = Extract<InboxReply, { readonly answer: unknown }>["answer"];

/** The calls that answer a waiting item. */
export interface InboxReplier<E> {
  readonly replyPermission: (sessionId: string, requestId: string, decision: "once" | "always" | "reject", message?: string) => Effect.Effect<unknown, E>;
  readonly replyForm: (sessionId: string, formId: string, answer: FormAnswer) => Effect.Effect<unknown, E>;
  readonly cancelForm: (sessionId: string, formId: string, message?: string) => Effect.Effect<unknown, E>;
}

/** Send a planned reply for the item with `itemId`. */
export const sendReply = <E>(replier: InboxReplier<E>, sessionId: string, itemId: string, reply: InboxReply): Effect.Effect<void, E> => {
  if ("decision" in reply) return Effect.asVoid(replier.replyPermission(sessionId, itemId, reply.decision, reply.message));
  if ("dismissed" in reply) return Effect.asVoid(replier.cancelForm(sessionId, itemId, reply.message));
  return Effect.asVoid(replier.replyForm(sessionId, itemId, reply.answer));
};
