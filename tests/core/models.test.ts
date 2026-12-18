import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit, Option } from "effect";
import { catalog, formatPrice, models } from "../../plugins/opencode/src/core/commands/models.ts";
import { CONFIG_DEFAULTS } from "../../plugins/opencode/src/core/domain/config.ts";
import { lenientDecoder } from "../../plugins/opencode/src/core/domain/decode.ts";
import { ModelEntryFields, type ModelCatalog } from "../../plugins/opencode/src/core/domain/models.ts";
import { exitCodeOf, OpenCodeError } from "../../plugins/opencode/src/core/errors.ts";
import { field, keysOf, parseStdout } from "../support.ts";
import { makeWorld, run, WORKSPACE } from "./fakes.ts";

const CATALOG: ModelCatalog = {
  models: [
    { id: "fast", providerID: "vendor", name: "Fast", cost: [{ input: 0.1, output: 0.4, cache: { read: 0.01 } }], limit: { context: 128_000, output: 8_000 } },
    { id: "embed", providerID: "vendor", type: "embedding" },
  ],
  listed: 2,
  complete: true,
  serverDefault: "vendor/fast",
};
const config = { ...CONFIG_DEFAULTS, profiles: { quick: "vendor/fast#high" }, escalate: ["quick"] };

test("models --json lists the chat models, the profiles that use them and the routing table", async () => {
  const { layer, recorder } = makeWorld({ models: CATALOG, config });
  const out = await run(models(["--json"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.modelRequests, [{ directory: WORKSPACE, all: false }]);
  const json = parseStdout(out.stdout);
  assert.deepEqual(keysOf(json), ["workspace", "serverDefault", "profiles", "routing", "complete", "models"]);
  assert.deepEqual(field(json, "models"), [{
    model: "vendor/fast", name: "Fast", type: "chat", status: null, enabled: true, context: 128_000, output: 8_000,
    price: { input: 0.1, output: 0.4, cacheRead: 0.01, tiered: false }, variants: [], usedAs: ["server default", "profile quick"],
  }]);
  assert.deepEqual(field(json, "routing"), ["task", "review", "gate", "verify"].map((command) => ({ command, model: null, source: "agent default", profile: null })));
  assert.deepEqual(out.stderr, []);
});

test("models prints a table, the routing and a warning when the list was still changing", async () => {
  const { layer, recorder } = makeWorld({ models: { ...CATALOG, complete: false }, config });
  const out = await run(models(["--all"]), layer);
  assert.equal(out.value, 0);
  assert.deepEqual(recorder.modelRequests, [{ directory: WORKSPACE, all: true }]);
  const text = out.stdout.join("\n");
  assert.match(text, /^## OpenCode Models\n\n- Server default: vendor\/fast\n- Shown: 2 models of every type\n/);
  assert.match(text, /\| vendor\/embed \| embed \| embedding \| \? \| \? \| \? \| - \| - \|/);
  assert.match(text, /\| vendor\/fast \| Fast \| chat \| 128K \| 8K \| \$0\.1 \/ \$0\.4 \/ \$0\.01 \| - \| server default, profile quick \|\n\n### Model routing/);
  assert.match(text, /- quick = vendor\/fast#high\n\nEscalate list: quick$/);
  assert.deepEqual(out.stderr, ["opencode-companion models: The model list was still changing; it may be incomplete. Run the command again."]);
});

test("models fails when the server lists no models", async () => {
  const { layer } = makeWorld({ models: { models: [], listed: 0, complete: false, serverDefault: null } });
  const out = await run(models(["--search", "x"]), layer);
  assert.equal(out.value, 1);
  assert.match(out.stdout.join("\n"), /No models match\./);
  assert.match(out.stderr.join("\n"), /OpenCode listed no models/);
});

test("models counts the listed models that did not decode, and lists the others", async () => {
  const { layer } = makeWorld({ models: { ...CATALOG, models: [], listed: 1 } });
  const out = await run(models([]), layer);
  assert.equal(out.value, 0);
  assert.match(out.stdout.join("\n"), /No models match\./);
  assert.deepEqual(out.stderr, ["opencode-companion models: 1 listed model could not be read and is not shown."]);
});

test("a listed model keeps the fields that decode, and a price with no input or output is free", () => {
  const decode = lenientDecoder(ModelEntryFields);
  const entry = Option.getOrThrow(decode({ id: "m", providerID: "p", name: 7, cost: [{ output: 0, cache: { read: 0 } }], extra: true }));
  assert.deepEqual(entry, { id: "m", providerID: "p", cost: [{ output: 0, cache: { read: 0 } }], extra: true });
  const [row] = catalog([entry]);
  assert.equal(row?.name, "m");
  assert.equal(formatPrice(row?.price ?? null), "free");
  assert.equal(formatPrice({ input: undefined, output: 2, cacheRead: null, tiered: true }), "? / $2 / ? (tiered)");
  assert.ok(Option.isNone(decode({ id: "m" })));
});

test("models fails with the OpenCode error when the service cannot be reached", async () => {
  const { layer } = makeWorld({});
  const out = await run(Effect.exit(models([])), layer);
  assert.ok(Exit.isFailure(out.value));
  const failure = Exit.findErrorOption(out.value);
  assert.ok(failure._tag === "Some" && failure.value instanceof OpenCodeError);
  assert.equal(exitCodeOf(failure.value), 1);
});
