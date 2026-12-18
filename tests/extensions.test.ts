import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { COMMANDS, EXTENSIONS } from "../plugins/opencode/scripts/commands/index.mjs";

const SCRIPTS = path.resolve("plugins/opencode/scripts");
const modulesIn = (folder: string): string[] =>
  fs.readdirSync(path.join(SCRIPTS, folder)).filter((name) => name.endsWith(".mjs")).sort().map((name) => `${folder}/${name}`);

test("EXTENSIONS lists every pack file: report sections first, then job hooks, each by file name", () => {
  assert.deepEqual(Object.keys(EXTENSIONS), [...modulesIn("lib/report-sections"), ...modulesIn("lib/job-hooks")].map((file) => file.slice("lib/".length)));
});

test("COMMANDS has a loader for every command module, and setup and status run in the Effect core", async () => {
  const files = modulesIn("commands").map((file) => path.basename(file, ".mjs")).filter((name) => name !== "index");
  assert.deepEqual(Object.keys(COMMANDS).filter((name) => name !== "setup" && name !== "status").sort(), files.sort());
  for (const name of ["setup", "status"]) assert.equal((await COMMANDS[name]?.())?.core, true);
});
