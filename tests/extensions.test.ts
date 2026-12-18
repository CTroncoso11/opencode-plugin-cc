import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { COMMANDS } from "../plugins/opencode/src/lib/commands.ts";
import { EXTENSIONS } from "../plugins/opencode/src/lib/extensions.ts";

const PLUGIN = path.resolve("plugins/opencode");
const PACK_FOLDERS = ["report-sections", "job-hooks"] as const;
const CORE_COMMANDS = ["setup", "status", "task", "task-worker", "task-resume-candidate", "cancel", "followup", "statusline", "sync-rules"];

/** Files with `extension` in a folder, by file name; none when the folder does not exist. */
const filesIn = (folder: string, extension: string): string[] => {
  const dir = path.join(PLUGIN, folder);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(extension)).sort() : [];
};

const shimsIn = (folder: string): string[] => {
  const migrated = new Set(filesIn(`src/lib/${folder}`, ".ts").map((name) => path.parse(name).name));
  return filesIn(`scripts/lib/${folder}`, ".mjs").filter((name) => migrated.has(path.parse(name).name));
};

/**
 * The packs of one folder: JavaScript in scripts/lib, TypeScript in src/lib, by file name. A JavaScript
 * file with a TypeScript twin is the shim a migrated pack leaves at its old path; the pack loads once, as TypeScript.
 */
const packsIn = (folder: string): string[] => {
  const shims = new Set(shimsIn(folder));
  return [...filesIn(`scripts/lib/${folder}`, ".mjs").filter((name) => !shims.has(name)), ...filesIn(`src/lib/${folder}`, ".ts")]
    .sort((a, b) => path.parse(a).name.localeCompare(path.parse(b).name) || a.localeCompare(b))
    .map((name) => `${folder}/${name}`);
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("a JavaScript pack with a TypeScript twin only imports or re-exports the twin", () => {
  for (const folder of PACK_FOLDERS) {
    for (const name of shimsIn(folder)) {
      const twin = escapeRegExp(`/src/lib/${folder}/${path.parse(name).name}.ts`);
      const statement = new RegExp(`^(import|export)\\b[^;]*["'][./]*${twin}["'];?$`);
      const lines = fs.readFileSync(path.join(PLUGIN, "scripts/lib", folder, name), "utf8").split(/\r?\n/).map((line) => line.trim())
        .filter((line) => line !== "" && line !== "// @ts-check");
      assert.ok(lines.length > 0 && lines.every((line) => statement.test(line)), `scripts/lib/${folder}/${name} is not a shim of its TypeScript twin`);
    }
  }
});

test("EXTENSIONS lists every pack file, JavaScript and TypeScript: report sections first, then job hooks, each by file name", () => {
  assert.deepEqual(Object.keys(EXTENSIONS), PACK_FOLDERS.flatMap(packsIn));
});

test("COMMANDS has a loader for every command module, and the ported commands run in the Effect core", async () => {
  const files = filesIn("scripts/commands", ".mjs").map((file) => path.basename(file, ".mjs")).filter((name) => name !== "index");
  assert.deepEqual(Object.keys(COMMANDS).sort(), [...new Set([...files, ...CORE_COMMANDS])].sort());
  for (const name of CORE_COMMANDS) assert.equal((await COMMANDS[name]?.())?.core, true, name);
});
