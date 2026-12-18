import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configuredModel, getConfig, getScopeConfig, MODEL_ENV, parseConfigValue, resolveProfile, setConfigValue, settingSchema, validateConfig,
} from "../../../plugins/opencode/src/lib/config.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { updatePluginConfig } from "../../../plugins/opencode/src/lib/state.ts";
import { isolatedData, withEnv } from "./harness.ts";

const isUsage = (pattern: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === EXIT.USAGE && pattern.test(error.message);

const WS = "/work/repo";

test("defaults apply until a value is set, and a workspace overrides the global value", (t) => {
  isolatedData(t);
  assert.equal(getConfig().defaultModel, null);
  setConfigValue("global", "defaultModel", "vendor/one");
  setConfigValue("global", "limits.maxSteps", 5);
  setConfigValue(WS, "limits.maxFiles", 2);
  setConfigValue(WS, "defaultModel", "vendor/two");
  assert.equal(getConfig().defaultModel, "vendor/one");
  assert.equal(getConfig(WS).defaultModel, "vendor/two");
  assert.deepEqual({ steps: getConfig(WS).limits.maxSteps, files: getConfig(WS).limits.maxFiles }, { steps: 5, files: 2 });
  assert.deepEqual(getScopeConfig(WS), { limits: { maxFiles: 2 }, defaultModel: "vendor/two" });
  assert.deepEqual(getScopeConfig("global"), { defaultModel: "vendor/one", limits: { maxSteps: 5 } });
});

test("a hand-edited value of the wrong type reads as the default", (t) => {
  isolatedData(t);
  updatePluginConfig((config) => {
    config["notify"] = "yes";
    config["limits"] = { maxFiles: -3 };
    config["reportMode"] = "full";
  });
  const config = getConfig();
  assert.equal(config.notify, getConfig("/other").notify);
  assert.equal(typeof config.notify, "boolean");
  assert.equal(config.reportMode, "full");
});

test("setting names are checked against the schema", () => {
  assert.deepEqual(settingSchema("limits.maxFiles"), { type: "count" });
  assert.equal(settingSchema(["recipes", "my-recipe", "prompt"]).type, "string");
  assert.equal(settingSchema("profiles.fast").type, "modelId");
  for (const bad of ["", "a..b", "nope", "limits.nope", "notify.deeper", "profiles.bad name"]) assert.throws(() => settingSchema(bad), isUsage(/Invalid setting name|Unknown setting/));
  assert.throws(() => settingSchema([]), isUsage(/Invalid setting name/));
});

test("command-line text becomes a typed value", () => {
  assert.equal(parseConfigValue("defaultModel", "vendor/m"), "vendor/m");
  assert.equal(parseConfigValue("notify", "true"), true);
  assert.equal(parseConfigValue("limits.maxFiles", "12"), 12);
  assert.equal(parseConfigValue("budgets.dailyUSD", "1.5"), 1.5);
  assert.deepEqual(parseConfigValue("escalate", "a, b,,c"), ["a", "b", "c"]);
  assert.deepEqual(parseConfigValue("escalate", '["x"]'), ["x"]);
  assert.deepEqual(parseConfigValue("profiles", '{"a":"v/m"}'), { a: "v/m" });
  assert.throws(() => parseConfigValue("notify", "maybe"), isUsage(/needs a boolean value written as JSON/));
  assert.throws(() => parseConfigValue("limits", "{bad"), isUsage(/needs a object value/));
});

test("validation explains each kind of bad value", () => {
  const invalid = (settings: Record<string, unknown>, pattern: RegExp) => assert.throws(() => validateConfig(settings), isUsage(pattern));
  validateConfig({});
  validateConfig({ profiles: { fast: "v/m#high" }, defaultModel: "fast", escalate: ["fast"], commandModels: { task: null } });
  invalid({ unknown: 1 }, /only defaultModel, profiles/);
  invalid({ limits: 3 }, /expected an object/);
  invalid({ limits: { unknown: 1 } }, /only maxFiles/);
  invalid({ profiles: [] }, /an object of named entries/);
  invalid({ profiles: { "bad name": "v/m" } }, /names made of letters/);
  invalid({ profiles: { a: 5 } }, /provider\/model\[#variant\]/);
  invalid({ profiles: { a: "bad" } }, /Invalid model "bad"/);
  invalid({ escalate: "a" }, /a list/);
  invalid({ escalate: ["bad name"] }, /a name/);
  invalid({ escalate: ["missing"] }, /not a profile/);
  invalid({ escalate: [5] }, /a name/);
  invalid({ notify: "yes" }, /true or false/);
  invalid({ limits: { maxFiles: 1.5 } }, /whole number of 0 or more/);
  invalid({ limits: { timeoutMs: 2 ** 40 } }, /a whole number from 0 to/);
  invalid({ budgets: { dailyUSD: -1 } }, /an amount in USD/);
  invalid({ budgets: { dailyUSD: "1" } }, /an amount in USD/);
  invalid({ reportMode: "loud" }, /one of full, summary/);
  invalid({ protectedPaths: [""] }, /expected text/);
  invalid({ defaultModel: 5 }, /provider\/model\[#variant\] or a profile name/);
  invalid({ defaultModel: "" }, /profile name/);
  invalid({ defaultModel: "noprofile" }, /no profile "noprofile"/);
  invalid({ recipes: { r: { model: "v/m" } } }, /a "prompt" field/);
  invalid({ recipes: { r: { prompt: "p", agent: "bad name" } } }, /a name/);
  invalid({ recipes: { r: { prompt: "p" } }, constructor: 1 }, /only/);
});

test("setting and removing values validates the whole scope", (t) => {
  isolatedData(t);
  assert.throws(() => setConfigValue("global", "limits.maxFiles", -1), isUsage(/whole number/));
  assert.throws(() => setConfigValue("global", "nope", 1), isUsage(/Unknown setting/));
  assert.deepEqual(setConfigValue("global", "recipes.review.prompt", "Review it"), { recipes: { review: { prompt: "Review it" } } });
  assert.throws(() => setConfigValue("global", "recipes.review.prompt", undefined), isUsage(/"prompt" field/));
  assert.deepEqual(setConfigValue("global", "recipes.review", undefined), { recipes: {} });
  assert.deepEqual(setConfigValue("global", "limits.maxFiles", undefined), { recipes: {} });
  setConfigValue("global", "profiles.fast", "v/fast");
  setConfigValue(WS, "defaultModel", "fast");
  assert.equal(getConfig(WS).defaultModel, "fast");
});

test("a legacy global model becomes the default model on the next write", (t) => {
  isolatedData(t);
  updatePluginConfig((config) => {
    config["model"] = "legacy/model";
  });
  assert.deepEqual(setConfigValue("global", "notify", true), { notify: true, defaultModel: "legacy/model" });
});

test("profiles turn into models and anything else passes through", () => {
  const profiles = { fast: "v/fast" };
  assert.deepEqual(resolveProfile("fast", profiles), { model: "v/fast", profile: "fast" });
  assert.deepEqual(resolveProfile("v/direct", profiles), { model: "v/direct", profile: null });
  assert.deepEqual(resolveProfile("unknown", profiles), { model: "unknown", profile: null });
  assert.deepEqual(resolveProfile("fast", null), { model: "fast", profile: null });
  assert.deepEqual(resolveProfile(null, profiles), { model: undefined, profile: null });
  assert.deepEqual(resolveProfile(undefined, undefined), { model: undefined, profile: null });
  assert.deepEqual(resolveProfile("toString", profiles), { model: "toString", profile: null });
});

test("the model comes from --model, the environment, the command, the default, then the agent", (t) => {
  isolatedData(t);
  withEnv(t, { [MODEL_ENV]: undefined });
  assert.deepEqual(configuredModel(undefined), { model: undefined, source: "agent default", profile: null });
  setConfigValue("global", "profiles.fast", "v/fast");
  setConfigValue("global", "defaultModel", "v/default");
  setConfigValue("global", "commandModels.review", "fast");
  setConfigValue("global", "commandModels.gate", "v/gate-cmd");
  assert.deepEqual(configuredModel(undefined), { model: "v/default", source: "config", profile: null });
  assert.deepEqual(configuredModel(undefined, { command: "review" }), { model: "v/fast", source: "config commandModels.review", profile: "fast" });
  assert.deepEqual(configuredModel(undefined, { command: "task" }), { model: "v/default", source: "config", profile: null });
  withEnv(t, { [MODEL_ENV]: "v/env" });
  assert.deepEqual(configuredModel(undefined, { command: "review" }), { model: "v/env", source: MODEL_ENV, profile: null });
  assert.deepEqual(configuredModel("fast", { command: "review" }), { model: "v/fast", source: "--model", profile: "fast" });
  assert.equal(configuredModel("", {}).source, MODEL_ENV);
  assert.deepEqual(configuredModel(undefined, { command: "gate" }), { model: "v/gate-cmd", source: "config commandModels.gate", profile: null });
  setConfigValue("global", "gate.model", "v/gate");
  assert.deepEqual(configuredModel(undefined, { command: "gate" }), { model: "v/gate", source: "config gate.model", profile: null });
  setConfigValue("global", "gate.model", undefined);
  setConfigValue("global", "commandModels.gate", undefined);
  assert.equal(configuredModel(undefined, { command: "gate" }).source, "agent default");
});
