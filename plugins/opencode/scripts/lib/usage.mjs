// Token, cost and step totals of one OpenCode session.

const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/**
 * @typedef {{ input: number, output: number, reasoning: number, cacheRead: number, cacheWrite: number }} TokenTotals
 * @typedef {{ tokens: TokenTotals, costUSD: number, steps: number, cacheHitRatio: number|null }} SessionUsage
 */

/** @returns {SessionUsage} */
export function emptyUsage() {
  return { tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0, steps: 0, cacheHitRatio: null };
}

/**
 * Add the usage of session messages. Every message that carries tokens or
 * cost counts (assistant steps and compactions); each assistant message is one step.
 * @param {object[]} messages - V2 session messages
 * @returns {SessionUsage}
 */
export function sumUsage(messages) {
  const usage = emptyUsage();
  for (const message of messages) {
    if (message.type === "assistant") usage.steps++;
    const tokens = message.tokens;
    if (tokens) {
      usage.tokens.input += tokens.input ?? 0;
      usage.tokens.output += tokens.output ?? 0;
      usage.tokens.reasoning += tokens.reasoning ?? 0;
      usage.tokens.cacheRead += tokens.cache?.read ?? 0;
      usage.tokens.cacheWrite += tokens.cache?.write ?? 0;
    }
    usage.costUSD += message.cost ?? 0;
  }
  const prompt = usage.tokens.input + usage.tokens.cacheRead + usage.tokens.cacheWrite;
  usage.cacheHitRatio = prompt > 0 ? usage.tokens.cacheRead / prompt : null;
  return usage;
}

/**
 * A session's messages created at or after `sinceMs`, newest page first.
 * @param {{ getMessagePage: (sessionID: string, options: object) => Promise<{ data: object[], cursor?: { next?: string|null } }> }} client
 * @param {string} sessionID
 * @param {number} [sinceMs] - epoch ms on the server clock; 0 reads the whole session
 * @returns {Promise<object[]>}
 */
export async function sessionMessagesSince(client, sessionID, sinceMs = 0) {
  const messages = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data = [], cursor: next } = await client.getMessagePage(sessionID, { limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
    const recent = data.filter((message) => (message.time?.created ?? 0) >= sinceMs);
    messages.push(...recent);
    cursor = next?.next;
    if (!cursor || recent.length < data.length || data.length === 0) break;
  }
  return messages;
}

/**
 * Usage of a session's messages created at or after `sinceMs`.
 * @param {Parameters<typeof sessionMessagesSince>[0]} client
 * @param {string} sessionID
 * @param {number} [sinceMs] - epoch ms on the server clock; 0 counts the whole session
 * @returns {Promise<SessionUsage>}
 */
export async function usageForSession(client, sessionID, sinceMs = 0) {
  return sumUsage(await sessionMessagesSince(client, sessionID, sinceMs));
}
