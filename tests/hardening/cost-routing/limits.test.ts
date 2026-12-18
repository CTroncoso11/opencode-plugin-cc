import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG_DEFAULTS, type Budgets, type ConfigLimits } from "../../../plugins/opencode/src/core/domain/config.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { appendAudit } from "../../../plugins/opencode/src/lib/audit.ts";
import { setConfigValue, GLOBAL_SCOPE, MAX_TIMEOUT_MS } from "../../../plugins/opencode/src/lib/config.ts";
import {
  changeSizeOf, dailyBudget, describeLimits, isWatchdogReason, limitBreaches, parseDuration, resolveLimits, runUsageOf,
  timeoutReason, validateLimitFlags,
} from "../../../plugins/opencode/src/lib/limits.ts";
import { usageError as usage } from "../../support.ts";
import { dataDir, tmpWorkspace } from "./fixtures/env.ts";

describe("parseDuration", () => {
  it("reads every unit", () => {
    assert.equal(parseDuration("500ms"), 500);
    assert.equal(parseDuration("90s"), 90_000);
    assert.equal(parseDuration("10m"), 600_000);
    assert.equal(parseDuration("2h"), 7_200_000);
    assert.equal(parseDuration("1d"), 86_400_000);
    assert.equal(parseDuration("1d2h3m4s5ms"), 86_400_000 + 7_200_000 + 180_000 + 4_000 + 5);
    assert.equal(parseDuration("1h30m"), 5_400_000);
    assert.equal(parseDuration("1.5h"), 5_400_000);
  });

  it("reads a plain number as seconds and ignores case and spaces", () => {
    assert.equal(parseDuration("90"), 90_000);
    assert.equal(parseDuration("0.5"), 500);
    assert.equal(parseDuration("  10M "), 600_000);
  });

  it("does not read minutes as milliseconds", () => {
    assert.equal(parseDuration("5ms"), 5);
    assert.equal(parseDuration("5m"), 300_000);
  });

  it("is null for zero, empty and malformed text", () => {
    for (const text of ["0", "0s", "0ms", "", "  ", "abc", "10x", "-5s", "1s1h", "1m1m", "1h 30m", "ms"]) {
      assert.equal(parseDuration(text), null, text);
    }
  });
});

describe("validateLimitFlags", () => {
  const rejects = (options: Record<string, unknown>, pattern: RegExp) => assert.throws(() => validateLimitFlags(options), usage(pattern));

  it("accepts no flags and good flags", () => {
    assert.doesNotThrow(() => validateLimitFlags({}));
    assert.doesNotThrow(() => validateLimitFlags({ "max-cost": "0.5", "max-steps": "10", "max-files": 3, "max-lines": "200", timeout: "10m" }));
    assert.doesNotThrow(() => validateLimitFlags({ timeout: "90" }));
  });

  it("rejects a bad cost", () => {
    for (const bad of ["0", "-1", "abc", "Infinity", "NaN", ""]) rejects({ "max-cost": bad }, /--max-cost needs an amount in USD greater than 0/);
  });

  it("rejects counts that are not whole positive numbers", () => {
    for (const flag of ["max-steps", "max-files", "max-lines"]) {
      for (const bad of ["0", "-3", "1.5", "x", ""]) rejects({ [flag]: bad }, new RegExp(`--${flag} needs a whole number greater than 0`));
    }
  });

  it("rejects a bad or too long timeout", () => {
    rejects({ timeout: "soon" }, /--timeout needs a duration such as 90s, 10m or 1h30m, not "soon"/);
    rejects({ timeout: "0" }, /--timeout needs a duration/);
    rejects({ timeout: "25d" }, /--timeout can be at most 24d/);
    assert.doesNotThrow(() => validateLimitFlags({ timeout: "24d" }));
  });

  it("exits with the usage code", () => {
    try {
      validateLimitFlags({ "max-steps": "x" });
      assert.fail("no error");
    } catch (error) {
      assert.equal(error instanceof Error && "exitCode" in error ? error.exitCode : null, EXIT.USAGE);
    }
  });
});

describe("resolveLimits", () => {
  const limits: ConfigLimits = { maxFiles: 4, maxLines: 40, maxSteps: 9, timeoutMs: 120_000 };
  const budgets: Budgets = { perJobUSD: 2 };

  it("has no limits by default", () => {
    assert.deepEqual(resolveLimits(), {});
    assert.deepEqual(resolveLimits({}, CONFIG_DEFAULTS), {});
  });

  it("takes the settings when there are no flags", () => {
    assert.deepEqual(resolveLimits({}, { limits, budgets }), {
      maxCostUSD: 2, maxSteps: 9, maxFiles: 4, maxLines: 40, timeoutMs: 120_000,
    });
  });

  it("lets flags win over settings", () => {
    assert.deepEqual(resolveLimits({ "max-cost": "0.25", "max-steps": "3", "max-files": "1", "max-lines": "5", timeout: "30s" }, { limits, budgets }), {
      maxCostUSD: 0.25, maxSteps: 3, maxFiles: 1, maxLines: 5, timeoutMs: 30_000,
    });
  });

  it("treats a setting of 0 as no limit", () => {
    assert.deepEqual(resolveLimits({}, { limits: { maxSteps: 0, maxFiles: 0 }, budgets: { perJobUSD: 0 } }), {});
  });

  it("falls back to the setting when a flag cannot be parsed", () => {
    assert.deepEqual(resolveLimits({ timeout: "soon" }, { limits }), { maxFiles: 4, maxLines: 40, maxSteps: 9, timeoutMs: 120_000 });
    assert.deepEqual(resolveLimits({ timeout: "soon" }), {});
  });

  it("caps the timeout at the platform maximum", () => {
    assert.equal(resolveLimits({ timeout: "30d" }).timeoutMs, MAX_TIMEOUT_MS);
    assert.equal(resolveLimits({}, { limits: { timeoutMs: MAX_TIMEOUT_MS * 2 } }).timeoutMs, MAX_TIMEOUT_MS);
  });

  it("ignores a negative flag", () => {
    assert.deepEqual(resolveLimits({ "max-steps": "-1" }), {});
  });
});

describe("dailyBudget", () => {
  it("has no budget and no spend lookups by default", (t) => {
    dataDir(t);
    assert.deepEqual(dailyBudget(tmpWorkspace(t)), { dailyUSD: null, spentUSD: 0, reason: null });
  });

  it("treats a budget of 0 as unset", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 0);
    assert.equal(dailyBudget(workspace).dailyUSD, null);
  });

  it("adds up today's spend in every workspace and reports when it is reached", (t) => {
    dataDir(t);
    const first = tmpWorkspace(t);
    const second = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
    appendAudit(first, { usage: { costUSD: 0.4 }, completedAt: new Date().toISOString() });
    assert.deepEqual(dailyBudget(first), { dailyUSD: 1, spentUSD: 0.4, reason: null });
    appendAudit(second, { usage: { costUSD: 0.6 }, completedAt: new Date().toISOString() });
    const budget = dailyBudget(first);
    assert.equal(budget.spentUSD, 1);
    assert.equal(budget.reason, "budget: today's spend $1.00 already reached the daily budget of $1.00");
  });

  it("does not count spend from before today", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 1);
    appendAudit(workspace, { usage: { costUSD: 50 }, completedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    assert.equal(dailyBudget(workspace).spentUSD, 0);
  });

  it("lets a workspace override the global budget", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 100);
    setConfigValue(workspace, "budgets.dailyUSD", 0.01);
    appendAudit(workspace, { usage: { costUSD: 0.5 }, completedAt: new Date().toISOString() });
    assert.match(dailyBudget(workspace).reason ?? "", /already reached the daily budget of \$0\.01/);
  });
});

describe("runUsageOf and changeSizeOf", () => {
  it("reads a stored usage with numeric cost and steps only", () => {
    assert.deepEqual(runUsageOf({ costUSD: 1, steps: 2, extra: true }), { costUSD: 1, steps: 2 });
    for (const value of [null, undefined, 1, "x", {}, { costUSD: "1", steps: 2 }, { costUSD: 1 }, { steps: 1 }]) assert.equal(runUsageOf(value), null);
  });

  it("reads files and an optional line count", () => {
    assert.deepEqual(changeSizeOf({ files: ["a", "b"], lines: 7 }), { files: ["a", "b"], lines: 7 });
    assert.deepEqual(changeSizeOf({ files: [] }), { files: [] });
    assert.deepEqual(changeSizeOf({ files: ["a"], lines: "7" }), { files: ["a"] });
    for (const value of [null, "x", {}, { files: "a" }, { files: [1] }]) assert.equal(changeSizeOf(value), null);
  });
});

describe("limitBreaches", () => {
  const usageOf = (costUSD: number, steps: number) => ({ costUSD, steps });

  it("reports nothing without limits or observations", () => {
    assert.deepEqual(limitBreaches({}), []);
    assert.deepEqual(limitBreaches({ maxCostUSD: 1 }, {}), []);
    assert.deepEqual(limitBreaches({ maxCostUSD: 1, maxFiles: 1 }, { usage: null, size: null }), []);
  });

  it("does not report a run exactly at its limits", () => {
    assert.deepEqual(limitBreaches({ maxCostUSD: 1, maxSteps: 5, maxFiles: 2, maxLines: 10 }, {
      usage: usageOf(1, 5), size: { files: ["a", "b"], lines: 10 }, dailyUSD: 4, spentBeforeUSD: 3,
    }), []);
  });

  it("reports every breached limit, in a fixed order", () => {
    const reasons = limitBreaches({ maxCostUSD: 1, maxSteps: 5, maxFiles: 1, maxLines: 10 }, {
      usage: usageOf(2, 6), size: { files: ["a", "b"], lines: 11 }, dailyUSD: 3, spentBeforeUSD: 2,
    });
    assert.deepEqual(reasons, [
      "budget: job cost $2.00 passed the limit of $1.00",
      "budget: 6 steps passed the limit of 5",
      "budget: today's spend $4.00 passed the daily budget of $3.00",
      "size: 2 files changed, more than the limit of 1",
      "size: 11 lines changed, more than the limit of 10",
    ]);
  });

  it("skips the line check when the line count is unknown", () => {
    assert.deepEqual(limitBreaches({ maxLines: 1 }, { size: { files: ["a"] } }), []);
  });

  it("counts the daily budget from the spend before the run", () => {
    assert.deepEqual(limitBreaches({}, { usage: usageOf(0.5, 1), dailyUSD: 1, spentBeforeUSD: 0.4 }), []);
    assert.equal(limitBreaches({}, { usage: usageOf(0.7, 1), dailyUSD: 1, spentBeforeUSD: 0.4 }).length, 1);
    assert.equal(limitBreaches({}, { usage: usageOf(1.5, 1), dailyUSD: 1 }).length, 1);
  });

  it("ignores size limits without a size and usage limits without usage", () => {
    assert.deepEqual(limitBreaches({ maxFiles: 1, maxSteps: 1 }, { dailyUSD: 1 }), []);
  });
});

describe("watchdog texts", () => {
  it("words a timeout and recognises watchdog reasons", () => {
    assert.equal(timeoutReason(90_000), "timeout: the task ran longer than 1m 30s");
    assert.equal(timeoutReason(600_000), "timeout: the task ran longer than 10m");
    assert.equal(timeoutReason(3_600_000), "timeout: the task ran longer than 1h");
    for (const reason of ["budget: x", "size: x", timeoutReason(1_000)]) assert.equal(isWatchdogReason(reason), true, reason);
    for (const reason of ["verify failed", "", null, undefined]) assert.equal(isWatchdogReason(reason), false);
  });

  it("describes limits on one line", () => {
    assert.equal(describeLimits(null), null);
    assert.equal(describeLimits(undefined), null);
    assert.equal(describeLimits({}), null);
    assert.equal(describeLimits({ maxCostUSD: 0, maxSteps: 0 }), null);
    assert.equal(
      describeLimits({ maxCostUSD: 0.5, maxSteps: 10, maxFiles: 3, maxLines: 100, timeoutMs: 600_000 }),
      "max cost $0.50 · max steps 10 · max files 3 · max lines 100 · timeout 10m",
    );
    assert.equal(describeLimits({ timeoutMs: 5_000 }), "timeout 5s");
  });
});
