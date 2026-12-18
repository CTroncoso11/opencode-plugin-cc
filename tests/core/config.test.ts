import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { config, envRows } from "../../plugins/opencode/src/core/commands/config.ts";
import { CONFIG_DEFAULTS, GLOBAL_SCOPE } from "../../plugins/opencode/src/core/domain/config.ts";
import { exitCodeOf, UsageError, type CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import { field } from "../support.ts";
import { makeWorld, run, WORKSPACE } from "./fakes.ts";

const parse = (stdout: ReadonlyArray<string>): unknown => JSON.parse(stdout.join("\n"));

const usageFailure = async (argv: ReadonlyArray<string>, pattern: RegExp) => {
  const { layer, recorder } = makeWorld();
  const out = await run(Effect.exit(config(argv)), layer);
  assert.ok(Exit.isFailure(out.value));
  const failure = Exit.findErrorOption(out.value);
  assert.ok(failure._tag === "Some" && failure.value instanceof UsageError, String(failure));
  assert.match(failure.value.message, pattern);
  assert.equal(exitCodeOf(failure.value), 3);
  assert.deepEqual(recorder.settingWrites, []);
};

test("config takes one change at a time and a known scope", async () => {
  await usageFailure(["--set-model", "a/b", "--unset-model"], /either --set-model or --unset-model/);
  await usageFailure(["--set", "notify=true", "--unset", "notify"], /Use one of --set, --unset at a time/);
  await usageFailure(["--scope", "team"], /Unsupported --scope "team"/);
  await usageFailure(["--set", "notify"], /--set needs <setting>=<value>/);
});

test("config --json prints every section in a fixed order", async () => {
  const { layer } = makeWorld({
    serverUrl: "http://127.0.0.1:4096",
    serverRunning: Effect.succeed(true),
    modelChoices: { "": { model: "vendor/fast", source: "config", profile: null } },
    scopes: { [GLOBAL_SCOPE]: { notify: true } },
  });
  const out = await run(config(["--json"]), layer);
  assert.equal(out.value, 0);
  const json = parse(out.stdout);
  assert.deepEqual(Object.keys(json as object), ["env", "workspace", "stateRoot", "defaultModel", "permissions", "server", "settings", "routing", "overrides"]);
  assert.deepEqual(field(json, "defaultModel"), { value: "vendor/fast", source: "config" });
  assert.deepEqual(field(json, "server"), { url: "http://127.0.0.1:4096", reachable: true });
  assert.deepEqual(field(json, "overrides"), { global: { notify: true }, workspace: {} });
  assert.deepEqual(field(json, "settings"), CONFIG_DEFAULTS);
});

test("config --set-model checks a profile's model in the scope's profiles, then saves the profile name", async () => {
  const { layer, recorder } = makeWorld({
    config: { ...CONFIG_DEFAULTS, profiles: { fast: "vendor/fast" } },
    checkModel: () => Effect.succeed(true),
  });
  const out = await run(config(["--set-model", "fast", "--scope", "workspace"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.checkedModels, ["vendor/fast"]);
  assert.deepEqual(recorder.settingWrites, [{ scope: WORKSPACE, keyPath: "defaultModel", value: "fast" }]);
  assert.deepEqual(out.stderr, []);
  assert.match(out.stdout.join("\n"), /^## OpenCode Companion Config\n\n- Workspace: \/work\/repo\n/);
});

test("config saves a model it cannot check, with a warning, and rejects an unknown one", async () => {
  const unchecked = makeWorld();
  const saved = await run(config(["--set", "gate.model=vendor/new"]), unchecked.layer);
  assert.equal(saved.value, 0);
  assert.deepEqual(unchecked.recorder.settingWrites, [{ scope: GLOBAL_SCOPE, keyPath: "gate.model", value: "vendor/new" }]);
  assert.deepEqual(saved.stderr, ['opencode-companion config: could not read the OpenCode model list; "vendor/new" is saved without a check.']);

  const unknown = makeWorld({ checkModel: (model) => Effect.fail<CompanionFailure>(new UsageError({ message: `Unknown model "${model}".` })) });
  const rejected = await run(Effect.exit(config(["--set", "profiles.x=vendor/missing"])), unknown.layer);
  assert.ok(Exit.isFailure(rejected.value));
  assert.deepEqual(unknown.recorder.settingWrites, []);
});

test("config lists the environment, redacting the server password", () => {
  const rows = envRows({ OPENCODE_SERVER_PASSWORD: "secret", OPENCODE_PLUGIN_MODEL: "" });
  assert.deepEqual(rows.find((row) => row.name === "OPENCODE_SERVER_PASSWORD"), {
    name: "OPENCODE_SERVER_PASSWORD", value: "(redacted)", source: "env", description: "HTTP Basic auth password",
  });
  assert.deepEqual(rows.find((row) => row.name === "OPENCODE_PLUGIN_MODEL")?.source, "env");
  assert.deepEqual(rows.find((row) => row.name === "OPENCODE_SERVER_USERNAME")?.value, "opencode");
});
