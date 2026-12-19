import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { byCost, formatCount, formatUSD, summarizeAudit, totalTokens, type SpendEntry } from "../../../plugins/opencode/src/lib/cost.ts";
import type { UsageClient } from "../../promise-api/opencode.ts";
import { sessionUsage, sessionMessages, usageForSession } from "../../promise-api/opencode.ts";
import type { ModelEntry } from "../../../plugins/opencode/src/core/domain/models.ts";
import { buildPriceTable, cacheSavings, lookupPrice, pricesFromModels, type ModelPrice } from "../../../plugins/opencode/src/core/domain/pricing.ts";
import { createTmpDir } from "../../helpers.mjs";
import { useDataDir } from "../../support.ts";
import { localDate } from "../../../plugins/opencode/src/lib/local-day.ts";
import { emptyUsage, sumUsage, type MessagePage, type UsageMessage } from "../../../plugins/opencode/src/lib/usage.ts";
import { usageOrNull } from "../../../plugins/opencode/src/core/domain/usage.ts";

describe("formatUSD", () => {
  it("shows two decimals from one dollar and zero", () => {
    assert.equal(formatUSD(0), "$0.00");
    assert.equal(formatUSD(1), "$1.00");
    assert.equal(formatUSD(12.345), "$12.35");
    assert.equal(formatUSD(-2), "$-2.00");
  });

  it("treats missing and non-numeric values as zero", () => {
    assert.equal(formatUSD(null), "$0.00");
    assert.equal(formatUSD(undefined), "$0.00");
    assert.equal(formatUSD(Number.NaN), "$0.00");
  });

  it("trims trailing zeros below one dollar", () => {
    assert.equal(formatUSD(0.5), "$0.50");
    assert.equal(formatUSD(0.0123), "$0.0123");
    assert.equal(formatUSD(0.01), "$0.01");
    assert.equal(formatUSD(0.00051), "$0.0005");
    assert.equal(formatUSD(0.00007), "$0.0001");
  });

  it("marks sub-hundredth-of-a-cent costs", () => {
    assert.equal(formatUSD(0.00004), "<$0.0001");
    assert.equal(formatUSD(0.000001), "<$0.0001");
  });

  it("does not use the tiny-cost label for small negative costs", () => {
    assert.equal(formatUSD(-0.00001), "$-0.00");
  });
});

describe("formatCount", () => {
  it("groups thousands and tolerates missing values", () => {
    assert.equal(formatCount(1234567), "1,234,567");
    assert.equal(formatCount(null), "0");
    assert.equal(formatCount(undefined), "0");
  });
});

describe("price table", () => {
  const models: ModelEntry[] = [
    { providerID: "p", id: "base", cost: [{ input: 1, output: 2, cache: { read: 0.1 } }, { tier: { size: 200 }, input: 3, output: 4 }] },
    { providerID: "p", id: "tiers", modelID: "alias", cost: [{ tier: { size: 500 }, input: 9, output: 9 }, { tier: { size: 100 }, input: 5, output: 6 }] },
    { providerID: "p", id: "unsized", cost: [{ tier: {}, input: 7, output: 8 }] },
    { providerID: "p", id: "free" },
    { providerID: "p", id: "nan", cost: [{ input: Number.NaN, output: 1 }] },
  ];
  const table = buildPriceTable(pricesFromModels(models), [], 0, false);
  const price = (ref: string | null | undefined) => lookupPrice(table, ref);

  it("picks the tier without a threshold", () => {
    assert.equal(price("p/base")?.input, 1);
  });

  it("falls back to the smallest tier and matches by model ID", () => {
    assert.equal(price("p/alias")?.input, 5);
    assert.equal(price("p/unsized")?.input, 7);
  });

  it("ignores a variant", () => {
    assert.equal(price("p/base#high")?.output, 2);
  });

  it("returns null when nothing usable is found", () => {
    assert.equal(price("p/free"), null);
    assert.equal(price("p/nan"), null);
    assert.equal(price("p/missing"), null);
    assert.equal(price("other/base"), null);
    assert.equal(price(null), null);
    assert.equal(price(undefined), null);
  });
});

describe("cacheSavings", () => {
  const at = (input: number, cacheRead: number): ModelPrice => ({ model: "p/m", input, output: 6, cacheRead, cacheWrite: 0, source: "server" });

  it("is the discount on the cached tokens", () => {
    assert.equal(cacheSavings(at(3, 0.5), 2_000_000), 5);
    assert.equal(cacheSavings(at(3, 0), 2_000_000), 6);
  });

  it("never goes below zero", () => {
    assert.equal(cacheSavings(at(1, 4), 2_000_000), 0);
  });
});

const assistant = (created: number, cacheRead: number, cost = 0.5): UsageMessage => ({
  type: "assistant", time: { created }, cost, tokens: { input: 10, output: 5, reasoning: 0, cache: { read: cacheRead, write: 0 } },
});

function client(pages: ReadonlyArray<MessagePage<UsageMessage>>, listModels: UsageClient<UsageMessage>["listModels"]): UsageClient<UsageMessage> & { readonly requests: unknown[] } {
  const requests: unknown[] = [];
  return {
    requests,
    getMessagePage: async (sessionID, options) => {
      requests.push({ sessionID, ...options });
      return pages[requests.length - 1] ?? {};
    },
    listModels,
  };
}

const priced = async () => ({ data: [{ providerID: "p", id: "m", cost: [{ input: 2, output: 2, cache: { read: 0.5 } }] }] });

const freshData = (t: TestContext) => useDataDir(t, createTmpDir("opencode-session-usage"));

describe("sessionUsage", () => {
  it("adds cache savings for the model that answered", async (t) => {
    freshData(t);
    const c = client([{ data: [assistant(5, 1_000_000)] }], priced);
    const usage = await sessionUsage(c, "ses", 0, "p/m");
    assert.equal(usage?.steps, 1);
    assert.equal(usage?.cacheSavingsUSD, 1.5);
  });

  it("uses messages that were already read, without paging", async (t) => {
    freshData(t);
    const c = client([], priced);
    const usage = await sessionUsage(c, "ses", 0, "p/m", [assistant(5, 1_000_000), assistant(6, 0)]);
    assert.equal(usage?.steps, 2);
    assert.equal(c.requests.length, 0);
  });

  it("has no savings without cache reads or a model", async (t) => {
    freshData(t);
    const noCache = await sessionUsage(client([{ data: [assistant(5, 0)] }], priced), "ses", 0, "p/m");
    assert.equal(noCache?.cacheSavingsUSD, null);
    const noModel = await sessionUsage(client([{ data: [assistant(5, 9)] }], priced), "ses", 0, null);
    assert.equal(noModel?.cacheSavingsUSD, null);
  });

  it("keeps the usage when prices cannot be read", async (t) => {
    freshData(t);
    const failing = async (): Promise<{ data: ModelEntry[] }> => {
      throw new Error("models offline");
    };
    const usage = await sessionUsage(client([{ data: [assistant(5, 9)] }], failing), "ses", 0, "p/m");
    assert.equal(usage?.steps, 1);
    assert.equal(usage?.cacheSavingsUSD, null);
  });

  it("is null when the messages cannot be read", async (t) => {
    freshData(t);
    const broken: UsageClient<UsageMessage> = {
      getMessagePage: async () => {
        throw new Error("server down");
      },
      listModels: priced,
    };
    assert.equal(await sessionUsage(broken, "ses", 0, "p/m"), null);
  });
});

describe("totalTokens", () => {
  it("adds both token shapes", () => {
    assert.equal(totalTokens({ input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 }), 15);
    assert.equal(totalTokens({ input: 1, output: 2, cache: { read: 4, write: 5 } }), 12);
  });

  it("prefers the stored shape over the server shape", () => {
    assert.equal(totalTokens({ cacheRead: 4, cache: { read: 100, write: 100 } }), 4 + 100);
  });

  it("treats null and missing counts as zero", () => {
    assert.equal(totalTokens(null), 0);
    assert.equal(totalTokens(undefined), 0);
    assert.equal(totalTokens({ input: null, output: undefined, cache: null }), 0);
  });
});

describe("summarizeAudit", () => {
  const at = (day: number, hour = 10): string => new Date(2026, 4, day, hour).toISOString();
  const entries: SpendEntry[] = [
    { ts: at(2), model: "a/x", workspace: "/w1", costUSD: 1, tokens: { input: 10, output: 0 } },
    { ts: at(1), model: "b/y", workspace: "/w2", costUSD: 3, tokens: { input: 5, output: 5 } },
    { ts: at(2, 15), model: "a/x", workspace: "/w2", costUSD: "oops", tokens: null },
    { ts: at(1, 8), model: null, workspace: null, costUSD: 3 },
  ];

  it("groups by day in date order, and by model and workspace most expensive first", () => {
    const summary = summarizeAudit(entries);
    assert.equal(summary.costUSD, 7);
    assert.equal(summary.jobs, 4);
    assert.equal(summary.tokens, 20);
    assert.deepEqual(summary.byDay.map((g) => [g.key, g.costUSD, g.jobs]), [
      [localDate(new Date(2026, 4, 1).getTime()), 6, 2],
      [localDate(new Date(2026, 4, 2).getTime()), 1, 2],
    ]);
    assert.deepEqual(summary.byModel.map((g) => g.key), ["agent default", "b/y", "a/x"]);
    assert.deepEqual(summary.byWorkspace.map((g) => g.key), ["/w2", "unknown", "/w1"]);
  });

  it("is empty for no entries", () => {
    assert.deepEqual(summarizeAudit([]), { costUSD: 0, jobs: 0, tokens: 0, byDay: [], byModel: [], byWorkspace: [] });
  });

  it("orders equal costs by key", () => {
    const groups = byCost([{ key: "b", costUSD: 1 }, { key: "a", costUSD: 1 }, { key: "c", costUSD: 2 }]);
    assert.deepEqual(groups.map((g) => g.key), ["c", "a", "b"]);
  });
});

describe("usage paging", () => {
  const message = (created: number): UsageMessage => ({ type: "assistant", time: { created }, cost: 1 });

  it("counts a message without a time as old", async () => {
    const pager = { getMessagePage: async () => ({ data: [{ type: "assistant", cost: 1 }] }) };
    assert.equal((await sessionMessages(pager, "s", 0)).length, 1);
    assert.equal((await sessionMessages(pager, "s", 1)).length, 0);
  });

  it("stops on an empty page even when the server names a next cursor", async () => {
    let calls = 0;
    const pager = {
      getMessagePage: async (): Promise<MessagePage<UsageMessage>> => {
        calls++;
        return { data: [], cursor: { next: "loop" } };
      },
    };
    assert.deepEqual(await sessionMessages(pager, "s"), []);
    assert.equal(calls, 1);
  });

  it("stops after 50 pages of an endless session", async () => {
    let calls = 0;
    const pager = {
      getMessagePage: async (): Promise<MessagePage<UsageMessage>> => {
        calls++;
        return { data: [message(10)], cursor: { next: `c${calls}` } };
      },
    };
    const usage = await usageForSession(pager, "s");
    assert.equal(calls, 50);
    assert.equal(usage.steps, 50);
  });

  it("treats a page without data as empty", async () => {
    const pager = { getMessagePage: async (): Promise<MessagePage<UsageMessage>> => ({}) };
    assert.deepEqual(await usageForSession(pager, "s"), emptyUsage());
  });

  it("propagates a failing page", async () => {
    const pager = {
      getMessagePage: async (): Promise<MessagePage<UsageMessage>> => {
        throw new Error("boom");
      },
    };
    await assert.rejects(usageForSession(pager, "s"), /boom/);
  });

  it("sums missing token fields as zero and counts non-assistant cost", () => {
    const usage = sumUsage([{ type: "compaction", cost: 0.25, tokens: { input: null, cache: null } }, { type: "assistant" }]);
    assert.equal(usage.costUSD, 0.25);
    assert.equal(usage.steps, 1);
    assert.equal(usage.cacheHitRatio, null);
  });
});

describe("usageOrNull", () => {
  it("reads a stored total with missing parts as zero", () => {
    assert.deepEqual(usageOrNull({ tokens: { input: 3, output: "x" }, costUSD: 0.5 }), {
      tokens: { input: 3, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, costUSD: 0.5, steps: 0, cacheHitRatio: null,
    });
  });

  it("keeps ratio and savings, including a null savings", () => {
    assert.equal(usageOrNull({ cacheHitRatio: 0.5, cacheSavingsUSD: 2 })?.cacheSavingsUSD, 2);
    const withNull = usageOrNull({ cacheSavingsUSD: null });
    assert.ok(withNull && "cacheSavingsUSD" in withNull && withNull.cacheSavingsUSD === null);
    assert.equal(usageOrNull({ cacheHitRatio: 0.5 })?.cacheHitRatio, 0.5);
    assert.ok(!("cacheSavingsUSD" in (usageOrNull({ cacheSavingsUSD: "x" }) ?? {})));
  });

  it("is null for anything that is not a record", () => {
    for (const value of [null, undefined, 3, "x", []]) assert.equal(usageOrNull(value), null);
  });
});
