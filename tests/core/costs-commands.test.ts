import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { billingCommand } from "../../plugins/opencode/src/core/costs/billing.ts";
import { batchCommand } from "../../plugins/opencode/src/core/costs/batch.ts";
import { budgetCommand, raiseBudgetAlerts } from "../../plugins/opencode/src/core/costs/budget.ts";
import { dryRunCommand } from "../../plugins/opencode/src/core/costs/dry-run.ts";
import { estimateCommand } from "../../plugins/opencode/src/core/costs/estimate.ts";
import { preview } from "../../plugins/opencode/src/core/costs/preview.ts";
import { reportCommand } from "../../plugins/opencode/src/core/costs/report.ts";
import { wizardCommand } from "../../plugins/opencode/src/core/costs/wizard.ts";
import { CONFIG_DEFAULTS, type Config } from "../../plugins/opencode/src/core/domain/config.ts";
import type { LedgerRecord } from "../../plugins/opencode/src/core/domain/cost-report.ts";
import { exitCodeOf, StateError } from "../../plugins/opencode/src/core/errors.ts";
import { AlertStore } from "../../plugins/opencode/src/core/services/CostStore.ts";
import { EXIT } from "../../plugins/opencode/src/lib/errors.ts";
import { field, parseStdout } from "../support.ts";
import { WORKSPACE } from "./fakes.ts";
import { makeCostWorld, price, runAt, valueAt, type CostWorld } from "./costs-support.ts";

const NOW = new Date(2026, 2, 12, 12).getTime();
const day = (date: number, hour = 9) => new Date(2026, 2, date, hour).getTime();

const record = (fields: Partial<LedgerRecord> & Pick<LedgerRecord, "atMs">): LedgerRecord => ({
  jobId: `job-${fields.atMs}`, command: "task", model: "p/m", repo: WORKSPACE, costUSD: 1, tokens: 100, ...fields,
});

const withConfig = (patch: Partial<Config>): Config => ({ ...CONFIG_DEFAULTS, ...patch });
const MODEL = { model: "p/m", source: "config", profile: null } as const;
const PRICES = [price("p/m", 1, 4), price("p/big", 10, 40), price("q/small", 0.1, 0.4)];

const items = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const exitOf = async (world: CostWorld, argv: ReadonlyArray<string>) => {
  const { layer } = makeCostWorld(world);
  return (await runAt(NOW, Effect.exit(batchCommand(argv)), layer)).value;
};

test("estimate prices the prompt and the files on the model the command uses, and warns above the thresholds", async () => {
  const { layer } = makeCostWorld({
    prices: PRICES, modelChoices: { task: MODEL }, fileSizes: { [path.resolve(WORKSPACE, "big.txt")]: 4_000_000 },
    config: withConfig({ estimate: { outputTokens: 1_000, warnUSD: 5, warnTokens: 500_000 } }),
  });
  const out = await runAt(NOW, estimateCommand(["--json", "--file", "big.txt", "--output-tokens", "2000", "fix the bug"]), layer);
  assert.equal(out.value, EXIT.OK);
  const json = parseStdout(out.stdout);
  assert.equal(field(json, "kind"), "task");
  assert.equal(field(json, "model"), "p/m");
  assert.equal(field(json, "tokens", "attachments"), 1_000_000);
  assert.equal(field(json, "tokens", "output"), 2_000);
  assert.ok(Math.abs(Number(field(json, "costUSD")) - (1_000_003 * 1 + 2_000 * 4) / 1_000_000) < 1e-9);
  const warnings = field(json, "warnings");
  assert.ok(Array.isArray(warnings) && warnings.length === 1 && /estimate\.warnTokens/.test(String(warnings[0])), "only the token threshold passes");
});

test("estimate says when there is no price, rejects an empty prompt and bad numbers, and a review estimate counts the diff", async () => {
  const none = makeCostWorld();
  const text = (await runAt(NOW, estimateCommand(["hello there"]), none.layer)).stdout.join("\n");
  assert.match(text, /\*\*Cost\*\*: unknown: no model chosen, so no price/);
  const noPrompt = await runAt(NOW, Effect.flip(estimateCommand([])), none.layer);
  assert.equal(exitCodeOf(noPrompt.value), EXIT.USAGE);

  const diff = "diff --git a/x b/x\n+".concat("y".repeat(4_000));
  const review = makeCostWorld({ prices: PRICES, modelChoices: { review: MODEL }, run: () => Effect.succeed({ stdout: diff, stderr: "", exitCode: 0 }) });
  const out = await runAt(NOW, estimateCommand(["--kind", "review", "--json", "--base", "main"]), review.layer);
  assert.ok(Number(field(parseStdout(out.stdout), "tokens", "context")) >= 1_000);
  assert.deepEqual(review.recorder.processRuns.map((run) => run.args), [["diff", "main...HEAD"]]);

  const empty = makeCostWorld({ run: () => Effect.succeed({ stdout: "  ", stderr: "", exitCode: 0 }) });
  const failed = await runAt(NOW, Effect.flip(estimateCommand(["--kind", "review"])), empty.layer);
  assert.match(String(Reflect.get(failed.value, "message")), /no changes/);
  const kind = await runAt(NOW, Effect.flip(estimateCommand(["--kind", "plan", "x"])), none.layer);
  assert.equal(exitCodeOf(kind.value), EXIT.USAGE);
  const tokens = await runAt(NOW, Effect.flip(estimateCommand(["--output-tokens", "-3", "x"])), none.layer);
  assert.match(String(Reflect.get(tokens.value, "message")), /--output-tokens needs a whole number/);
});

test("dry-run shows the plan, the cost and the likely files for a task, and multiplies best-of and fanout", async () => {
  const files = "src/auth/login.ts\nsrc/ui/button.ts\nREADME.md\n";
  const world = makeCostWorld({ prices: PRICES, modelChoices: { task: MODEL }, run: () => Effect.succeed({ stdout: files, stderr: "", exitCode: 0 }) });
  const task = await runAt(NOW, dryRunCommand(["--json", "task", "fix the login bug in src/auth/login.ts"]), world.layer);
  const json = parseStdout(task.stdout);
  assert.equal(field(json, "command"), "task");
  assert.equal(field(json, "writes"), true);
  const [only, ...others] = items(field(json, "tasks"));
  assert.equal(others.length, 0);
  assert.deepEqual([field(only, "title"), field(only, "runs")], ["fix the login bug in src/auth/login.ts", 1]);
  assert.deepEqual(field(only, "files"), [{ file: "src/auth/login.ts", score: 10, reason: "named in the prompt" }]);
  assert.ok(Number(field(json, "totalCostUSD")) > 0);

  const bestOf = await runAt(NOW, dryRunCommand(["--json", "best-of", "--models", "p/m,p/big", "tidy up"]), world.layer);
  const tasks = field(parseStdout(bestOf.stdout), "tasks");
  assert.ok(Array.isArray(tasks) && tasks.length === 2);
  assert.match(String(items(field(parseStdout(bestOf.stdout), "plan"))[0]), /2 separate git worktrees/);

  const fanout = await runAt(NOW, dryRunCommand(["fanout", "--task", "one thing", "--task", "another thing"]), world.layer);
  const text = fanout.stdout.join("\n");
  assert.match(text, /^## Dry run: fanout \(nothing was run\)/);
  assert.match(text, /Start 2 tasks, each in its own git worktree/);
  assert.match(text, /add --plan-first/);
});

test("dry-run needs a known command and a task, and says when git cannot list files or a model has no price", async () => {
  const world = makeCostWorld({ run: () => Effect.succeed({ stdout: "", stderr: "not a repo", exitCode: 128 }) });
  const unknown = await runAt(NOW, Effect.flip(dryRunCommand(["apply", "x"])), world.layer);
  assert.equal(exitCodeOf(unknown.value), EXIT.USAGE);
  const empty = await runAt(NOW, Effect.flip(dryRunCommand(["task"])), world.layer);
  assert.match(String(Reflect.get(empty.value, "message")), /No task text/);
  const out = await runAt(NOW, dryRunCommand(["task", "do it"]), world.layer);
  const text = out.stdout.join("\n");
  assert.match(text, /Not a git repository/);
  assert.match(text, /no price, so the total cost is unknown/);
});

test("task --estimate and --dry-run print and stop", async () => {
  const world = makeCostWorld({ prices: PRICES, modelChoices: { task: MODEL }, run: () => Effect.succeed({ stdout: "a.ts\n", stderr: "", exitCode: 0 }) });
  const estimated = await runAt(NOW, preview({ command: "task", raw: { estimate: true, model: "p/m" }, positional: ["do it"], workspace: WORKSPACE }), world.layer);
  assert.equal(estimated.value, EXIT.OK);
  assert.match(estimated.stdout.join("\n"), /^## Estimate/);
  const dry = await runAt(NOW, preview({ command: "task", raw: { "dry-run": true, file: ["a.ts"] }, positional: ["touch a.ts"], workspace: WORKSPACE }), world.layer);
  assert.match(dry.stdout.join("\n"), /## Dry run: task[\s\S]*a\.ts \(/);
  const none = await runAt(NOW, Effect.flip(preview({ command: "task", raw: { estimate: true }, positional: [], workspace: WORKSPACE })), world.layer);
  assert.equal(exitCodeOf(none.value), EXIT.USAGE);
});

const PROFILES = { cheap: "p/m", smart: "p/big", small: "q/small" };
const ROUTED = { ...CONFIG_DEFAULTS.routing, cheapModel: "cheap", localModel: "small" };

const dryTask = async (world: CostWorld, raw: Readonly<Record<string, unknown>>, prompt = "Add an export feature") => {
  const { layer } = makeCostWorld({ prices: PRICES, run: () => Effect.succeed({ stdout: "a.ts\n", stderr: "", exitCode: 0 }), ...world });
  return runAt(NOW, preview({ command: "task", raw: { "dry-run": true, json: true, ...raw }, positional: [prompt], workspace: WORKSPACE }), layer);
};
const firstTask = async (...args: Parameters<typeof dryTask>) => {
  const json = parseStdout((await dryTask(...args)).stdout);
  return { json, task: items(field(json, "tasks"))[0] };
};

test("a task dry-run starts on the routed model and prices each escalation step", async () => {
  const config = withConfig({ profiles: PROFILES, escalate: ["cheap", "smart"], routing: ROUTED });
  const cheap = await firstTask({ config }, { "cheap-first": true, escalate: true, verify: "npm test" });
  assert.equal(field(cheap.task, "estimate", "model"), "p/m");
  assert.deepEqual([field(cheap.task, "route", "source"), field(cheap.task, "route", "profile")], ["routing cheap", "cheap"]);
  const steps = items(field(cheap.task, "escalation"));
  assert.deepEqual(steps.map((step) => [field(step, "ref"), field(step, "model"), field(step, "when")]), [["smart", "p/big", "failure"]]);
  const first = Number(field(cheap.json, "totalCostUSD"));
  assert.ok(Math.abs(Number(field(cheap.json, "maxCostUSD")) - first * 11) < 1e-9, "p/big costs ten times p/m");

  const trivial = await firstTask({ config }, {}, "Fix the typo in the README");
  assert.equal(field(trivial.task, "estimate", "model"), "q/small");
  assert.deepEqual(field(trivial.task, "escalation"), []);

  const explicit = await firstTask({ config }, { model: "p/big" }, "Fix the typo in the README");
  assert.deepEqual(field(explicit.task, "route"), { model: "p/big", profile: null, source: "--model", reason: null });
});

test("a fanout and a best-of dry-run show the route and the escalation of each child", async () => {
  const config = withConfig({ profiles: PROFILES, escalate: ["cheap", "smart"], routing: { ...ROUTED, fallback: ["small"] } });
  const { layer } = makeCostWorld({ config, prices: PRICES, run: () => Effect.succeed({ stdout: "a.ts\n", stderr: "", exitCode: 0 }) });
  const routes = async (command: "fanout" | "best-of", raw: Readonly<Record<string, unknown>>, positional: ReadonlyArray<string> = []) => {
    const out = await runAt(NOW, preview({ command, raw: { "dry-run": true, json: true, ...raw }, positional, workspace: WORKSPACE }), layer);
    return items(field(parseStdout(out.stdout), "tasks")).map((task) => [
      field(task, "estimate", "model"), field(task, "route", "source"), items(field(task, "escalation")).map((step) => `${String(field(step, "ref"))} ${String(field(step, "when"))}`),
    ]);
  };
  const cheap = { "cheap-first": true, escalate: true, "cheap-escalate": true, verify: "npm test" };
  assert.deepEqual(await routes("fanout", { ...cheap, task: ["Add an export feature", "Fix the typo in the README"] }), [
    ["p/m", "routing cheap", ["smart failure"]], ["q/small", "routing local", ["cheap failure", "smart failure"]],
  ]);
  assert.deepEqual(await routes("best-of", { ...cheap, models: ["p/m,p/big"] }, ["Fix the typo in the README"]), [
    ["p/m", "--model", ["small outage"]], ["p/big", "--model", ["small outage"]],
  ], "a named model is never replaced, and escalates only on an outage");
  const own = await runAt(NOW, dryRunCommand(["--json", "best-of", "--models", "p/m,p/big", "Fix the typo in the README"]), layer);
  assert.deepEqual(items(field(parseStdout(own.stdout), "tasks")).map((task) => field(task, "route", "source")), ["--model", "--model"]);
  const estimated = await runAt(NOW, estimateCommand(["--json", "Fix the typo in the README"]), layer);
  assert.equal(field(parseStdout(estimated.stdout), "model"), "q/small", "costs estimate prices the routed model");
});

test("a task dry-run uses the recorded success rates, names a fallback and refuses an unknown profile", async () => {
  const config = withConfig({ profiles: PROFILES, escalate: ["cheap", "smart"], routing: { ...ROUTED, localModel: undefined, adaptive: true } });
  const stats = { version: 1, models: { "p/big": { feature: { ok: 4, failed: 0 } } } } as const;
  const adaptive = await firstTask({ config, stats }, { escalate: "small", "fallback-only": true });
  assert.equal(field(adaptive.task, "estimate", "model"), "p/big");
  assert.match(String(field(adaptive.task, "route", "reason")), /succeeded 100% of 4 feature tasks/);
  const text = (await dryTask({ config, stats }, { json: false, escalate: "small", "fallback-only": true })).stdout.join("\n");
  assert.match(text, /- model chosen by: routing adaptive \(/);
  assert.match(text, /- after a rate limit or an outage: small \(q\/small\), about \$/);
  assert.match(text, /With every escalation step: about \$/);

  const unknown = { config, modelChoices: { task: { ...MODEL, model: "nope" } } };
  const layer = makeCostWorld(unknown).layer;
  const failed = await runAt(NOW, Effect.flip(preview({ command: "task", raw: { "dry-run": true, model: "nope" }, positional: ["x"], workspace: WORKSPACE })), layer);
  assert.match(String(Reflect.get(failed.value, "message")), /Unknown model or profile "nope"/);
});

const budgetWorld = (overrides: CostWorld = {}) => makeCostWorld({
  config: withConfig({ budgets: { weeklyUSD: 10, monthlyUSD: 100 } }),
  records: [
    record({ atMs: day(3), costUSD: 50 }),
    record({ atMs: day(9), costUSD: 3 }),
    record({ atMs: day(10), costUSD: 2.5 }),
    record({ atMs: day(10), costUSD: 9, repo: "/work/other" }),
  ],
  ...overrides,
});

test("budgets count this project's spend since Monday and the first of the month", async () => {
  const { layer } = budgetWorld();
  const out = await runAt(NOW, budgetCommand(["--json"]), layer);
  const statuses = field(parseStdout(out.stdout), "statuses");
  assert.ok(Array.isArray(statuses));
  assert.deepEqual(statuses.map((s) => [field(s, "period"), field(s, "spentUSD"), field(s, "limitUSD")]), [["week", 5.5, 10], ["month", 55.5, 100]]);
  assert.deepEqual(statuses.map((s) => field(s, "reached")), [[50], [50]]);
  const text = (await runAt(NOW, budgetCommand([]), layer)).stdout.join("\n");
  assert.match(text, /\*\*Weekly\*\* \(since 2026-03-09\): \$5\.50 of \$10\.00 \(55%\)/);
  assert.match(text, /\*\*Monthly\*\* \(since 2026-03-01\): \$55\.50 of \$100\.00 \(56%\)/);
});

test("budget alerts at 50, 80 and 100 percent fire once per period and again in a new one", async () => {
  const world = budgetWorld({ config: withConfig({ budgets: { weeklyUSD: 10, alertPercents: [50, 80, 100] } }) });
  const first = await runAt(NOW, raiseBudgetAlerts(WORKSPACE), world.layer);
  assert.deepEqual(first.value, ["weekly budget 50% reached: $5.50 of $10.00"]);
  const again = await runAt(NOW, raiseBudgetAlerts(WORKSPACE), world.layer);
  assert.deepEqual(again.value, []);
  const pending = await runAt(NOW, raiseBudgetAlerts(WORKSPACE, { jobId: "new", costUSD: 5 }), world.layer);
  assert.deepEqual(pending.value, ["weekly budget 100% reached: $10.50 of $10.00"]);
  const checked = await runAt(NOW, budgetCommand(["--check", "--json"]), world.layer);
  assert.deepEqual(field(parseStdout(checked.stdout), "alerts"), []);

  const nextWeek = await runAt(day(17), raiseBudgetAlerts(WORKSPACE), makeCostWorld({
    config: withConfig({ budgets: { weeklyUSD: 1, alertPercents: [50, 100] } }),
    records: [record({ atMs: day(16), costUSD: 2 })], alerts: world.stores.alerts,
  }).layer);
  assert.deepEqual(nextWeek.value, ["weekly budget 100% reached: $2.00 of $1.00"]);
});

test("a job counts once, even when the audit log already has it, and budgets default to the shared alert percents", async () => {
  const world = makeCostWorld({
    config: withConfig({ budgets: { weeklyUSD: 10 } }),
    records: [record({ atMs: day(10), costUSD: 7, jobId: "same" })],
  });
  const out = await runAt(NOW, raiseBudgetAlerts(WORKSPACE, { jobId: "same", costUSD: 9 }), world.layer);
  assert.deepEqual(out.value, ["weekly budget 80% reached: $9.00 of $10.00"]);
});

test("budget --set-weekly stores the amount and off removes it", async () => {
  const world = makeCostWorld();
  await runAt(NOW, budgetCommand(["--set-weekly", "20", "--set-monthly", "off"]), world.layer);
  assert.deepEqual(world.recorder.settingWrites, [
    { scope: WORKSPACE, keyPath: "budgets.weeklyUSD", value: 20 },
    { scope: WORKSPACE, keyPath: "budgets.monthlyUSD", value: undefined },
  ]);
  const global = makeCostWorld({ config: withConfig({ budgets: { alertPercents: [90] } }) });
  await runAt(NOW, budgetCommand(["--scope", "global", "--set-monthly", "40"]), global.layer);
  assert.deepEqual(global.recorder.settingWrites, [{ scope: "global", keyPath: "budgets.monthlyUSD", value: 40 }]);
  const bad = await runAt(NOW, Effect.flip(budgetCommand(["--set-weekly", "-1"])), world.layer);
  assert.match(String(Reflect.get(bad.value, "message")), /--set-weekly needs an amount/);
  const scope = await runAt(NOW, Effect.flip(budgetCommand(["--scope", "team"])), world.layer);
  assert.equal(exitCodeOf(scope.value), EXIT.USAGE);
  const none = await runAt(NOW, budgetCommand([]), makeCostWorld().layer);
  assert.match(none.stdout.join("\n"), /No weekly or monthly budget is set/);
});

const reportWorld = () => makeCostWorld({
  records: [
    record({ atMs: day(9), costUSD: 1, model: "p/a" }),
    record({ atMs: day(10), costUSD: 2, model: "p/b", command: "review" }),
    record({ atMs: day(11), costUSD: 4, model: "p/a", repo: "/work/other" }),
    record({ atMs: day(1), costUSD: 100 }),
  ],
});

test("cost report groups by one or more dimensions and exports CSV", async () => {
  const { layer } = reportWorld();
  const json = parseStdout((await runAt(NOW, reportCommand(["--json", "--days", "7", "--by", "model"]), layer)).stdout);
  assert.deepEqual([field(json, "totalUSD"), field(json, "jobs"), field(json, "scope")], [3, 2, "workspace"]);
  const all = parseStdout((await runAt(NOW, reportCommand(["--json", "--all", "--days", "7", "--by", "repo,week"]), layer)).stdout);
  assert.deepEqual([field(all, "totalUSD"), field(items(field(all, "groups"))[0], "keys")], [7, ["/work/other", "2026-03-09"]]);
  const csv = await runAt(NOW, reportCommand(["--csv", "--days", "7", "--by", "command"]), layer);
  assert.equal(csv.stdout.join("\n"), "command,cost_usd,jobs,tokens\nreview,2.000000,1,100\ntask,1.000000,1,100");
  const text = (await runAt(NOW, reportCommand(["--by", "week", "--days", "30"]), layer)).stdout.join("\n");
  assert.match(text, /by week/);
  assert.match(text, /- 2026-02-23: \$100\.00 \(1 jobs/);
  const bad = await runAt(NOW, Effect.flip(reportCommand(["--by", "day"])), layer);
  assert.equal(exitCodeOf(bad.value), EXIT.USAGE);
});

test("wizard shows models with prices and suggestions, stores profiles and refuses unknown models", async () => {
  const world = makeCostWorld({ prices: PRICES, config: withConfig({ profiles: { old: "p/m" } }) });
  const shown = await runAt(NOW, wizardCommand(["--json"]), world.layer);
  const json = parseStdout(shown.stdout);
  assert.deepEqual(field(json, "suggestions"), [
    { profile: "cheap", model: "q/small", why: "lowest price" },
    { profile: "balanced", model: "p/m", why: "middle of the price range" },
    { profile: "strong", model: "p/big", why: "highest price" },
  ]);
  assert.deepEqual(field(json, "profiles"), { old: "p/m" });
  assert.equal(world.recorder.settingWrites.length, 0);

  const applied = await runAt(NOW, wizardCommand(["--apply-suggested", "--scope", "workspace"]), world.layer);
  assert.deepEqual(world.recorder.settingWrites.map((w) => [w.scope, w.keyPath, w.value]), [
    [WORKSPACE, "profiles.cheap", "q/small"], [WORKSPACE, "profiles.balanced", "p/m"], [WORKSPACE, "profiles.strong", "p/big"],
  ]);
  assert.match(applied.stdout.join("\n"), /### Stored/);

  const unknown = await runAt(NOW, Effect.flip(wizardCommand(["--apply", "cheap=z/none"])), world.layer);
  assert.match(String(Reflect.get(unknown.value, "message")), /z\/none is not in the price table/);
  const listed = (await runAt(NOW, wizardCommand(["--provider", "q"]), world.layer)).stdout.join("\n");
  assert.match(listed, /\| q\/small \| \$0\.10 \| \$0\.40 \|/);
  assert.doesNotMatch(listed, /p\/big/);
  const empty = (await runAt(NOW, wizardCommand([]), makeCostWorld().layer)).stdout.join("\n");
  assert.match(empty, /No prices are available/);
  const noMatch = await runAt(NOW, Effect.flip(wizardCommand(["--apply-suggested", "--search", "zzz"])), world.layer);
  assert.equal(exitCodeOf(noMatch.value), EXIT.USAGE);
});

const BATCH_ENV = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY", "ANTHROPIC_ADMIN_KEY"] as const;

/** Run a test with some environment variables set. */
async function withEnv<A>(values: Readonly<Record<string, string>>, body: () => Promise<A>): Promise<A> {
  const saved = Object.fromEntries(BATCH_ENV.map((key) => [key, process.env[key]]));
  for (const key of BATCH_ENV) delete process.env[key];
  Object.assign(process.env, values);
  try {
    return await body();
  } finally {
    for (const key of BATCH_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const batchConfig = withConfig({ batch: { enabled: true, maxTasks: 2 } });
const DIFF = "diff --git a/a b/a\n+change\n";

test("batch is clearly unavailable when it is off, the provider has no batch API, or the key is missing", async () => {
  await withEnv({}, async () => {
    const reasons = [
      [{ config: withConfig({}), modelChoices: { review: { ...MODEL, model: "anthropic/claude-x" } } }, /batch is off/],
      [{ config: batchConfig, modelChoices: { review: { ...MODEL, model: "deepseek/flash" } } }, /deepseek has no batch API/],
      [{ config: batchConfig, modelChoices: { review: { ...MODEL, model: "anthropic/claude-x" } } }, /ANTHROPIC_API_KEY is not set/],
    ] as const;
    for (const [world, pattern] of reasons) {
      const failed = await exitOf({ ...world, run: () => Effect.succeed({ stdout: DIFF, stderr: "", exitCode: 0 }) }, ["submit", "--kind", "review"]);
      assert.ok(Exit.isFailure(failed));
      assert.match(JSON.stringify(failed.cause), /Batch is not available/);
      assert.match(JSON.stringify(failed.cause), pattern);
    }
  });
});

test("an Anthropic review batch is submitted, polled and read", async () => {
  await withEnv({ ANTHROPIC_API_KEY: "sk-test" }, async () => {
    let state = "in_progress";
    const world = makeCostWorld({
      config: batchConfig, prices: [price("anthropic/claude-x", 3, 15)], modelChoices: { review: { ...MODEL, model: "anthropic/claude-x" } },
      run: () => Effect.succeed({ stdout: DIFF, stderr: "", exitCode: 0 }),
      http: (request) => {
        if (request.method === "POST") return { status: 200, text: '{"id":"msgbatch_1"}' };
        if (request.url.endsWith("/results")) {
          return { status: 200, text: JSON.stringify({ custom_id: "review-1", result: { type: "succeeded", message: { content: [{ type: "text", text: "Looks fine." }] } } }) };
        }
        return { status: 200, text: JSON.stringify({ processing_status: state }) };
      },
    });
    const submitted = await runAt(NOW, batchCommand(["submit", "--kind", "review", "--json"]), world.layer);
    assert.equal(submitted.value, EXIT.OK);
    const record = parseStdout(submitted.stdout);
    assert.deepEqual([field(record, "provider"), field(record, "providerBatchId"), field(record, "status")], ["anthropic", "msgbatch_1", "submitted"]);
    assert.ok(Number(field(record, "estimatedCostUSD")) > 0);
    const [create] = world.requests;
    assert.equal(create?.headers["x-api-key"], "sk-test");
    const id = String(field(record, "id"));

    const waiting = await runAt(NOW, batchCommand(["results", id.slice(0, 8)]), world.layer);
    assert.equal(waiting.value, EXIT.RUNNING);
    assert.match(waiting.stdout.join("\n"), /not finished/);

    state = "ended";
    const listed = await runAt(NOW, batchCommand(["status"]), world.layer);
    assert.match(listed.stdout.join("\n"), new RegExp(`${id}\\*\\*: completed, review x1 on anthropic/claude-x`));
    const results = await runAt(NOW, batchCommand(["results", id]), world.layer);
    assert.match(results.stdout.join("\n"), /### working tree changes\n\nLooks fine\./);
    assert.equal(world.stores.batches.batches[0]?.status, "completed");
  });
});

test("an OpenAI summary batch uploads a file, then creates the batch, and reads the output file", async () => {
  await withEnv({ OPENAI_API_KEY: "sk-o" }, async () => {
    const world = makeCostWorld({
      config: batchConfig, modelChoices: { review: { ...MODEL, model: "openai/gpt-x" } }, fileSizes: {},
      http: (request) => {
        if (request.url.endsWith("/v1/files")) return { status: 200, text: '{"id":"file-in"}' };
        if (request.url.endsWith("/v1/batches")) return { status: 200, text: '{"id":"batch_9"}' };
        if (request.url.endsWith("/v1/batches/batch_9")) return { status: 200, text: '{"status":"completed","output_file_id":"file-out"}' };
        return { status: 200, text: JSON.stringify({ custom_id: "summary-1", response: { status_code: 200, body: { choices: [{ message: { content: "A summary." } }] } } }) };
      },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "costs-batch-"));
    fs.writeFileSync(path.join(dir, "notes.md"), "some notes");
    const submitted = await runAt(NOW, batchCommand(["submit", "--kind", "summary", "--file", "notes.md", "--cwd", dir, "--json"]), world.layer);
    const record = parseStdout(submitted.stdout);
    assert.equal(field(record, "estimatedCostUSD"), null);
    assert.deepEqual(world.requests.map((request) => request.url), ["https://api.openai.com/v1/files", "https://api.openai.com/v1/batches"]);
    assert.equal(valueAt(JSON.parse(String(world.requests[1]?.body)), "input_file_id"), "file-in");
    const results = await runAt(NOW, batchCommand(["results", String(field(record, "id")), "--cwd", dir, "--json"]), world.layer);
    assert.deepEqual(parseStdout(results.stdout), [{ customId: "summary-1", ok: true, text: "A summary.", title: "notes.md" }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test("batch checks its input: kind, size, secrets, empty work, provider errors and unknown ids", async () => {
  await withEnv({ ANTHROPIC_API_KEY: "sk" }, async () => {
    const model = { review: { ...MODEL, model: "anthropic/claude-x" } };
    const ok = { config: batchConfig, modelChoices: model, run: () => Effect.succeed({ stdout: DIFF, stderr: "", exitCode: 0 }) };
    const message = async (world: CostWorld, argv: ReadonlyArray<string>) => {
      const out = await runAt(NOW, Effect.flip(batchCommand(argv)), makeCostWorld(world).layer);
      return String(Reflect.get(out.value, "message"));
    };
    assert.match(await message(ok, ["submit", "--kind", "plan"]), /--kind is review or summary/);
    assert.match(await message(ok, ["submit", "--kind", "summary"]), /Nothing to summarize/);
    assert.match(await message({ ...ok, modelChoices: {} }, ["submit", "--kind", "review"]), /needs a model/);
    assert.match(await message({ ...ok, run: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }) }, ["submit", "--kind", "review"]), /no changes/);
    assert.match(await message({ ...ok, run: () => Effect.succeed({ stdout: "", stderr: "bad ref", exitCode: 128 }) }, ["submit", "--kind", "review"]), /bad ref/);
    assert.match(await message({ ...ok, http: () => ({ status: 429, text: "slow down" }) }, ["submit", "--kind", "review"]), /anthropic answered 429: slow down/);
    assert.match(await message({ ...ok, http: () => "offline" }, ["submit", "--kind", "review"]), /offline/);
    assert.match(await message({ ...ok, http: () => ({ status: 200, text: "{}" }) }, ["submit", "--kind", "review"]), /has no batch id/);
    assert.match(await message(ok, ["results"]), /Pass the batch id/);
    assert.match(await message(ok, ["results", "batch-zzz"]), /No batch "batch-zzz"/);
    assert.match(await message(ok, ["cancel"]), /batch needs an action/);
    assert.match(await message({ ...ok, run: () => Effect.succeed({ stdout: "a".repeat(400_001), stderr: "", exitCode: 0 }) }, ["submit", "--kind", "review"]), /takes at most 400000/);
    assert.match(await message({ ...ok, run: () => Effect.succeed({ stdout: `+key = "AKIAABCDEFGHIJKLMNOP"\n`, stderr: "", exitCode: 0 }) }, ["submit", "--kind", "review"]), /secret/i);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "costs-batch-"));
    fs.writeFileSync(path.join(dir, "a.md"), "a");
    fs.writeFileSync(path.join(dir, "b.md"), "b");
    const tight = { ...ok, config: withConfig({ batch: { enabled: true, maxTasks: 1 } }) };
    assert.match(await message(tight, ["submit", "--kind", "summary", "--file", "a.md", "--file", "b.md", "--cwd", dir]), /at most 1/);
    assert.match(await message(tight, ["submit", "--kind", "summary", "--file", "missing.md", "--cwd", dir]), /Cannot read missing\.md/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

const BILLING = (cents: string) => JSON.stringify({ data: [{ results: [{ amount: cents }] }], has_more: false });

test("billing compares the recorded cost with the provider's bill, and says not available without a key or on an error", async () => {
  const records = [
    record({ atMs: day(10), costUSD: 2, model: "anthropic/claude-x" }),
    record({ atMs: day(11), costUSD: 1, model: "anthropic/claude-y", repo: "/work/other" }),
    record({ atMs: day(11), costUSD: 7, model: "deepseek/flash" }),
  ];
  await withEnv({ ANTHROPIC_ADMIN_KEY: "adm" }, async () => {
    const world = makeCostWorld({ records, http: (request) => (request.url.includes("anthropic") ? { status: 200, text: BILLING("450") } : "offline") });
    const out = await runAt(NOW, billingCommand(["--json", "--days", "7"]), world.layer);
    const comparisons = field(parseStdout(out.stdout), "comparisons");
    assert.ok(Array.isArray(comparisons));
    assert.deepEqual(comparisons.map((c) => [field(c, "provider"), field(c, "status")]), [["anthropic", "compared"], ["openai", "not available"]]);
    assert.deepEqual([field(comparisons[0], "recordedUSD"), field(comparisons[0], "billedUSD"), field(comparisons[0], "differenceUSD")], [3, 4.5, 1.5]);
    assert.match(String(field(comparisons[1], "reason")), /OPENAI_ADMIN_KEY is not set/);
    assert.equal(world.requests.length, 1);
    assert.equal(world.requests[0]?.headers["x-api-key"], "adm");
    const text = (await runAt(NOW, billingCommand(["--days", "7"]), world.layer)).stdout.join("\n");
    assert.match(text, /\*\*anthropic\*\*: recorded \$3\.00, billed \$4\.50, difference \$1\.50 \(\+50\.0%\)/);
    assert.match(text, /\*\*openai\*\*: not available/);
  });
  await withEnv({ OPENAI_ADMIN_KEY: "adm" }, async () => {
    for (const [http, reason] of [[() => "offline", /offline/], [() => ({ status: 401, text: "no" }), /answered 401/], [() => ({ status: 200, text: "{}" }), /not a cost report/]] as const) {
      const out = await runAt(NOW, billingCommand(["--json"]), makeCostWorld({ records, http }).layer);
      const openai = items(field(parseStdout(out.stdout), "comparisons"))[1];
      assert.equal(field(openai, "status"), "not available");
      assert.match(String(field(openai, "reason")), reason);
    }
    const pages: string[] = [];
    const paged = makeCostWorld({ records, http: (request) => {
      pages.push(new URL(request.url).searchParams.get("page") ?? "");
      const first = pages.length === 1;
      return { status: 200, text: JSON.stringify({ data: [{ results: [{ amount: { value: 1 } }] }], has_more: first, next_page: first ? "p2" : null }) };
    } });
    const out = await runAt(NOW, billingCommand(["--json"]), paged.layer);
    assert.equal(field(items(field(parseStdout(out.stdout), "comparisons"))[1], "billedUSD"), 2);
    assert.deepEqual(pages, ["", "p2"]);
  });
  await withEnv({ MY_ADMIN: "adm" }, async () => {
    const world = makeCostWorld({ records, config: withConfig({ billing: { compare: true, keys: { anthropic: "MY_ADMIN" } } }), http: () => ({ status: 200, text: BILLING("100") }) });
    const out = await runAt(NOW, billingCommand(["--json"]), world.layer);
    assert.equal(field(items(field(parseStdout(out.stdout), "comparisons"))[0], "status"), "compared");
  });
});

test("a failed save of the alert state is reported with the alerts, not hidden", async () => {
  const world = makeCostWorld({
    config: withConfig({ budgets: { weeklyUSD: 10 } }),
    records: [record({ atMs: day(10), costUSD: 7, jobId: "a" })],
  });
  const failing = raiseBudgetAlerts(WORKSPACE, { jobId: "b", costUSD: 2 }).pipe(
    Effect.provideService(AlertStore, { read: Effect.succeed({}), update: () => Effect.fail(new StateError({ message: "disk full" })) }),
  );
  const out = await runAt(NOW, failing, world.layer);
  assert.deepEqual(out.value, [
    "weekly budget 80% reached: $9.00 of $10.00",
    "Could not save the alert state (disk full); these alerts may repeat.",
  ]);
});

test("--dry-run and --estimate preview a fanout and a best-of with their cost, and name a resumed session", async () => {
  const world = makeCostWorld({ prices: PRICES, modelChoices: { task: MODEL }, run: () => Effect.succeed({ stdout: "a.ts\n", stderr: "", exitCode: 0 }) });
  const fanout = await runAt(NOW, preview({ command: "fanout", raw: { "dry-run": true, task: ["fix a.ts", "fix b.ts"] }, positional: [], workspace: WORKSPACE }), world.layer);
  assert.match(fanout.stdout.join("\n"), /## Dry run: fanout[\s\S]*fix a\.ts[\s\S]*fix b\.ts/);
  const bestOf = await runAt(NOW, preview({ command: "best-of", raw: { estimate: true, models: ["p/m", "p/big"] }, positional: ["do it"], workspace: WORKSPACE }), world.layer);
  assert.match(bestOf.stdout.join("\n"), /## Dry run: best-of[\s\S]*\[p\/m\][\s\S]*\[p\/big\]/);
  const resumed = await runAt(NOW, preview({ command: "task", raw: { estimate: true, "resume-job": "job-1", "plan-first": true }, positional: ["go on"], workspace: WORKSPACE }), world.layer);
  assert.match(resumed.stdout.join("\n"), /continues an earlier session[\s\S]*--plan-first adds a planning run/);
  const approve = await runAt(NOW, Effect.flip(preview({ command: "task", raw: { estimate: true, approve: true }, positional: [], workspace: WORKSPACE })), world.layer);
  assert.equal(exitCodeOf(approve.value), EXIT.USAGE);
});

test("batch files outside the workspace are refused, list says why a refresh failed, and an orphaned upload is named", async () => {
  await withEnv({ OPENAI_API_KEY: "sk-o" }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "costs-batch-"));
    const outside = path.join(os.tmpdir(), `costs-outside-${path.basename(dir)}.md`);
    fs.writeFileSync(path.join(dir, "notes.md"), "notes");
    fs.writeFileSync(outside, "secret notes");
    const base = { config: batchConfig, modelChoices: { review: { ...MODEL, model: "openai/gpt-x" } }, fileSizes: {} };
    const refused = await runAt(NOW, Effect.flip(batchCommand(["submit", "--kind", "summary", "--file", outside, "--cwd", dir])), makeCostWorld(base).layer);
    assert.match(String(Reflect.get(refused.value, "message")), /outside the workspace/);
    const parent = await runAt(NOW, Effect.flip(batchCommand(["submit", "--kind", "summary", "--file", "../x.md", "--cwd", dir])), makeCostWorld(base).layer);
    assert.match(String(Reflect.get(parent.value, "message")), /outside the workspace/);
    let linked = true;
    try {
      fs.symlinkSync(outside, path.join(dir, "linked.md"), "file");
    } catch {
      linked = false;
    }
    if (linked) {
      const viaLink = await runAt(NOW, Effect.flip(batchCommand(["submit", "--kind", "summary", "--file", "linked.md", "--cwd", dir])), makeCostWorld(base).layer);
      assert.match(String(Reflect.get(viaLink.value, "message")), /outside the workspace/);
    }

    const orphan = await runAt(NOW, Effect.flip(batchCommand(["submit", "--kind", "summary", "--file", "notes.md", "--cwd", dir])), makeCostWorld({
      ...base,
      http: (request) => (request.url.endsWith("/v1/files") ? { status: 200, text: '{"id":"file-in"}' } : { status: 500, text: "boom" }),
    }).layer);
    assert.match(String(Reflect.get(orphan.value, "message")), /uploaded file file-in stays on openai/);

    let online = true;
    const world = makeCostWorld({
      ...base,
      http: (request) => {
        if (request.method === "POST") return request.url.endsWith("/v1/files") ? { status: 200, text: '{"id":"file-in"}' } : { status: 200, text: '{"id":"batch_9"}' };
        return online ? { status: 200, text: '{"status":"in_progress"}' } : { status: 401, text: "bad key" };
      },
    });
    await runAt(NOW, batchCommand(["submit", "--kind", "summary", "--file", "notes.md", "--cwd", dir]), world.layer);
    online = false;
    const listed = await runAt(NOW, batchCommand(["list", "--cwd", dir]), world.layer);
    assert.match(listed.stdout.join("\n"), /submitted[\s\S]*could not refresh: openai answered 401: bad key/);
    const elsewhere = await runAt(NOW, batchCommand(["list", "--cwd", os.tmpdir()]), world.layer);
    assert.match(elsewhere.stdout.join("\n"), /No batches yet/);
    const all = await runAt(NOW, batchCommand(["list", "--all", "--cwd", os.tmpdir()]), world.layer);
    assert.match(all.stdout.join("\n"), /## Batches/);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  });
});
