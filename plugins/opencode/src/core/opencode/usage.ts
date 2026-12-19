// A session's messages and usage, read page by page.

import { Effect } from "effect";
import { MAX_PAGES, PAGE_SIZE, sumUsage, type MessagePage, type MessagePager, type Usage, type UsageMessage } from "../../lib/usage.ts";
import type { SessionMessage } from "../../lib/opencode-server.ts";
import type { OpenCodeError } from "../errors.ts";
import type { OpenCodeApi } from "./api.ts";
import { request } from "./request.ts";

/** Where a session's message pages come from. */
export interface MessageSource<M extends UsageMessage, E = OpenCodeError> {
  readonly page: (sessionID: string, options: { readonly limit: number; readonly cursor?: string }) => Effect.Effect<MessagePage<M>, E>;
}

/** The pages of an OpenCode client's calls. */
export const apiMessages = (api: OpenCodeApi): MessageSource<SessionMessage> => ({
  page: (sessionID, options) => api.getMessagePage(sessionID, options),
});

/** The pages of a promise client; a request of it cannot be aborted. */
export const promiseMessages = <M extends UsageMessage>(client: MessagePager<M>): MessageSource<M> => ({
  page: (sessionID, options) => request(() => client.getMessagePage(sessionID, options)),
});

/** A session's messages created at or after `sinceMs` (server clock; 0 reads the whole session), newest page first. */
export const sessionMessages = <M extends UsageMessage, E>(source: MessageSource<M, E>, sessionID: string, sinceMs = 0): Effect.Effect<M[], E> =>
  Effect.gen(function* () {
    const messages: M[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data = [], cursor: next } = yield* source.page(sessionID, { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
      const recent = data.filter((message) => (message.time?.created ?? 0) >= sinceMs);
      messages.push(...recent);
      cursor = next?.next;
      if (!cursor || recent.length < data.length || data.length === 0) break;
    }
    return messages;
  });

/** Usage of a session's messages created at or after `sinceMs`; 0 counts the whole session. */
export const usageForSession = <M extends UsageMessage, E>(source: MessageSource<M, E>, sessionID: string, sinceMs = 0): Effect.Effect<Usage, E> =>
  Effect.map(sessionMessages(source, sessionID, sinceMs), sumUsage);
