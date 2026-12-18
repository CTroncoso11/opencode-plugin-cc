import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CORE_COMMANDS } from "../plugins/opencode/src/core/main.ts";
import { COMMANDS } from "../plugins/opencode/src/lib/commands.ts";
import { EXTENSIONS } from "../plugins/opencode/src/lib/extensions.ts";

const SRC = path.resolve("plugins/opencode/src");

/** The `.ts` files of a folder under src/, by file name. */
const filesIn = (folder: string): string[] => fs.readdirSync(path.join(SRC, folder)).filter((name) => name.endsWith(".ts")).sort();

const packsIn = (folder: string): string[] => filesIn(`lib/${folder}`).map((name) => `${folder}/${name}`);

test("EXTENSIONS lists every pack file: report sections first, then job hooks, each by file name", () => {
  assert.deepEqual(Object.keys(EXTENSIONS), [...packsIn("report-sections"), ...packsIn("job-hooks")]);
});

test("COMMANDS lists every Effect core subcommand once, and each has its module", () => {
  assert.deepEqual([...COMMANDS].sort(), Object.keys(CORE_COMMANDS).sort());
  assert.equal(new Set(COMMANDS).size, COMMANDS.length);
  const modules = new Set(filesIn("core/commands").map((name) => path.basename(name, ".ts")));
  for (const name of COMMANDS) assert.ok(modules.has(name), name);
});
