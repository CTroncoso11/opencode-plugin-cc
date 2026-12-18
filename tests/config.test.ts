import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTmpDir, cleanupTmpDir, setupTestEnv } from "./helpers.mjs";
import { loadPluginConfig, updatePluginConfig } from "../plugins/opencode/src/lib/state.ts";
import {
  getConfig, getScopeConfig, setConfigValue, parseConfigValue, configuredModel, CONFIG_DEFAULTS, GLOBAL_SCOPE, MODEL_ENV,
} from "../plugins/opencode/src/lib/config.ts";
import { cli, serveV2 } from "./v2-fixture.mjs";
import { jsonField, usageError } from "./support.ts";

let tmpDir = "";
let savedData: string | undefined;
const workspace = "/test/config-workspace";

beforeEach(() => {
  tmpDir = createTmpDir();
  setupTestEnv(tmpDir);
  savedData = process.env["OPENCODE_COMPANION_DATA"];
  delete process.env["OPENCODE_COMPANION_DATA"];
  delete process.env[MODEL_ENV];
});

afterEach(() => {
  if (savedData !== undefined) process.env["OPENCODE_COMPANION_DATA"] = savedData;
  cleanupTmpDir(tmpDir);
});

describe("config", () => {
  it("returns the defaults when nothing is stored", () => {
    assert.deepEqual(getConfig(workspace), CONFIG_DEFAULTS);
    assert.equal(getConfig(workspace).gate.skipUnchanged, true);
    assert.equal(getConfig(workspace).reportMode, "full");
  });

  it("merges global values with workspace overrides key by key", () => {
    setConfigValue(GLOBAL_SCOPE, "budgets", { dailyUSD: 5, perJobUSD: 1 });
    setConfigValue(GLOBAL_SCOPE, "profiles.fast", "vendor/fast");
    setConfigValue(workspace, "budgets.perJobUSD", 0.25);
    setConfigValue(workspace, "profiles.deep", "vendor/deep#high");
    const config = getConfig(workspace);
    assert.deepEqual(config.budgets, { dailyUSD: 5, perJobUSD: 0.25 });
    assert.deepEqual(config.profiles, { fast: "vendor/fast", deep: "vendor/deep#high" });
    assert.deepEqual(getConfig("/other").budgets, { dailyUSD: 5, perJobUSD: 1 });
    assert.deepEqual(getScopeConfig(workspace), { budgets: { perJobUSD: 0.25 }, profiles: { deep: "vendor/deep#high" } });
  });

  it("unsets a value and leaves the rest", () => {
    setConfigValue(GLOBAL_SCOPE, "limits", { maxFiles: 10, maxLines: 400 });
    setConfigValue(GLOBAL_SCOPE, "limits.maxFiles", undefined);
    assert.deepEqual(getScopeConfig(GLOBAL_SCOPE), { limits: { maxLines: 400 } });
    setConfigValue(GLOBAL_SCOPE, "gate.model", undefined);
    assert.deepEqual(getScopeConfig(GLOBAL_SCOPE), { limits: { maxLines: 400 } });
  });

  it("rejects unknown settings and values of the wrong type without writing", () => {
    const invalid: ReadonlyArray<readonly [string, unknown, RegExp]> = [
      ["nope", 1, /Unknown setting "nope"/],
      ["limits.maxSize", 1, /Unknown setting "limits.maxSize"/],
      ["limits.maxFiles", -1, /whole number/],
      ["budgets.dailyUSD", "5", /amount in USD/],
      ["reportMode", "short", /one of full, summary/],
      ["notify", "yes", /true or false/],
      ["profiles.fast", "no-slash", /Invalid model "no-slash"/],
      ["defaultModel", "missing-profile", /no profile "missing-profile"/],
      ["escalate", ["ghost"], /not a profile/],
      ["recipes.fix", { model: "vendor/m" }, /a "prompt" field/],
      ["protectedPaths", "secrets/**", /a list/],
    ];
    for (const [key, value, pattern] of invalid) {
      assert.throws(() => setConfigValue(GLOBAL_SCOPE, key, value), usageError(pattern), key);
    }
    assert.deepEqual(loadPluginConfig(), {});
  });

  it("accepts profile names wherever a model is expected", () => {
    setConfigValue(GLOBAL_SCOPE, "profiles", { fast: "vendor/fast", deep: "vendor/deep" });
    setConfigValue(GLOBAL_SCOPE, "defaultModel", "fast");
    setConfigValue(GLOBAL_SCOPE, "escalate", ["fast", "deep"]);
    setConfigValue(GLOBAL_SCOPE, "commandModels.review", "deep");
    setConfigValue(GLOBAL_SCOPE, "recipes.fix", { prompt: "Fix it", model: "deep", agent: "build" });
    assert.deepEqual(configuredModel(undefined, { workspace }), { model: "vendor/fast", profile: "fast", source: "config" });
    assert.deepEqual(configuredModel(undefined, { workspace, command: "review" }),
      { model: "vendor/deep", profile: "deep", source: "config commandModels.review" });
    assert.deepEqual(configuredModel("deep", { workspace }), { model: "vendor/deep", profile: "deep", source: "--model" });
    assert.deepEqual(configuredModel("other/model", { workspace }), { model: "other/model", profile: null, source: "--model" });
    process.env[MODEL_ENV] = "env/model";
    assert.equal(configuredModel(undefined, { workspace, command: "review" }).source, MODEL_ENV);
  });

  it("reads and migrates the 2.x model key", () => {
    updatePluginConfig((config) => {
      config.model = "saved/model";
    });
    assert.equal(getConfig(workspace).defaultModel, "saved/model");
    setConfigValue(GLOBAL_SCOPE, "notify", true);
    assert.deepEqual(loadPluginConfig(), { defaultModel: "saved/model", notify: true });
  });

  it("parses command-line text by the setting's type", () => {
    assert.equal(parseConfigValue("budgets.dailyUSD", "2.5"), 2.5);
    assert.equal(parseConfigValue("notify", "true"), true);
    assert.equal(parseConfigValue("defaultModel", "vendor/m"), "vendor/m");
    assert.deepEqual(parseConfigValue("protectedPaths", "secrets/**, .env"), ["secrets/**", ".env"]);
    assert.deepEqual(parseConfigValue("protectedPaths", '["a","b"]'), ["a", "b"]);
    assert.deepEqual(parseConfigValue("recipes.fix", '{"prompt":"p"}'), { prompt: "p" });
    assert.throws(() => parseConfigValue("limits.maxFiles", "ten"), /JSON/);
  });
});

describe("config subcommand", () => {
  it("sets, shows and unsets settings in either scope", async (t) => {
    const { baseUrl } = await serveV2(t);
    const run = cli(t, baseUrl, { OPENCODE_PLUGIN_MODEL: "" });
    const set = await run("config", "--set", "budgets.dailyUSD=3", "--json");
    assert.equal(set.exitCode, 0, set.stderr);
    assert.deepEqual(jsonField(set.stdout, "settings", "budgets"), { dailyUSD: 3 });

    assert.equal((await run("config", "--set", "profiles.fast=vendor/requested")).exitCode, 0);
    const local = await run("config", "--scope", "workspace", "--set-model", "fast", "--json");
    assert.equal(local.exitCode, 0, local.stderr);
    assert.deepEqual(jsonField(local.stdout, "defaultModel"), { value: "vendor/requested", source: "config" });
    assert.deepEqual(jsonField(local.stdout, "overrides", "workspace"), { defaultModel: "fast" });
    assert.match((await run("task", "Hello")).stdout, /- \*\*Model\*\*: vendor\/requested/);

    const text = await run("config");
    assert.match(text.stdout, /### Global settings\n\n- budgets = \{"dailyUSD":3\}/);
    assert.match(text.stdout, /### Workspace settings\n\n- defaultModel = "fast"/);

    assert.equal((await run("config", "--unset", "budgets")).exitCode, 0);
    assert.equal(jsonField((await run("config", "--json")).stdout, "settings", "budgets", "dailyUSD"), undefined);

    const bad = await run("config", "--set", "limits.maxFiles=-2");
    assert.equal(bad.exitCode, 3);
    assert.match(bad.stderr, /whole number/);
    assert.equal((await run("config", "--set", "notify")).exitCode, 3);
    assert.equal((await run("config", "--scope", "team", "--json")).exitCode, 3);
    assert.equal((await run("config", "--set", "notify=true", "--unset", "notify")).exitCode, 3);
  });
});
