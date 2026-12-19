import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sumUsage, emptyUsage, type MessagePage, type TokenCounts, type UsageMessage } from "../plugins/opencode/src/lib/usage.ts";
import { usageForSession } from "./promise-api/opencode.ts";
import { serveV2 } from "./v2-fixture.mjs";

const step = (created: number, tokens: TokenCounts | undefined, cost: number | undefined): UsageMessage =>
  ({ type: "assistant", time: { created }, tokens, cost });
const tokens = (input: number, output: number, read = 0, write = 0, reasoning = 0): TokenCounts =>
  ({ input, output, reasoning, cache: { read, write } });

describe("usage", () => {
  it("adds tokens, cost and steps of assistant messages and compactions", () => {
    const usage = sumUsage([
      step(1, tokens(100, 20, 300, 0, 5), 0.01),
      { type: "user", time: { created: 2 } },
      step(3, tokens(50, 10, 0, 50), 0.02),
      { type: "compaction", time: { created: 4 }, tokens: tokens(10, 5), cost: 0.001 },
      step(5, undefined, undefined),
    ]);
    assert.deepEqual(usage.tokens, { input: 160, output: 35, reasoning: 5, cacheRead: 300, cacheWrite: 50 });
    assert.equal(usage.steps, 3);
    assert.ok(Math.abs(usage.costUSD - 0.031) < 1e-9);
    assert.equal(usage.cacheHitRatio, 300 / 510);
  });

  it("has no cache ratio without prompt tokens", () => {
    assert.deepEqual(sumUsage([]), emptyUsage());
    assert.equal(sumUsage([]).cacheHitRatio, null);
  });

  it("pages through a session newest first and stops at sinceMs", async () => {
    const pages: Readonly<Record<string, MessagePage<UsageMessage>>> = {
      first: { data: [step(50, tokens(1, 1), 1), step(40, tokens(1, 1), 1)], cursor: { next: "second" } },
      second: { data: [step(30, tokens(1, 1), 1), step(20, tokens(1, 1), 1)], cursor: { next: "third" } },
      third: { data: [step(10, tokens(1, 1), 1)], cursor: { next: null } },
    };
    const requests: Array<{ readonly sessionID: string; readonly limit: number; readonly cursor?: string }> = [];
    const client = {
      getMessagePage: async (sessionID: string, options: { readonly limit: number; readonly cursor?: string }) => {
        requests.push({ sessionID, ...options });
        return pages[options.cursor ?? "first"] ?? {};
      },
    };
    const all = await usageForSession(client, "ses_1");
    assert.equal(all.steps, 5);
    assert.equal(all.costUSD, 5);
    assert.deepEqual(requests.map((r) => r.cursor), [undefined, "second", "third"]);
    assert.equal(requests[0]?.sessionID, "ses_1");

    requests.length = 0;
    const since = await usageForSession(client, "ses_1", 35);
    assert.equal(since.steps, 2);
    assert.deepEqual(requests.map((r) => r.cursor), [undefined, "second"], "older pages are not read");
  });

  it("reads the first page newest first and later pages by cursor alone", async (t) => {
    const { client, calls, sessionID } = await serveV2(t);
    await client.getMessagePage(sessionID, { limit: 5 });
    await client.getMessagePage(sessionID, { limit: 5, cursor: "next-page" });
    const [first, second] = calls.filter((c) => c.path.endsWith("/message"));
    assert.equal(first?.query.get("order"), "desc");
    assert.equal(second?.query.get("cursor"), "next-page");
    assert.equal(second?.query.has("order"), false);
    assert.equal((await usageForSession(client, sessionID)).steps, 1);
  });
});
