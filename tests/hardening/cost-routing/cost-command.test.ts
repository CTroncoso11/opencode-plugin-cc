import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { Cause, Effect, Exit, Option } from "effect";
import { TestClock } from "effect/testing";
import { cost, MAX_DAYS, reportRange } from "../../../plugins/opencode/src/core/commands/cost.ts";
import type { AuditEntry } from "../../../plugins/opencode/src/core/domain/audit.ts";
import { CONFIG_DEFAULTS } from "../../../plugins/opencode/src/core/domain/config.ts";
import { exitCodeOf, type CompanionFailure } from "../../../plugins/opencode/src/core/errors.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { field, parseStdout, records } from "../../support.ts";
import { serveV2, type V2Options } from "../../v2-fixture.mjs";
import { makeWorld, run, WORKSPACE, type World } from "../../core/fakes.ts";

const NOW = new Date(2026, 2, 10, 12).getTime();
const TODAY = new Date(2026, 2, 10).getTime();
const at = (days: number, hour = 9): string => new Date(2026, 2, 10 - days, hour).toISOString();

const entry = (fields: Partial<AuditEntry> & Pick<AuditEntry, "ts" | "costUSD">): AuditEntry => ({
  jobId: "task-1", type: "task", workspace: WORKSPACE, model: "p/m", agent: "build", outcome: "completed",
  tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, steps: 1, files: [], durationMs: 1_000, opencodeSessionId: null, ...fields,
});

const TOKENS = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } };
const stats = (query: Readonly<Record<string, string>>) => ({
  sessions: 2, steps: 3, cost: query["project"] === "prj_other" ? 7 : 0.5, tokens: TOKENS,
  models: [{ model: { providerID: "v", id: "m" }, steps: 3, cost: 0.5, tokens: TOKENS }],
});

async function costWorld(t: TestContext, fixture: V2Options, world: World = {}) {
  const server = await serveV2(t, fixture);
  const made = makeWorld({ ...world, client: { ...server.client, serverInfo: { url: server.baseUrl } } });
  return { ...made, server };
}

const costAt = (argv: ReadonlyArray<string>, now = NOW) => Effect.andThen(TestClock.setTime(now), cost(argv));

const failureOf = (exit: Exit.Exit<number, CompanionFailure>): CompanionFailure => {
  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.ok(Option.isSome(failure));
  return failure.value;
};

describe("reportRange", () => {
  const range = (options: { days?: string; since?: string }) => Effect.runSync(reportRange(options, TODAY));

  it("defaults to the last 7 days, ending today", () => {
    assert.deepEqual(range({}), { fromMs: new Date(2026, 2, 4).getTime(), days: 7 });
  });

  it("counts today as the first day for --days 1", () => {
    assert.deepEqual(range({ days: "1" }), { fromMs: TODAY, days: 1 });
  });

  it("crosses month and year boundaries", () => {
    assert.deepEqual(Effect.runSync(reportRange({ days: "3" }, new Date(2026, 0, 1).getTime())), { fromMs: new Date(2025, 11, 30).getTime(), days: 3 });
    assert.deepEqual(Effect.runSync(reportRange({ days: "2" }, new Date(2026, 2, 1).getTime())), { fromMs: new Date(2026, 1, 28).getTime(), days: 2 });
  });

  it("accepts the largest range and --since today", () => {
    assert.equal(range({ days: String(MAX_DAYS) }).days, MAX_DAYS);
    assert.deepEqual(range({ since: "2026-03-10" }), { fromMs: TODAY, days: 1 });
    const longest = new Date(2026, 2, 10 - (MAX_DAYS - 1));
    assert.equal(range({ since: `${longest.getFullYear()}-${String(longest.getMonth() + 1).padStart(2, "0")}-${String(longest.getDate()).padStart(2, "0")}` }).days, MAX_DAYS);
  });

  it("rejects bad --days values", () => {
    for (const days of ["0", "-1", "1.5", "abc", "", String(MAX_DAYS + 1)]) {
      const exit = Effect.runSyncExit(reportRange({ days }, TODAY));
      assert.ok(Exit.isFailure(exit), days);
    }
  });

  it("rejects bad --since values", () => {
    for (const since of ["2026-3-1", "03/01/2026", "2026-13-01", "2026-02-30", "tomorrow", "2026-03-11", "2025-12-01"]) {
      assert.ok(Exit.isFailure(Effect.runSyncExit(reportRange({ since }, TODAY))), since);
    }
  });

  it("does not allow both options, even with empty values", () => {
    assert.ok(Exit.isFailure(Effect.runSyncExit(reportRange({ days: "1", since: "2026-03-01" }, TODAY))));
    assert.ok(Exit.isFailure(Effect.runSyncExit(reportRange({ days: "", since: "" }, TODAY))));
  });
});

describe("cost command", () => {
  it("reports the workspace's plugin spend and the server's spend for its projects", async (t) => {
    const { layer } = await costWorld(t, { stats, projects: [{ id: "prj_repo", canonical: WORKSPACE }, { id: "prj_other", canonical: "/work/other" }] }, {
      audit: [entry({ ts: at(0), costUSD: 0.5 }), entry({ ts: at(0, 8), costUSD: 1, workspace: "/work/other" })],
    });
    const out = await run(costAt(["--days", "1"]), layer);
    assert.equal(out.value, EXIT.OK);
    const text = out.stdout.join("\n");
    assert.match(text, /^## OpenCode Spend: last 1 day\(s\), \/work\/repo\n/);
    assert.match(text, /Total: \$0\.50 · 1 job\(s\) · 15 tokens/);
    assert.match(text, /### OpenCode server \(every session in this workspace\)\n\nTotal: \$0\.50 · 2 session\(s\) · 3 steps · 2 tokens/);
    assert.match(text, /By model:\n- v\/m: \$0\.50 \(3 steps, 2 tokens\)/);
    assert.ok(!text.includes("By workspace:"));
    assert.match(text, /- Today \(plugin jobs, all workspaces\): \$1\.50 \(no daily budget set\)$/);
  });

  it("splits the server spend by project with --all, most expensive first", async (t) => {
    const { layer } = await costWorld(t, { stats, projects: [{ id: "prj_repo", canonical: "/work/repo" }, { id: "prj_other", canonical: "/work/other" }] });
    const out = await run(costAt(["--all", "--days", "1"]), layer);
    const text = out.stdout.join("\n");
    assert.match(text, /### OpenCode server \(every session\)\n/);
    assert.match(text, /By workspace:\n- \/work\/other: \$7\.00 \(2 sessions, 3 steps\)\n- \/work\/repo: \$0\.50 \(2 sessions, 3 steps\)/);
    assert.match(text, /By workspace:\n- \(none\)/);
  });

  it("shows (none) for every empty group and hides server days without spend", async (t) => {
    const { layer } = await costWorld(t, { stats: () => ({ sessions: 0, steps: 0, cost: 0, tokens: TOKENS, models: [] }), projects: [{ id: "prj_repo", canonical: WORKSPACE }] });
    const out = await run(costAt(["--days", "3"]), layer);
    const text = out.stdout.join("\n");
    assert.match(text, /Total: \$0\.00 · 0 job\(s\) · 0 tokens\n\nBy day:\n- \(none\)\n\nBy model:\n- \(none\)/);
    assert.match(text, /Total: \$0\.00 · 0 session\(s\) · 0 steps · 6 tokens\n\nBy day:\n- \(none\)\n\nBy model:\n- \(none\)/);
  });

  it("says why the server spend is not available", async (t) => {
    const failing = await costWorld(t, { stats: null, projects: [{ id: "prj_repo", canonical: WORKSPACE }] });
    const text = (await run(costAt(["--days", "1"]), failing.layer)).stdout.join("\n");
    assert.match(text, /### OpenCode server \(every session in this workspace\)\n\nNot available: .+/);

    const noClient = makeWorld({ audit: [entry({ ts: at(0), costUSD: 1 })] });
    const json = parseStdout((await run(costAt(["--json", "--days", "1"]), noClient.layer)).stdout);
    assert.equal(field(json, "server"), null);
    assert.equal(field(json, "serverError"), "no client in unit tests");
    assert.equal(field(json, "plugin", "costUSD"), 1);
  });

  it("does not ask the server for stats when no project matches the workspace", async (t) => {
    const { layer, server } = await costWorld(t, { stats, projects: [{ id: "prj_other", canonical: "/work/other" }] });
    const json = parseStdout((await run(costAt(["--json"]), layer)).stdout);
    assert.equal(field(json, "server", "costUSD"), 0);
    assert.equal(field(json, "server", "sessions"), 0);
    assert.equal(server.calls.filter((call) => call.path.includes("stats")).length, 0);
  });

  it("sends one stats request per day and project, with the local time zone", async (t) => {
    const { layer, server } = await costWorld(t, { stats, projects: [{ id: "prj_repo", canonical: WORKSPACE }] });
    await run(costAt(["--days", "4"]), layer);
    const requests = server.calls.filter((call) => call.path === "/api/experimental/session/stats");
    assert.equal(requests.length, 4);
    assert.ok(requests.every((call) => call.query.get("project") === "prj_repo" && call.query.get("tools") === "none"));
    assert.ok(requests.every((call) => call.query.get("timezone") === Intl.DateTimeFormat().resolvedOptions().timeZone));
    assert.deepEqual(requests.map((call) => Number(call.query.get("from"))).sort(), [0, 1, 2, 3].map((n) => new Date(2026, 2, 7 + n).getTime()));
  });

  it("only counts audit entries up to the clock, and today's spend from midnight", async (t) => {
    const { layer } = makeWorld({
      audit: [
        entry({ ts: new Date(NOW).toISOString(), costUSD: 1 }),
        entry({ ts: new Date(NOW + 1).toISOString(), costUSD: 100 }),
        entry({ ts: new Date(TODAY - 1).toISOString(), costUSD: 10 }),
        entry({ ts: new Date(TODAY).toISOString(), costUSD: 2 }),
      ],
    });
    const json = parseStdout((await run(costAt(["--json", "--days", "1"]), layer)).stdout);
    assert.equal(field(json, "plugin", "costUSD"), 3);
    assert.equal(field(json, "budget", "spentTodayUSD"), 103, "today's spend has no upper bound");
  });

  it("moves with the clock", async () => {
    const { layer } = makeWorld({ audit: [entry({ ts: new Date(2026, 2, 11, 1).toISOString(), costUSD: 4 })] });
    const before = parseStdout((await run(costAt(["--json", "--days", "1"], NOW), layer)).stdout);
    assert.equal(field(before, "plugin", "costUSD"), 0);
    const after = parseStdout((await run(costAt(["--json", "--days", "1"], new Date(2026, 2, 11, 2).getTime()), layer)).stdout);
    assert.equal(field(after, "plugin", "costUSD"), 4);
    assert.equal(field(after, "range", "days"), 1);
  });

  it("prints the budget lines", async () => {
    const { layer } = makeWorld({ config: { ...CONFIG_DEFAULTS, budgets: { dailyUSD: 4, perJobUSD: 0.5 } }, audit: [entry({ ts: at(0), costUSD: 1 })] });
    const text = (await run(costAt([]), layer)).stdout.join("\n");
    assert.match(text, /### Budget\n\n- Today \(plugin jobs, all workspaces\): \$1\.00 of \$4\.00 daily budget\n- Per job: \$0\.50$/);
  });

  it("reports budgets as null in JSON when unset, and the audit log path only for one workspace", async () => {
    const { layer } = makeWorld();
    const workspaceJson = parseStdout((await run(costAt(["--json"]), layer)).stdout);
    assert.deepEqual(field(workspaceJson, "budget"), { dailyUSD: null, perJobUSD: null, spentTodayUSD: 0 });
    assert.match(String(field(workspaceJson, "auditLog")), /audit\.jsonl$/);
    assert.equal(field(workspaceJson, "workspace"), WORKSPACE);
    const allJson = parseStdout((await run(costAt(["--json", "--all"]), makeWorld().layer)).stdout);
    assert.equal(field(allJson, "auditLog"), null);
    assert.equal(field(allJson, "scope"), "all");
  });

  it("orders plugin days by date and models by cost", async () => {
    const { layer } = makeWorld({ audit: [
      entry({ ts: at(0), costUSD: 1, model: "a/cheap" }), entry({ ts: at(2), costUSD: 5, model: "b/dear" }), entry({ ts: at(1), costUSD: 2, model: null }),
    ] });
    const json = parseStdout((await run(costAt(["--json", "--days", "3"]), layer)).stdout);
    assert.deepEqual(records(field(json, "plugin", "byModel")).map((g) => g["key"]), ["b/dear", "agent default", "a/cheap"]);
    const days = records(field(json, "plugin", "byDay")).map((g) => g["key"]);
    assert.deepEqual(days, [...days].sort());
    assert.equal(days.length, 3);
  });

  it("fails with a usage error for a bad range or an unknown workspace, before reading anything", async () => {
    for (const argv of [["--days", "0"], ["--days", "1", "--since", "2026-03-01"], ["--since", "2099-01-01"], ["--cwd", "/work/missing"]]) {
      const { layer, recorder } = makeWorld();
      const out = await run(Effect.exit(costAt(argv)), layer);
      assert.equal(exitCodeOf(failureOf(out.value)), EXIT.USAGE, argv.join(" "));
      assert.deepEqual(recorder.auditReads, [], argv.join(" "));
    }
  });

  it("fails with exit 3 for a flag it does not know", async () => {
    const out = await run(Effect.exit(costAt(["--bogus"])), makeWorld().layer);
    assert.equal(exitCodeOf(failureOf(out.value)), EXIT.USAGE);
  });
});
