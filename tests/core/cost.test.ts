import assert from "node:assert/strict";
import { test } from "node:test";
import { Cause, Effect, Exit, Option } from "effect";
import { TestClock } from "effect/testing";
import { cost, MAX_DAYS, reportRange } from "../../plugins/opencode/src/core/commands/cost.ts";
import type { AuditEntry } from "../../plugins/opencode/src/core/domain/audit.ts";
import { CONFIG_DEFAULTS } from "../../plugins/opencode/src/core/domain/config.ts";
import { exitCodeOf } from "../../plugins/opencode/src/core/errors.ts";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { field } from "../support.ts";
import { makeWorld, run, WORKSPACE } from "./fakes.ts";

const NOW = new Date(2026, 2, 10, 12).getTime();
const TODAY = new Date(2026, 2, 10).getTime();
const daysAgo = (days: number, hour = 9) => new Date(2026, 2, 10 - days, hour).toISOString();

const entry = (fields: Partial<AuditEntry> & Pick<AuditEntry, "ts" | "costUSD">): AuditEntry => ({
  jobId: "task-1", type: "task", workspace: WORKSPACE, model: "p/m", agent: "build", outcome: "completed",
  tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, steps: 1, files: [], durationMs: 1_000,
  opencodeSessionId: null, ...fields,
});

const audit = [
  entry({ ts: daysAgo(0), costUSD: 0.5 }),
  entry({ ts: daysAgo(1), costUSD: 0.25, model: "q/n" }),
  entry({ ts: daysAgo(3), costUSD: 9 }),
  entry({ ts: daysAgo(0, 8), costUSD: 1, workspace: "/work/other" }),
];

const costAt = (argv: ReadonlyArray<string>) => Effect.andThen(TestClock.setTime(NOW), cost(argv));

const parsed = (stdout: ReadonlyArray<string>): unknown => JSON.parse(stdout.join("\n"));

test("cost --json sums the workspace's audit log over the range, today's spend everywhere, and the server error", async () => {
  const { layer } = makeWorld({ audit, config: { ...CONFIG_DEFAULTS, budgets: { dailyUSD: 2, perJobUSD: 0.5 } } });
  const out = await run(costAt(["--json", "--days", "2"]), layer);
  assert.equal(out.value, EXIT.OK);
  const json = parsed(out.stdout);
  assert.deepEqual(field(json, "range"), { from: new Date(TODAY - 86_400_000).toISOString(), to: new Date(NOW).toISOString(), days: 2 });
  assert.equal(field(json, "scope"), "workspace");
  assert.equal(field(json, "plugin", "costUSD"), 0.75);
  assert.equal(field(json, "plugin", "jobs"), 2);
  assert.deepEqual(field(json, "plugin", "byModel"), [
    { key: "p/m", costUSD: 0.5, jobs: 1, tokens: 15 },
    { key: "q/n", costUSD: 0.25, jobs: 1, tokens: 15 },
  ]);
  assert.equal(field(json, "server"), null);
  assert.equal(field(json, "serverError"), "no client in unit tests");
  assert.deepEqual(field(json, "budget"), { dailyUSD: 2, perJobUSD: 0.5, spentTodayUSD: 1.5 });
});

test("cost says which OpenCode version the server spend needs on an older server", async () => {
  const { layer } = makeWorld({ audit, serverVersion: () => Effect.succeed(Option.some("2.5.0")) });
  const out = await run(costAt(["--json"]), layer);
  assert.match(String(field(parsed(out.stdout), "serverError")), /needs OpenCode >= 2\.6\.0 \(the server is 2\.5\.0\); update it: opencode upgrade/);
});

test("cost --all reports every workspace and says when the server is not available", async () => {
  const { layer } = makeWorld({ audit });
  const out = await run(costAt(["--all", "--days", "7"]), layer);
  const text = out.stdout.join("\n");
  assert.match(text, /^## OpenCode Spend: last 7 day\(s\), all workspaces\n/);
  assert.match(text, /Total: \$10\.75 · 4 job\(s\) · 60 tokens/);
  assert.match(text, /By workspace:\n- \/work\/repo: \$9\.75 \(3 jobs\)\n- \/work\/other: \$1\.00 \(1 jobs\)/);
  assert.match(text, /### OpenCode server \(every session\)\n\nNot available: no client in unit tests/);
  assert.match(text, /- Today \(plugin jobs, all workspaces\): \$1\.50 \(no daily budget set\)$/);
});

test("cost counts --since days up to today, and rejects bad ranges with a usage error", async () => {
  assert.deepEqual(Effect.runSync(reportRange({ since: "2026-03-01" }, TODAY)), { fromMs: new Date(2026, 2, 1).getTime(), days: 10 });
  const rejected = async (argv: ReadonlyArray<string>, message: RegExp) => {
    const { layer } = makeWorld();
    const { value } = await run(Effect.exit(costAt(argv)), layer);
    assert.ok(Exit.isFailure(value), argv.join(" "));
    const failure = Cause.findErrorOption(value.cause);
    assert.ok(Option.isSome(failure));
    assert.equal(exitCodeOf(failure.value), EXIT.USAGE);
    assert.match(failure.value.message, message);
  };
  await rejected(["--days", "0"], /--days needs a whole number from 1 to 90/);
  await rejected(["--days", String(MAX_DAYS + 1)], /--days needs a whole number/);
  await rejected(["--days", "2", "--since", "2026-01-01"], /Use either --days or --since/);
  await rejected(["--since", "2026-02-31"], /--since needs a past date as YYYY-MM-DD, not "2026-02-31"/);
  await rejected(["--since", "2026-03-11"], /--since needs a past date/);
  await rejected(["--since", "2025-01-01"], /--since reaches back more than 90 days/);
});
