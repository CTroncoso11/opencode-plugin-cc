import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { Cause, Effect, Exit, Option } from "effect";
import {
  NO_SERVER_SPEND, serverSpend, serverSpendByProject, STATS_CONCURRENCY, workspaceProjects, type SpendClient, type StatsQuery,
} from "../../../plugins/opencode/src/core/spend.ts";
import { OpenCodeError } from "../../../plugins/opencode/src/core/errors.ts";
import { dayRanges } from "../../../plugins/opencode/src/lib/local-day.ts";

const DAYS = dayRanges(new Date(2026, 0, 1).getTime(), new Date(2026, 0, 4).getTime());
const TOKENS = { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } };

function client(overrides: Partial<SpendClient> = {}): SpendClient & { readonly queries: StatsQuery[] } {
  const queries: StatsQuery[] = [];
  return {
    queries,
    sessionStats: async (query) => {
      queries.push(query);
      return { sessions: 1, steps: 1, cost: 1, tokens: TOKENS, models: [] };
    },
    listProjects: async () => [],
    ...overrides,
  };
}

const failureOf = async <A>(effect: Effect.Effect<A, OpenCodeError>): Promise<OpenCodeError> => {
  const exit = await Effect.runPromiseExit(effect);
  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.ok(Option.isSome(failure));
  return failure.value;
};

function platform(t: TestContext, value: NodeJS.Platform): void {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value });
  t.after(() => {
    if (original) Object.defineProperty(process, "platform", original);
  });
}

describe("workspaceProjects", () => {
  const projects = [
    { id: "prj_a", canonical: "/Work/Repo" },
    { id: "prj_b", canonical: "/Work/Repo/" },
    { id: "prj_c", canonical: "/work/repo" },
    { id: "prj_d", canonical: "/other" },
    { id: "prj_e" },
    { canonical: "/work/repo" },
  ];

  it("matches case-sensitively and ignores trailing slashes on other platforms", async (t) => {
    platform(t, "linux");
    const ids = await Effect.runPromise(workspaceProjects(client({ listProjects: async () => projects }), "/Work/Repo"));
    assert.deepEqual(ids, ["prj_a", "prj_b"]);
  });

  it("ignores case on Windows, and reads backslashes as slashes", async (t) => {
    platform(t, "win32");
    const ids = await Effect.runPromise(workspaceProjects(client({ listProjects: async () => [{ id: "w1", canonical: "C:\\Work\\Repo\\" }, { id: "w2", canonical: "c:/work/repo" }] }), "C:/work/repo/"));
    assert.deepEqual(ids, ["w1", "w2"]);
  });

  it("is empty for no projects, and fails for a response that is not a list", async () => {
    assert.deepEqual(await Effect.runPromise(workspaceProjects(client(), "/work/repo")), []);
    const failure = await failureOf(workspaceProjects(client({ listProjects: async () => ({ data: [] }) }), "/work/repo"));
    assert.equal(failure.message, "the OpenCode server sent projects of an unexpected shape");
  });

  it("wraps a request failure", async () => {
    const failure = await failureOf(workspaceProjects(client({
      listProjects: async () => {
        throw new Error("connection refused");
      },
    }), "/work/repo"));
    assert.ok(failure instanceof OpenCodeError);
    assert.equal(failure.message, "connection refused");
  });
});

describe("serverSpendByProject", () => {
  it("names a project by its folder, falls back to its ID, and orders by cost", async () => {
    const costs: Record<string, number> = { prj_a: 1, prj_b: 3, prj_c: 2 };
    const spend = await Effect.runPromise(serverSpendByProject(client({
      listProjects: async () => [{ id: "prj_a", canonical: "/a" }, { id: "prj_b" }, { id: "prj_c", canonical: "/c" }, { canonical: "/no-id" }],
      sessionStats: async (query) => ({ sessions: 1, steps: 1, cost: costs[query.project ?? ""] ?? 0, tokens: TOKENS }),
    }), { from: 1, to: 2, timezone: "UTC" }));
    assert.deepEqual(spend.map((group) => [group.key, group.costUSD]), [["prj_b", 3], ["/c", 2], ["/a", 1]]);
  });

  it("leaves out projects without cost or steps, but keeps steps without cost", async () => {
    const spend = await Effect.runPromise(serverSpendByProject(client({
      listProjects: async () => [{ id: "idle", canonical: "/idle" }, { id: "free", canonical: "/free" }],
      sessionStats: async (query) => (query.project === "free" ? { steps: 4 } : { cost: 0, steps: 0 }),
    }), { from: 1, to: 2 }));
    assert.deepEqual(spend.map((group) => group.key), ["/free"]);
  });

  it("passes the range and the time zone, and leaves the zone out when there is none", async () => {
    const c = client({ listProjects: async () => [{ id: "p", canonical: "/p" }] });
    await Effect.runPromise(serverSpendByProject(c, { from: 10, to: 20, timezone: "Europe/Madrid" }));
    await Effect.runPromise(serverSpendByProject(c, { from: 10, to: 20 }));
    assert.deepEqual(c.queries, [
      { from: 10, to: 20, tools: "none", project: "p", timezone: "Europe/Madrid" },
      { from: 10, to: 20, tools: "none", project: "p" },
    ]);
  });

  it("fails when one project's statistics fail", async () => {
    const failure = await failureOf(serverSpendByProject(client({
      listProjects: async () => [{ id: "a", canonical: "/a" }, { id: "b", canonical: "/b" }],
      sessionStats: async (query) => {
        if (query.project === "b") throw new Error("stats failed");
        return {};
      },
    }), { from: 1, to: 2 }));
    assert.equal(failure.message, "stats failed");
  });

  it("is empty when there are no projects", async () => {
    assert.deepEqual(await Effect.runPromise(serverSpendByProject(client(), { from: 1, to: 2 })), []);
  });
});

describe("serverSpend", () => {
  it("is the empty spend for no days", async () => {
    assert.deepEqual(await Effect.runPromise(serverSpend(client(), { days: [] })), NO_SERVER_SPEND);
  });

  it("adds days, projects and models", async () => {
    const requests: StatsQuery[] = [];
    const c = client({
      sessionStats: async (query) => {
        requests.push(query);
        return {
          sessions: 1, steps: 2, cost: query.project === "p2" ? 2 : 1, tokens: TOKENS,
          models: [
            { model: { providerID: "v", id: "m", variant: "high" }, steps: 2, cost: 1, tokens: TOKENS },
            { model: null, steps: 1, cost: 0.5 },
            { steps: 1 },
          ],
        };
      },
    });
    const spend = await Effect.runPromise(serverSpend(c, { days: DAYS, projects: ["p1", "p2"], timezone: "UTC" }));
    assert.equal(requests.length, DAYS.length * 2);
    assert.equal(spend.costUSD, 9);
    assert.equal(spend.sessions, 6);
    assert.equal(spend.steps, 12);
    assert.equal(spend.tokens, 6 * 15);
    assert.deepEqual(spend.byDay.map((day) => [day.key, day.costUSD]), [["2026-01-01", 3], ["2026-01-02", 3], ["2026-01-03", 3]]);
    assert.deepEqual(spend.byModel.map((model) => [model.key, model.costUSD, model.steps]), [["v/m#high", 6, 12], ["unknown", 3, 12]]);
  });

  it("asks once per day, without a project, when no projects are given", async () => {
    const c = client();
    await Effect.runPromise(serverSpend(c, { days: DAYS }));
    await Effect.runPromise(serverSpend(c, { days: DAYS, projects: null }));
    assert.equal(c.queries.length, DAYS.length * 2);
    assert.ok(c.queries.every((query) => !("project" in query)));
  });

  it("reads missing counts as zero", async () => {
    const spend = await Effect.runPromise(serverSpend(client({ sessionStats: async () => ({}) }), { days: DAYS }));
    assert.deepEqual([spend.costUSD, spend.sessions, spend.steps, spend.tokens], [0, 0, 0, 0]);
    assert.equal(spend.byDay.length, DAYS.length);
  });

  it("fails on a response of the wrong shape", async () => {
    const failure = await failureOf(serverSpend(client({ sessionStats: async () => "oops" }), { days: DAYS }));
    assert.equal(failure.message, "the OpenCode server sent session statistics of an unexpected shape");
  });

  it("runs at most the limit of requests at once, and starts the next as soon as one ends", async () => {
    const pending: Array<() => void> = [];
    let inFlight = 0;
    let most = 0;
    const days = dayRanges(new Date(2026, 0, 1).getTime(), new Date(2026, 0, 31).getTime());
    const run = Effect.runPromise(serverSpend(client({
      sessionStats: () => new Promise((resolve) => {
        inFlight++;
        most = Math.max(most, inFlight);
        pending.push(() => {
          inFlight--;
          resolve({});
        });
      }),
    }), { days }));
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    await flush();
    assert.equal(pending.length, STATS_CONCURRENCY);
    pending.shift()?.();
    await flush();
    assert.equal(pending.length, STATS_CONCURRENCY);
    while (pending.length > 0) {
      pending.shift()?.();
      await flush();
    }
    await run;
    assert.equal(most, STATS_CONCURRENCY);
  });

  it("stops the other requests when one fails", async () => {
    let started = 0;
    const days = dayRanges(new Date(2026, 0, 1).getTime(), new Date(2026, 1, 20).getTime());
    const failure = await failureOf(serverSpend(client({
      sessionStats: async () => {
        started++;
        await new Promise((resolve) => setImmediate(resolve));
        throw new Error("down");
      },
    }), { days }));
    assert.equal(failure.message, "down");
    assert.ok(started < days.length, `${started} of ${days.length} requests started`);
  });
});
