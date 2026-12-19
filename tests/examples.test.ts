import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Effect, Schema } from "effect";
import { parseFlow } from "../plugins/opencode/src/core/domain/flow.ts";
import { Recipe } from "../plugins/opencode/src/core/domain/config.ts";

const EXAMPLES = path.resolve("docs/examples");
const guide = fs.readFileSync(path.join(EXAMPLES, "README.md"), "utf8");
const examples = (folder: string): Array<[string, string]> =>
  fs.readdirSync(path.join(EXAMPLES, folder)).map((name) => [name, fs.readFileSync(path.join(EXAMPLES, folder, name), "utf8")]);

for (const [name, text] of examples("flows")) {
  test(`example flow ${name} is valid, in the guide, and names no model`, async () => {
    const flow = await Effect.runPromise(parseFlow(text));
    assert.equal(`${flow.name}.yml`, name);
    assert.ok(guide.includes(`(flows/${name}) | ${flow.steps.map((step) => step.step).join(", ")} |`));
    assert.deepEqual([flow.model, ...flow.steps.map((step) => step.model)].filter(Boolean), []);
  });
}

for (const [name, text] of examples("recipes")) {
  test(`example recipe ${name} is valid, in the guide, and names no model`, () => {
    const recipe = Schema.decodeUnknownSync(Recipe, { onExcessProperty: "error" })(JSON.parse(text));
    assert.ok(recipe.prompt.includes("{{task}}"));
    assert.ok(guide.includes(`(recipes/${name}) | \`${recipe.agent}\``));
    assert.equal(recipe.model, undefined);
  });
}
