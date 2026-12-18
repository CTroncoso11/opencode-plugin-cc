import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Schema } from "effect";
import { CONFIG_DEFAULTS, ConfigSettings } from "../../../plugins/opencode/src/core/domain/config.ts";
import { CONFIG_SCHEMA, getConfig, GLOBAL_SCOPE, parseConfigValue, setConfigValue, settingSchema } from "../../../plugins/opencode/src/lib/config.ts";
import { usageError } from "../../support.ts";
import { dataDir, tmpWorkspace } from "./fixtures/env.ts";

const rejects = (fn: () => unknown, pattern: RegExp) => assert.throws(fn, usageError(pattern));

describe("settings of the next packs", () => {
  it("keep the Effect Schema and the validation table in step, and the defaults decode", () => {
    assert.deepEqual(Object.keys(ConfigSettings.fields).sort(), Object.keys(CONFIG_SCHEMA.keys).sort());
    assert.ok(Schema.is(ConfigSettings)(CONFIG_DEFAULTS));
  });

  it("store every new group, merged over the defaults, per workspace", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.weeklyUSD", 20);
    setConfigValue(workspace, "budgets.monthlyUSD", 50);
    setConfigValue(workspace, "budgets.alertPercents", [50, 90]);
    setConfigValue(GLOBAL_SCOPE, "estimate.warnUSD", 0.5);
    setConfigValue(GLOBAL_SCOPE, "pricing.fallback", [{ model: "local/qwen", input: 0, output: 0 }]);
    setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "vendor/cheap");
    setConfigValue(workspace, "routing.fallback", ["cheap", "vendor/strong"]);
    setConfigValue(workspace, "routing.cheapFirst", true);
    setConfigValue(workspace, "stall.action", "abort");
    setConfigValue(GLOBAL_SCOPE, "notifications.ntfy", "https://ntfy.sh/topic");
    setConfigValue(workspace, "approvalRules", [{ path: "src/db/**", action: "ask" }]);
    setConfigValue(GLOBAL_SCOPE, "billing.keys.anthropic", "ANTHROPIC_ADMIN_KEY");
    const config = getConfig(workspace);
    assert.deepEqual(config.budgets, { weeklyUSD: 20, monthlyUSD: 50, alertPercents: [50, 90] });
    assert.deepEqual(config.estimate, { outputTokens: 2000, warnUSD: 0.5 });
    assert.equal(config.pricing.ttlMs, CONFIG_DEFAULTS.pricing.ttlMs);
    assert.deepEqual(config.routing.fallback, ["cheap", "vendor/strong"]);
    assert.equal(config.routing.cheapFirst, true);
    assert.equal(config.routing.reviewLargeLines, 400);
    assert.deepEqual(config.stall, { idleMs: 300_000, repeatLimit: 5, action: "abort" });
    assert.equal(config.notifications.ntfy, "https://ntfy.sh/topic");
    assert.deepEqual(config.notifications.events, ["completed", "failed", "stopped"]);
    assert.equal(config.notifications.minSeconds, 30);
    setConfigValue(GLOBAL_SCOPE, "notifications.minSeconds", 0);
    assert.equal(getConfig(workspace).notifications.minSeconds, 0);
    assert.deepEqual(config.approvalRules, [{ path: "src/db/**", action: "ask" }]);
    assert.deepEqual(config.billing, { compare: false, keys: { anthropic: "ANTHROPIC_ADMIN_KEY" } });
    assert.deepEqual(getConfig().routing, CONFIG_DEFAULTS.routing);
  });

  it("reject bad values and name the key", (t) => {
    dataDir(t);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "notifications.discord", "ftp://x"), /notifications\.discord: expected an http:\/\/ or https:\/\/ URL/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "billing.keys.openai", "sk-live value"), /billing\.keys\.openai: expected the name of an environment variable/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "budgets.alertPercents", [120]), /alertPercents\[0\]: expected a whole number from 0 to 100/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "approvalRules", [{ path: "a", action: "maybe" }]), /approvalRules\[0\]\.action: expected one of allow, ask, deny/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "pricing.fallback", [{ model: "x/y", input: 1 }]), /a "output" field/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "routing.fallback", ["nobody"]), /no profile "nobody"/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "stall.action", "panic"), /one of warn, abort/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "notifications.minSeconds", -1), /notifications\.minSeconds/);
  });

  it("parse command-line text by type", () => {
    assert.equal(settingSchema("notifications.slack").type, "url");
    assert.equal(parseConfigValue("notifications.slack", "https://hooks.slack.com/x"), "https://hooks.slack.com/x");
    assert.equal(parseConfigValue("billing.keys.anthropic", "ANTHROPIC_KEY"), "ANTHROPIC_KEY");
    assert.deepEqual(parseConfigValue("notifications.events", "failed,budget"), ["failed", "budget"]);
    assert.equal(parseConfigValue("worktreePool.size", "3"), 3);
  });
});
