import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONFIG_DEFAULTS } from "../../../plugins/opencode/src/core/domain/config.ts";
import {
  configuredModel, getConfig, getScopeConfig, GLOBAL_SCOPE, MAX_TIMEOUT_MS, MODEL_ENV, parseConfigValue, resolveProfile, setConfigValue,
  settingSchema, validateConfig,
} from "../../../plugins/opencode/src/lib/config.ts";
import { loadPluginConfig, updatePluginConfig } from "../../../plugins/opencode/src/lib/state.ts";
import { usageError } from "../../support.ts";
import { dataDir, tmpWorkspace, useEnv } from "./fixtures/env.ts";

const rejects = (fn: () => unknown, pattern: RegExp) => assert.throws(fn, usageError(pattern));

describe("settingSchema and parseConfigValue", () => {
  it("walks nested settings and map entries", () => {
    assert.equal(settingSchema("budgets.dailyUSD").type, "usd");
    assert.equal(settingSchema(["limits", "timeoutMs"]).type, "count");
    assert.equal(settingSchema("profiles.cheap").type, "modelId");
    assert.equal(settingSchema("recipes.review.prompt").type, "string");
  });

  it("names the first unknown part", () => {
    rejects(() => settingSchema("nope"), /Unknown setting "nope"\. Settings: defaultModel/);
    rejects(() => settingSchema("budgets.weeklyUSD"), /Unknown setting "budgets\.weeklyUSD"/);
    rejects(() => settingSchema("notify.x"), /Unknown setting "notify\.x"/);
    rejects(() => settingSchema("profiles.bad name"), /Unknown setting "profiles\.bad name"/);
  });

  it("rejects empty names", () => {
    for (const bad of ["", "budgets.", ".budgets", "a..b"]) rejects(() => settingSchema(bad), /Invalid setting name/);
    rejects(() => settingSchema([]), /Invalid setting name/);
  });

  it("keeps text settings as written and parses the rest as JSON", () => {
    assert.equal(parseConfigValue("defaultModel", "p/m#high"), "p/m#high");
    assert.equal(parseConfigValue("reportMode", "summary"), "summary");
    assert.equal(parseConfigValue("profiles.x", "p/m"), "p/m");
    assert.equal(parseConfigValue("budgets.dailyUSD", "2.5"), 2.5);
    assert.equal(parseConfigValue("notify", "true"), true);
    assert.deepEqual(parseConfigValue("recipes.r", '{"prompt":"hi"}'), { prompt: "hi" });
  });

  it("reads a list as JSON or comma-separated words", () => {
    assert.deepEqual(parseConfigValue("escalate", '["a","b"]'), ["a", "b"]);
    assert.deepEqual(parseConfigValue("escalate", "a, b ,,c"), ["a", "b", "c"]);
    assert.deepEqual(parseConfigValue("protectedPaths", ""), []);
  });

  it("explains a value that is not JSON", () => {
    rejects(() => parseConfigValue("budgets.dailyUSD", "five"), /Setting budgets\.dailyUSD needs a usd value written as JSON, not "five"/);
    rejects(() => parseConfigValue(["notify"], "maybe"), /Setting notify needs a boolean value/);
  });
});

describe("validateConfig", () => {
  it("accepts a full valid configuration", () => {
    assert.doesNotThrow(() => validateConfig({
      defaultModel: "cheap", profiles: { cheap: "p/m", smart: "p/n#high" }, commandModels: { task: "smart", review: null },
      escalate: ["cheap", "smart"], budgets: { dailyUSD: 0, perJobUSD: 1.5 }, limits: { maxFiles: 1, timeoutMs: MAX_TIMEOUT_MS },
      protectedPaths: ["a"], gate: { model: "p/m", skipUnchanged: true }, reportMode: "full", notify: false,
      retention: { days: 1, maxJobs: 2 }, crossReview: true, recipes: { r: { prompt: "x", model: "cheap", agent: "build" } },
    }));
  });

  it("checks shapes with a path in the message", () => {
    rejects(() => validateConfig([] as never), /Invalid value for config: expected an object/);
    rejects(() => validateConfig({ budgets: 3 }), /Invalid value for config\.budgets: expected an object/);
    rejects(() => validateConfig({ budgets: { weekly: 1 } }), /config\.budgets: expected only dailyUSD, perJobUSD/);
    rejects(() => validateConfig({ profiles: [] }), /config\.profiles: expected an object of named entries/);
    rejects(() => validateConfig({ profiles: { "bad name": "p/m" } }), /names made of letters/);
    rejects(() => validateConfig({ profiles: { a: 5 } }), /config\.profiles\.a: expected provider\/model\[#variant\]/);
    rejects(() => validateConfig({ profiles: { a: "nomodel" } }), /Unknown model|provider/i);
    rejects(() => validateConfig({ protectedPaths: "x" }), /expected a list/);
    rejects(() => validateConfig({ protectedPaths: [""] }), /config\.protectedPaths\[0\]: expected text/);
    rejects(() => validateConfig({ notify: "yes" }), /expected true or false/);
    rejects(() => validateConfig({ reportMode: "long" }), /expected one of full, summary/);
    rejects(() => validateConfig({ recipes: { r: {} } }), /expected a "prompt" field/);
    rejects(() => validateConfig({ recipes: { r: { prompt: "x", agent: "bad agent" } } }), /expected a name/);
  });

  it("checks numbers", () => {
    for (const bad of [-1, 1.5, "1", null]) rejects(() => validateConfig({ limits: { maxFiles: bad } }), /expected a whole number of 0 or more/);
    rejects(() => validateConfig({ limits: { timeoutMs: MAX_TIMEOUT_MS + 1 } }), /whole number from 0 to 2073600000/);
    for (const bad of [-1, Number.POSITIVE_INFINITY, "2", null]) rejects(() => validateConfig({ budgets: { dailyUSD: bad } }), /expected an amount in USD of 0 or more/);
  });

  it("needs a bare model name to be a profile", () => {
    rejects(() => validateConfig({ defaultModel: "ghost" }), /Invalid model "ghost" for config\.defaultModel.*no profile "ghost"/);
    rejects(() => validateConfig({ defaultModel: "" }), /expected provider\/model\[#variant\] or a profile name/);
    rejects(() => validateConfig({ defaultModel: 3 }), /or a profile name/);
    assert.doesNotThrow(() => validateConfig({ defaultModel: null }));
    assert.doesNotThrow(() => validateConfig({ defaultModel: "p/m" }));
    assert.doesNotThrow(() => validateConfig({ defaultModel: "known" }, { known: "p/m" }));
  });

  it("needs escalate to name profiles", () => {
    rejects(() => validateConfig({ escalate: ["ghost"], profiles: { a: "p/m" } }), /escalate names "ghost", which is not a profile/);
    assert.doesNotThrow(() => validateConfig({ escalate: ["a"], profiles: { a: "p/m" } }));
    rejects(() => validateConfig({ escalate: [3] }), /expected a name/);
  });
});

describe("setConfigValue", () => {
  it("writes a global value and returns the stored settings", (t) => {
    dataDir(t);
    assert.deepEqual(setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 5), { budgets: { dailyUSD: 5 } });
    assert.deepEqual(setConfigValue(GLOBAL_SCOPE, "budgets.perJobUSD", 1), { budgets: { dailyUSD: 5, perJobUSD: 1 } });
    assert.deepEqual(getScopeConfig(GLOBAL_SCOPE), { budgets: { dailyUSD: 5, perJobUSD: 1 } });
  });

  it("removes a value, and does nothing for one that is not set", (t) => {
    dataDir(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 5);
    assert.deepEqual(setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", undefined), { budgets: {} });
    assert.deepEqual(setConfigValue(GLOBAL_SCOPE, "limits.maxFiles", undefined), { budgets: {} });
    assert.deepEqual(setConfigValue(GLOBAL_SCOPE, "notify", undefined), { budgets: {} });
  });

  it("replaces a non-object parent when it sets a nested value", (t) => {
    dataDir(t);
    updatePluginConfig((config) => {
      config["budgets"] = 3;
    });
    assert.deepEqual(setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 2), { budgets: { dailyUSD: 2 } });
  });

  it("rejects an invalid value without changing what is stored", (t) => {
    dataDir(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 5);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", -1), /expected an amount in USD/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "nope", 1), /Unknown setting "nope"/);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "defaultModel", "ghost"), /no profile "ghost"/);
    assert.deepEqual(getScopeConfig(GLOBAL_SCOPE), { budgets: { dailyUSD: 5 } });
  });

  it("refuses to drop a profile that escalate still names", (t) => {
    dataDir(t);
    setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "p/m");
    setConfigValue(GLOBAL_SCOPE, "escalate", ["cheap"]);
    rejects(() => setConfigValue(GLOBAL_SCOPE, "profiles.cheap", undefined), /escalate names "cheap"/);
    assert.deepEqual(getScopeConfig(GLOBAL_SCOPE)["profiles"], { cheap: "p/m" });
  });

  it("keeps the old 2.x model key readable as defaultModel and migrates it on write", (t) => {
    dataDir(t);
    updatePluginConfig((config) => {
      config["model"] = "legacy/model";
      config["unrelated"] = "kept out of settings";
    });
    assert.equal(getConfig().defaultModel, "legacy/model");
    assert.deepEqual(getScopeConfig(GLOBAL_SCOPE), { defaultModel: "legacy/model" });
    setConfigValue(GLOBAL_SCOPE, "notify", true);
    const stored = loadPluginConfig();
    assert.equal(stored["defaultModel"], "legacy/model");
    assert.equal(stored["model"], undefined);
    assert.equal(stored["unrelated"], "kept out of settings");
  });

  it("does not let the old key win over defaultModel", (t) => {
    dataDir(t);
    updatePluginConfig((config) => {
      config["model"] = "legacy/model";
      config["defaultModel"] = "new/model";
    });
    assert.equal(getConfig().defaultModel, "new/model");
  });

  it("stores workspace overrides separately and sees global profiles", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "p/cheap");
    assert.deepEqual(setConfigValue(workspace, "defaultModel", "cheap"), { defaultModel: "cheap" });
    assert.equal(getConfig(workspace).defaultModel, "cheap");
    assert.equal(getConfig().defaultModel, null);
    assert.deepEqual(getScopeConfig(workspace), { defaultModel: "cheap" });
    assert.deepEqual(setConfigValue(workspace, "defaultModel", undefined), {});
    rejects(() => setConfigValue(workspace, "defaultModel", "ghost"), /no profile "ghost"/);
  });

  it("lets a workspace profile shadow a global one", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "p/global");
    setConfigValue(workspace, "profiles.cheap", "p/local");
    assert.equal(getConfig(workspace).profiles["cheap"], "p/local");
    assert.equal(getConfig().profiles["cheap"], "p/global");
  });

  it("takes a key path as a list", (t) => {
    dataDir(t);
    setConfigValue(GLOBAL_SCOPE, ["limits", "maxSteps"], 4);
    assert.equal(getConfig().limits.maxSteps, 4);
    rejects(() => setConfigValue(GLOBAL_SCOPE, [], 1), /Invalid setting name/);
  });
});

describe("getConfig", () => {
  it("returns the defaults for an empty store", (t) => {
    dataDir(t);
    assert.deepEqual(getConfig(), CONFIG_DEFAULTS);
    assert.deepEqual(getConfig(tmpWorkspace(t)), CONFIG_DEFAULTS);
  });

  it("merges objects key by key and replaces everything else", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(GLOBAL_SCOPE, "budgets.dailyUSD", 5);
    setConfigValue(GLOBAL_SCOPE, "protectedPaths", ["a", "b"]);
    setConfigValue(workspace, "budgets.perJobUSD", 1);
    setConfigValue(workspace, "protectedPaths", ["c"]);
    const merged = getConfig(workspace);
    assert.deepEqual(merged.budgets, { dailyUSD: 5, perJobUSD: 1 });
    assert.deepEqual(merged.protectedPaths, ["c"]);
  });

  it("reads a hand-edited value of the wrong type as the default", (t) => {
    dataDir(t);
    updatePluginConfig((config) => {
      config["budgets"] = { dailyUSD: "lots" };
      config["notify"] = "yes";
      config["escalate"] = "cheap";
      config["unknownSetting"] = 1;
    });
    const config = getConfig();
    assert.deepEqual(config.budgets, CONFIG_DEFAULTS.budgets);
    assert.equal(config.notify, CONFIG_DEFAULTS.notify);
    assert.deepEqual(config.escalate, CONFIG_DEFAULTS.escalate);
  });

  it("ignores a workspace state without settings or with a bad settings value", (t) => {
    dataDir(t);
    const workspace = tmpWorkspace(t);
    setConfigValue(workspace, "notify", true);
    assert.equal(getConfig(workspace).notify, true);
    assert.deepEqual(getScopeConfig(tmpWorkspace(t)), {});
  });
});

describe("resolveProfile", () => {
  const profiles = { cheap: "p/m#low" };

  it("maps a profile name to its model", () => {
    assert.deepEqual(resolveProfile("cheap", profiles), { model: "p/m#low", profile: "cheap" });
  });

  it("returns anything else as given", () => {
    assert.deepEqual(resolveProfile("p/m", profiles), { model: "p/m", profile: null });
    assert.deepEqual(resolveProfile("unknown", profiles), { model: "unknown", profile: null });
    assert.deepEqual(resolveProfile("cheap", null), { model: "cheap", profile: null });
    assert.deepEqual(resolveProfile("cheap", undefined), { model: "cheap", profile: null });
    assert.deepEqual(resolveProfile(null, profiles), { model: undefined, profile: null });
    assert.deepEqual(resolveProfile(undefined, profiles), { model: undefined, profile: null });
    assert.deepEqual(resolveProfile("", profiles), { model: "", profile: null });
  });

  it("does not treat inherited object keys as profiles", () => {
    assert.deepEqual(resolveProfile("toString", profiles), { model: "toString", profile: null });
    assert.deepEqual(resolveProfile("constructor", {}), { model: "constructor", profile: null });
  });
});

describe("configuredModel", () => {
  const agent = { model: undefined, source: "agent default", profile: null };

  it("falls back to the agent's model", (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: undefined });
    assert.deepEqual(configuredModel(undefined), agent);
    assert.deepEqual(configuredModel(undefined, { command: "task" }), agent);
    assert.deepEqual(configuredModel("", { command: "task" }), agent);
    assert.deepEqual(configuredModel(42), agent);
  });

  it("orders --model, the environment, the command model and the default model", (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: undefined });
    setConfigValue(GLOBAL_SCOPE, "profiles.cheap", "p/cheap");
    setConfigValue(GLOBAL_SCOPE, "defaultModel", "p/default");
    setConfigValue(GLOBAL_SCOPE, "commandModels.task", "cheap");
    assert.deepEqual(configuredModel(undefined, { command: "review" }), { model: "p/default", source: "config", profile: null });
    assert.deepEqual(configuredModel(undefined, { command: "task" }), { model: "p/cheap", source: "config commandModels.task", profile: "cheap" });
    useEnv(t, { [MODEL_ENV]: "cheap" });
    assert.deepEqual(configuredModel(undefined, { command: "task" }), { model: "p/cheap", source: MODEL_ENV, profile: "cheap" });
    assert.deepEqual(configuredModel("x/explicit", { command: "task" }), { model: "x/explicit", source: "--model", profile: null });
  });

  it("ignores a command that is not routed and a null command model", (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: undefined });
    setConfigValue(GLOBAL_SCOPE, "commandModels.task", null);
    assert.deepEqual(configuredModel(undefined, { command: "task" }), agent);
    assert.deepEqual(configuredModel(undefined, { command: "constructor" }), agent);
  });

  it("uses only the gate settings for the stop review gate", (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: "p/env" });
    setConfigValue(GLOBAL_SCOPE, "defaultModel", "p/default");
    assert.deepEqual(configuredModel(undefined, { command: "gate" }), agent);
    setConfigValue(GLOBAL_SCOPE, "commandModels.gate", "p/gate-command");
    assert.deepEqual(configuredModel(undefined, { command: "gate" }), { model: "p/gate-command", source: "config commandModels.gate", profile: null });
    setConfigValue(GLOBAL_SCOPE, "gate.model", "p/gate");
    assert.deepEqual(configuredModel(undefined, { command: "gate" }), { model: "p/gate", source: "config gate.model", profile: null });
    assert.deepEqual(configuredModel("p/flag", { command: "gate" }), { model: "p/flag", source: "--model", profile: null });
  });

  it("reads the workspace's settings", (t) => {
    dataDir(t);
    useEnv(t, { [MODEL_ENV]: undefined });
    const workspace = tmpWorkspace(t);
    setConfigValue(workspace, "defaultModel", "p/local");
    assert.equal(configuredModel(undefined, { workspace }).model, "p/local");
    assert.equal(configuredModel(undefined).model, undefined);
  });
});
