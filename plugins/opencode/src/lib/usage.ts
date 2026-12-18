// Token, cost and step totals of one OpenCode session.

import type { Usage } from "../core/domain/usage.ts";

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

export type { Usage };

type Count = number | null | undefined;

/** Token counts as the server reports them (per message, day or model) or as the companion stores them. */
export interface TokenCounts {
  readonly input?: Count;
  readonly output?: Count;
  readonly reasoning?: Count;
  readonly cacheRead?: Count;
  readonly cacheWrite?: Count;
  readonly cache?: { readonly read?: Count; readonly write?: Count } | null | undefined;
}

/** The fields of a V2 session message that usage reads. */
export interface UsageMessage {
  readonly type?: string | undefined;
  readonly tokens?: TokenCounts | undefined;
  readonly cost?: number | undefined;
  readonly time?: { readonly created?: number | undefined } | undefined;
}

export interface MessagePage<M> {
  readonly data?: ReadonlyArray<M> | undefined;
  readonly cursor?: { readonly next?: string | null | undefined } | undefined;
}

export interface MessagePager<M extends UsageMessage> {
  readonly getMessagePage: (sessionID: string, options: { readonly limit: number; readonly cursor?: string }) => Promise<MessagePage<M>>;
}

export function emptyUsage(): Usage {
  return { tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0, steps: 0, cacheHitRatio: null };
}

/**
 * Add the usage of session messages. Every message that carries tokens or
 * cost counts (assistant steps and compactions); each assistant message is one step.
 */
export function sumUsage(messages: ReadonlyArray<UsageMessage>): Usage {
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let costUSD = 0;
  let steps = 0;
  for (const message of messages) {
    if (message.type === "assistant") steps++;
    const counts = message.tokens;
    if (counts) {
      tokens.input += counts.input ?? 0;
      tokens.output += counts.output ?? 0;
      tokens.reasoning += counts.reasoning ?? 0;
      tokens.cacheRead += counts.cache?.read ?? 0;
      tokens.cacheWrite += counts.cache?.write ?? 0;
    }
    costUSD += message.cost ?? 0;
  }
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  return { tokens, costUSD, steps, cacheHitRatio: prompt > 0 ? tokens.cacheRead / prompt : null };
}

/** A session's messages created at or after `sinceMs` (server clock; 0 reads the whole session), newest page first. */
export async function sessionMessages<M extends UsageMessage>(client: MessagePager<M>, sessionID: string, sinceMs = 0): Promise<M[]> {
  const messages: M[] = [];
  let cursor: string | null | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data = [], cursor: next } = await client.getMessagePage(sessionID, { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    const recent = data.filter((message) => (message.time?.created ?? 0) >= sinceMs);
    messages.push(...recent);
    cursor = next?.next;
    if (!cursor || recent.length < data.length || data.length === 0) break;
  }
  return messages;
}

/** Usage of a session's messages created at or after `sinceMs`; 0 counts the whole session. */
export async function usageForSession<M extends UsageMessage>(client: MessagePager<M>, sessionID: string, sinceMs = 0): Promise<Usage> {
  return sumUsage(await sessionMessages(client, sessionID, sinceMs));
}
