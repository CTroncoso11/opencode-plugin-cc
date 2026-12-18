import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SKILLS = fileURLToPath(new URL("../plugins/opencode/skills", import.meta.url));

const BUDGET_BYTES: Readonly<Record<string, number>> = {
  "opencode-runtime": 10_240,
  "opencode-result-handling": 7_168,
};

const skillText = (name: string): string => fs.readFileSync(path.join(SKILLS, name, "SKILL.md"), "utf8");

const referenceFiles = (name: string): string[] => {
  const dir = path.join(SKILLS, name, "reference");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

describe("skill size budgets", () => {
  for (const [name, budget] of Object.entries(BUDGET_BYTES)) {
    it(`${name} stays within ${budget} bytes`, () => {
      const size = Buffer.byteLength(skillText(name), "utf8");
      assert.ok(size <= budget, `${name}/SKILL.md takes ${size} bytes, over the budget of ${budget}`);
    });

    it(`${name} names every reference file and each one exists`, () => {
      const text = skillText(name);
      const files = referenceFiles(name);
      assert.ok(files.length > 0, `${name} has no reference files`);
      for (const file of files) assert.ok(text.includes(`reference/${file}`) || text.includes(`\`${file}\``), `${name}/SKILL.md does not name ${file}`);
      for (const [, file] of text.matchAll(/reference\/([\w.-]+\.md)/g)) assert.ok(files.includes(file ?? ""), `${name}/SKILL.md names a missing reference/${file}`);
    });
  }
});
