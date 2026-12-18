import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { COMMANDS } from "../plugins/opencode/src/lib/commands.ts";
import { EXTENSIONS } from "../plugins/opencode/src/lib/extensions.ts";

const PLUGIN = path.resolve("plugins/opencode");
const CORE_COMMANDS = [
  "setup", "status", "task", "task-worker", "task-resume-candidate", "cancel", "cost", "config", "models", "result", "wait-and-result", "run", "review",
  "heal", "doctor", "prune", "apply", "discard", "undo", "approve", "fanout", "best-of", "queue",
  "followup", "statusline", "sync-rules", "answer",
];

/** Files with `extension` in a folder, by file name; none when the folder does not exist. */
const filesIn = (folder: string, extension: string): string[] => {
  const dir = path.join(PLUGIN, folder);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(extension)).sort() : [];
};

/** The packs of one folder: JavaScript in scripts/lib, TypeScript in src/lib, by file name; the shim of a migrated pack is left out. */
const packsIn = (folder: string): string[] => {
  const migrated = filesIn(`src/lib/${folder}`, ".ts");
  const names = new Set(migrated.map((name) => path.parse(name).name));
  return [...filesIn(`scripts/lib/${folder}`, ".mjs").filter((name) => !names.has(path.parse(name).name)), ...migrated]
    .sort((a, b) => path.parse(a).name.localeCompare(path.parse(b).name) || a.localeCompare(b))
    .map((name) => `${folder}/${name}`);
};

test("EXTENSIONS lists every pack file, JavaScript and TypeScript: report sections first, then job hooks, each by file name", () => {
  assert.deepEqual(Object.keys(EXTENSIONS), [...packsIn("report-sections"), ...packsIn("job-hooks")]);
});

test("COMMANDS has a loader for every command module, and the ported commands run in the Effect core", async () => {
  const files = filesIn("scripts/commands", ".mjs").map((file) => path.basename(file, ".mjs")).filter((name) => name !== "index");
  assert.deepEqual(Object.keys(COMMANDS).sort(), [...new Set([...files, ...CORE_COMMANDS])].sort());
  for (const name of CORE_COMMANDS) assert.equal((await COMMANDS[name]?.())?.core, true, name);
});
