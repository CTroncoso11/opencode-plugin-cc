import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Cause, Effect, Exit, Option } from "effect";
import { catalog, formatPrice, formatTokens, models } from "../../../plugins/opencode/src/core/commands/models.ts";
import { config, envRows } from "../../../plugins/opencode/src/core/commands/config.ts";
import { CONFIG_DEFAULTS, type ModelChoice } from "../../../plugins/opencode/src/core/domain/config.ts";
import type { ModelCatalog, ModelEntry } from "../../../plugins/opencode/src/core/domain/models.ts";
import { exitCodeOf, OpenCodeError, UsageError, type CompanionFailure } from "../../../plugins/opencode/src/core/errors.ts";
import { routingTableLines, type RoutingRow } from "../../../plugins/opencode/src/core/model-routing-table.ts";
import { EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { field, parseStdout, records } from "../../support.ts";
import { makeWorld, run, WORKSPACE } from "../../core/fakes.ts";

const entry = (fields: Partial<ModelEntry> & Pick<ModelEntry, "id">): ModelEntry => ({ providerID: "vendor", ...fields });

const MODELS: ModelEntry[] = [
  entry({ id: "zeta", name: "Zeta Pro", cost: [{ input: 3, output: 15, cache: { read: 0.3 } }, { tier: { size: 200_000 }, input: 6, output: 30 }], variants: [{ id: "high" }, { id: "low" }], limit: { context: 1_000_000, output: 64_000 } }),
  entry({ id: "alpha", cost: [{ input: 0, output: 0 }] }),
  entry({ id: "old", status: "deprecated", name: "Old" }),
  entry({ id: "off", enabled: false }),
  entry({ id: "emb", type: "embedding" }),
  entry({ id: "beta", providerID: "acme", name: "Beta" }),
];

const failureOf = (exit: Exit.Exit<number, CompanionFailure>): CompanionFailure => {
  assert.ok(Exit.isFailure(exit));
  const failure = Cause.findErrorOption(exit.cause);
  assert.ok(Option.isSome(failure));
  return failure.value;
};

describe("catalog", () => {
  const names = (rows: ReadonlyArray<{ readonly model: string }>) => rows.map((row) => row.model);

  it("lists enabled, current chat models sorted by provider and id", () => {
    assert.deepEqual(names(catalog(MODELS)), ["acme/beta", "vendor/alpha", "vendor/zeta"]);
  });

  it("lists every model with all", () => {
    assert.equal(catalog(MODELS, { all: true }).length, MODELS.length);
  });

  it("filters by provider and by search over the id and the name, ignoring case", () => {
    assert.deepEqual(names(catalog(MODELS, { provider: "acme" })), ["acme/beta"]);
    assert.deepEqual(names(catalog(MODELS, { search: "PRO" })), ["vendor/zeta"]);
    assert.deepEqual(names(catalog(MODELS, { search: "vendor/al" })), ["vendor/alpha"]);
    assert.deepEqual(names(catalog(MODELS, { provider: "acme", search: "zeta" })), []);
    assert.deepEqual(names(catalog(MODELS, { search: "" })), ["acme/beta", "vendor/alpha", "vendor/zeta"]);
  });

  it("marks the server default and the profiles that use a model, ignoring variants", () => {
    const rows = catalog(MODELS, {
      profiles: { fast: "vendor/alpha", deep: "vendor/zeta#high", other: "vendor/zeta", none: "x/y" },
      serverDefault: "vendor/zeta",
    });
    assert.deepEqual(rows.find((row) => row.model === "vendor/zeta")?.usedAs, ["server default", "profile deep", "profile other"]);
    assert.deepEqual(rows.find((row) => row.model === "vendor/alpha")?.usedAs, ["profile fast"]);
    assert.deepEqual(rows.find((row) => row.model === "acme/beta")?.usedAs, []);
  });

  it("fills a row with its details and defaults", () => {
    const rows = catalog(MODELS);
    assert.deepEqual(rows.find((row) => row.model === "vendor/zeta"), {
      model: "vendor/zeta", name: "Zeta Pro", type: "chat", status: null, enabled: true, context: 1_000_000, output: 64_000,
      price: { input: 3, output: 15, cacheRead: 0.3, tiered: true }, variants: ["high", "low"], usedAs: [],
    });
    const plain = rows.find((row) => row.model === "acme/beta");
    assert.equal(plain?.price, null);
    assert.equal(plain?.context, null);
    assert.equal(plain?.output, null);
    assert.deepEqual(plain?.variants, []);
    assert.equal(rows.find((row) => row.model === "vendor/alpha")?.name, "alpha");
  });

  it("takes the first tier as the base price when every tier has a threshold", () => {
    const [row] = catalog([entry({ id: "t", cost: [{ tier: 1, input: 9, output: 9 }, { tier: 2, input: 1, output: 1 }] })]);
    assert.deepEqual(row?.price, { input: 9, output: 9, cacheRead: null, tiered: true });
  });

  it("is empty for no models", () => {
    assert.deepEqual(catalog([]), []);
  });
});

describe("formatTokens and formatPrice", () => {
  it("shortens token counts", () => {
    assert.equal(formatTokens(null), "?");
    assert.equal(formatTokens(Number.NaN), "?");
    assert.equal(formatTokens(Number.POSITIVE_INFINITY), "?");
    assert.equal(formatTokens(0), "0");
    assert.equal(formatTokens(999), "999");
    assert.equal(formatTokens(1_000), "1K");
    assert.equal(formatTokens(128_000), "128K");
    assert.equal(formatTokens(1_499), "1K");
    assert.equal(formatTokens(999_499), "999K");
    assert.equal(formatTokens(999_500), "1M", "rounding to thousands must not print 1000K");
    assert.equal(formatTokens(999_999), "1M");
    assert.equal(formatTokens(1_000_000), "1M");
    assert.equal(formatTokens(1_250_000), "1.3M");
    assert.equal(formatTokens(2_000_000), "2M");
  });

  it("prints prices per million tokens", () => {
    assert.equal(formatPrice(null), "?");
    assert.equal(formatPrice({ input: 0, output: 0, cacheRead: null, tiered: false }), "free");
    assert.equal(formatPrice({ input: undefined, output: undefined, cacheRead: 1, tiered: false }), "free");
    assert.equal(formatPrice({ input: 3, output: 15, cacheRead: 0.3, tiered: false }), "$3 / $15 / $0.3");
    assert.equal(formatPrice({ input: 3, output: 15, cacheRead: null, tiered: true }), "$3 / $15 / ? (tiered)");
    assert.equal(formatPrice({ input: 1 / 3, output: undefined, cacheRead: 0.00001, tiered: false }), "$0.3333 / ? / $0");
  });
});

describe("models command", () => {
  const listed = (fields: Partial<ModelCatalog> = {}): ModelCatalog => ({ models: MODELS, listed: MODELS.length, complete: true, serverDefault: null, ...fields });

  it("prints a table without the type column for chat models", async () => {
    const { layer } = makeWorld({ models: listed() });
    const out = await run(models([]), layer);
    assert.equal(out.value, EXIT.OK);
    const text = out.stdout.join("\n");
    assert.match(text, /- Server default: \(unknown\)\n- Shown: 3 enabled chat models \(--all for every model\)/);
    assert.match(text, /\| Model \| Name \| Context \| Max output \| Price \| Variants \| Used as \|\n\| --- \| --- \| --- \| --- \| --- \| --- \| --- \|\n/);
    assert.match(text, /\| vendor\/zeta \| Zeta Pro \| 1M \| 64K \| \$3 \/ \$15 \/ \$0\.3 \(tiered\) \| high, low \| - \|/);
    assert.match(text, /\| vendor\/alpha \| alpha \| \? \| \? \| free \| - \| - \|/);
    assert.deepEqual(out.stderr, []);
  });

  it("adds the type column and marks disabled and deprecated models with --all", async () => {
    const { layer } = makeWorld({ models: listed() });
    const text = (await run(models(["--all"]), layer)).stdout.join("\n");
    assert.match(text, /\| Model \| Name \| Type \| Context/);
    assert.match(text, /\| vendor\/off \| off \| chat, disabled \|/);
    assert.match(text, /\| vendor\/old \| Old \| chat, deprecated \|/);
    assert.match(text, /\| vendor\/emb \| emb \| embedding \|/);
  });

  it("filters with --provider and --search", async () => {
    const { layer } = makeWorld({ models: listed() });
    const byProvider = parseStdout((await run(models(["--json", "--provider", "acme"]), layer)).stdout);
    assert.deepEqual(records(field(byProvider, "models")).map((row) => row["model"]), ["acme/beta"]);
    const none = await run(models(["--search", "nothing-matches"]), layer);
    assert.equal(none.value, EXIT.OK);
    assert.match(none.stdout.join("\n"), /No models match\./);
  });

  it("warns, but succeeds, when the list is incomplete", async () => {
    const { layer } = makeWorld({ models: listed({ complete: false }) });
    const out = await run(models(["--json"]), layer);
    assert.equal(out.value, EXIT.OK);
    assert.equal(field(parseStdout(out.stdout), "complete"), false);
    assert.deepEqual(out.stderr, ["opencode-companion models: The model list was still changing; it may be incomplete. Run the command again."]);
  });

  it("names how many listed models could not be read, in the singular and the plural", async () => {
    const one = await run(models([]), makeWorld({ models: listed({ listed: MODELS.length + 1 }) }).layer);
    assert.deepEqual(one.stderr, ["opencode-companion models: 1 listed model could not be read and is not shown."]);
    const two = await run(models([]), makeWorld({ models: listed({ listed: MODELS.length + 2 }) }).layer);
    assert.deepEqual(two.stderr, ["opencode-companion models: 2 listed models could not be read and are not shown."]);
    assert.equal(two.value, EXIT.OK);
  });

  it("exits 1 when the server lists nothing, in text and in JSON", async () => {
    const empty: ModelCatalog = { models: [], listed: 0, complete: true, serverDefault: null };
    for (const argv of [[], ["--json"]]) {
      const out = await run(models(argv), makeWorld({ models: empty }).layer);
      assert.equal(out.value, EXIT.FAILED);
      assert.match(out.stderr.join("\n"), /OpenCode listed no models\. Check the providers with \/opencode:setup/);
    }
  });

  it("fails with the server's error when the models cannot be read", async () => {
    const out = await run(Effect.exit(models([])), makeWorld().layer);
    const failure = failureOf(out.value);
    assert.ok(failure instanceof OpenCodeError);
    assert.equal(exitCodeOf(failure), EXIT.FAILED);
    assert.equal(out.stdout.length, 0);
  });

  it("fails with a usage error for an unknown workspace", async () => {
    const out = await run(Effect.exit(models(["--cwd", "/work/missing"])), makeWorld({ models: listed() }).layer);
    assert.equal(exitCodeOf(failureOf(out.value)), EXIT.USAGE);
  });

  it("asks the server for every model only with --all", async () => {
    const { layer, recorder } = makeWorld({ models: listed() });
    await run(models([]), layer);
    await run(models(["--all"]), layer);
    assert.deepEqual(recorder.modelRequests.map((request) => request.all), [false, true]);
  });

  it("shows the routing of every command, with its profile", async () => {
    const modelChoices: Record<string, ModelChoice> = { task: { model: "vendor/zeta#high", source: "config commandModels.task", profile: "deep" } };
    const { layer } = makeWorld({ models: listed(), config: { ...CONFIG_DEFAULTS, profiles: { deep: "vendor/zeta#high" }, escalate: ["deep"] }, modelChoices });
    const text = (await run(models([]), layer)).stdout.join("\n");
    assert.match(text, /- task: vendor\/zeta#high \[profile deep, config commandModels\.task\]\n- review: \(agent default\) \[agent default\]/);
    assert.match(text, /Profiles:\n- deep = vendor\/zeta#high\n\nEscalate list: deep$/);
    assert.match(text, /\| vendor\/zeta \| Zeta Pro \| 1M \| 64K \| .* \| profile deep \|/);
  });
});

describe("routingTableLines", () => {
  const rows: RoutingRow[] = [{ command: "task", model: null, source: "agent default", profile: null }];

  it("explains how to add the first profile", () => {
    assert.deepEqual(routingTableLines({ profiles: {}, escalate: [] }, rows), [
      "### Model routing", "", "- task: (agent default) [agent default]", "", "Profiles:",
      "- (none) Add one with: config --set profiles.<name>=<provider/model>", "", "Escalate list: (none)",
    ]);
  });

  it("chains the escalate list with arrows", () => {
    const lines = routingTableLines({ profiles: { a: "p/a", b: "p/b" }, escalate: ["a", "b"] }, []);
    assert.equal(lines.at(-1), "Escalate list: a -> b");
    assert.ok(lines.includes("- a = p/a"));
  });
});

describe("config command", () => {
  const usageFailure = async (argv: ReadonlyArray<string>, pattern: RegExp) => {
    const { layer, recorder } = makeWorld();
    const out = await run(Effect.exit(config(argv)), layer);
    const failure = failureOf(out.value);
    assert.ok(failure instanceof UsageError);
    assert.equal(exitCodeOf(failure), EXIT.USAGE);
    assert.match(failure.message, pattern);
    assert.deepEqual(recorder.settingWrites, []);
    assert.deepEqual(recorder.checkedModels, []);
  };

  it("rejects combinations of changes before saving anything", async () => {
    await usageFailure(["--set-model", "a/b", "--unset-model"], /Use either --set-model or --unset-model, not both/);
    await usageFailure(["--set-model", "a/b", "--set", "notify=true"], /Use one of --set-model, --set at a time/);
    await usageFailure(["--unset-model", "--unset", "notify"], /Use one of --unset-model, --unset at a time/);
    await usageFailure(["--set", "a=1", "--unset", "a"], /Use one of --set, --unset at a time/);
    await usageFailure(["--scope", "everywhere"], /Unsupported --scope "everywhere"\. Use global or workspace\./);
    await usageFailure(["--set", "=5"], /--set needs <setting>=<value>/);
    await usageFailure(["--set", "novalue"], /--set needs <setting>=<value>/);
  });

  it("checks the model before it saves and does not save a model that fails the check", async () => {
    const { layer, recorder } = makeWorld({ checkModel: () => Effect.fail<CompanionFailure>(new UsageError({ message: "Unknown model" })) });
    const out = await run(Effect.exit(config(["--set-model", "vendor/ghost"])), layer);
    assert.equal(exitCodeOf(failureOf(out.value)), EXIT.USAGE);
    assert.deepEqual(recorder.checkedModels, ["vendor/ghost"]);
    assert.deepEqual(recorder.settingWrites, []);
  });

  it("rejects a malformed model before asking the server", async () => {
    const { layer, recorder } = makeWorld();
    const out = await run(Effect.exit(config(["--set-model", "vendor/"])), layer);
    assert.equal(exitCodeOf(failureOf(out.value)), EXIT.USAGE);
    assert.deepEqual(recorder.checkedModels, []);
  });

  it("does not check settings that are not models, or a bare name that is not a profile", async () => {
    const { layer, recorder } = makeWorld();
    assert.equal((await run(config(["--set", "escalate=a,b"]), layer)).value, EXIT.OK);
    assert.equal((await run(config(["--set", "defaultModel=ghost"]), layer)).value, EXIT.OK);
    assert.deepEqual(recorder.checkedModels, []);
    assert.deepEqual(recorder.settingWrites.map((write) => write.keyPath), ["escalate", "defaultModel"]);
    assert.deepEqual(recorder.settingWrites[0]?.value, ["a", "b"]);
  });

  it("checks a model map entry and a command model", async () => {
    const { layer, recorder } = makeWorld({ checkModel: () => Effect.succeed(true) });
    await run(config(["--set", "profiles.fast=vendor/fast#low"]), layer);
    await run(config(["--set", "commandModels.review=vendor/rev"]), layer);
    assert.deepEqual(recorder.checkedModels, ["vendor/fast#low", "vendor/rev"]);
  });

  it("does not check a null command model", async () => {
    const { layer, recorder } = makeWorld({ checkModel: () => Effect.succeed(true) });
    assert.equal((await run(config(["--set", "commandModels.review=null"]), layer)).value, EXIT.OK);
    assert.deepEqual(recorder.checkedModels, []);
  });

  it("fails with a usage error when the setting or value is wrong, whatever the scope", async () => {
    for (const argv of [["--set", "nope=1"], ["--set", "budgets.dailyUSD=lots"]]) {
      const out = await run(Effect.exit(config(argv)), makeWorld().layer);
      assert.equal(exitCodeOf(failureOf(out.value)), EXIT.USAGE, argv.join(" "));
    }
  });

  it("passes a failure of the settings store on", async () => {
    const { layer } = makeWorld({ setSetting: () => Effect.fail(new UsageError({ message: "Invalid value for config.notify" })) });
    const out = await run(Effect.exit(config(["--set", "notify=true"])), layer);
    assert.match(failureOf(out.value).message, /Invalid value for config\.notify/);
  });

  it("writes in the workspace scope and prints what the scope holds", async () => {
    const { layer, recorder } = makeWorld({ scopes: { [WORKSPACE]: { notify: true } } });
    const out = await run(config(["--set", "notify=true", "--scope", "workspace"]), layer);
    assert.deepEqual(recorder.settingWrites, [{ scope: WORKSPACE, keyPath: "notify", value: true }]);
    assert.match(out.stdout.join("\n"), /### Workspace settings\n\n- notify = true$/);
  });

  it("reports an unreachable server, an undiscovered URL and the env table in JSON", async () => {
    const { layer } = makeWorld();
    const json = parseStdout((await run(config(["--json"]), layer)).stdout);
    assert.deepEqual(field(json, "server"), { url: "(not discovered)", reachable: false });
    assert.deepEqual(field(json, "defaultModel"), { value: null, source: "agent default" });
    assert.equal(records(field(json, "env")).length, 8);
    assert.equal(field(json, "permissions"), "session-scoped; global config unchanged");
    const text = (await run(config([]), makeWorld().layer)).stdout.join("\n");
    assert.match(text, /- Server: \(not discovered\) \(unreachable\)/);
    assert.match(text, /- Default model: \(agent default\) \[agent default\]/);
  });

  it("prints the routing of the default model with its source", async () => {
    const { layer } = makeWorld({ modelChoices: { "": { model: "vendor/zeta", source: "config", profile: null } }, serverUrl: "http://127.0.0.1:1", serverRunning: Effect.succeed(true) });
    const text = (await run(config([]), layer)).stdout.join("\n");
    assert.match(text, /- Default model: vendor\/zeta \[config\]/);
    assert.match(text, /- Server: http:\/\/127\.0\.0\.1:1 \(reachable\)/);
  });
});

describe("envRows", () => {
  it("falls back to the defaults and marks the source", () => {
    const rows = envRows({});
    assert.ok(rows.every((row) => row.source === "default"));
    assert.equal(rows.find((row) => row.name === "OPENCODE_PROMPT_TIMEOUT_MS")?.value, "14400000");
  });

  it("does not redact an unset or empty password", () => {
    assert.equal(envRows({}).find((row) => row.name === "OPENCODE_SERVER_PASSWORD")?.value, "(unset)");
    const empty = envRows({ OPENCODE_SERVER_PASSWORD: "" }).find((row) => row.name === "OPENCODE_SERVER_PASSWORD");
    assert.deepEqual([empty?.value, empty?.source], ["", "env"]);
  });

  it("shows other variables as set, and never the password", () => {
    const rows = envRows({ OPENCODE_SERVER_URL: "http://x", OPENCODE_SERVER_PASSWORD: "hunter2" });
    assert.equal(rows.find((row) => row.name === "OPENCODE_SERVER_URL")?.value, "http://x");
    assert.ok(!JSON.stringify(rows).includes("hunter2"));
  });
});
