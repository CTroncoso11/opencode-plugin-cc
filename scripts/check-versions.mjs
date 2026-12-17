// Check that every manifest and lockfile carries the same plugin version and,
// when a release tag is given, that the tag is v<version>.
//
// Usage: node scripts/check-versions.mjs [tag]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");

/** @type {ReadonlyArray<readonly [file: string, keys: ReadonlyArray<string | number>]>} */
const VERSION_FIELDS = [
  ["plugins/opencode/.claude-plugin/plugin.json", ["version"]],
  [".claude-plugin/marketplace.json", ["version"]],
  [".claude-plugin/marketplace.json", ["plugins", 0, "version"]],
  ["package.json", ["version"]],
  ["package-lock.json", ["version"]],
  ["package-lock.json", ["packages", "", "version"]],
  ["package-lock.json", ["packages", "plugins/opencode", "version"]],
  ["plugins/opencode/package.json", ["version"]],
  ["plugins/opencode/package-lock.json", ["version"]],
  ["plugins/opencode/package-lock.json", ["packages", "", "version"]],
];

/**
 * @param {unknown} value
 * @param {ReadonlyArray<string | number>} keys
 * @returns {unknown}
 */
function at(value, keys) {
  return keys.reduce((node, key) => (typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined), value);
}

/**
 * The version in each field, labeled `<file>:<key path>`.
 * @param {string} [root]
 * @returns {Array<{ field: string, version: unknown }>}
 */
export function readVersions(root = ROOT) {
  return VERSION_FIELDS.map(([file, keys]) => {
    /** @type {unknown} */
    const json = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    return { field: `${file}:${keys.join(".")}`, version: at(json, keys) };
  });
}

/**
 * The problems found, one line each; empty when the versions agree.
 * @param {string} [tag]
 * @returns {string[]}
 */
export function versionProblems(tag) {
  const versions = readVersions();
  const expected = versions[0]?.version;
  const problems = versions
    .filter(({ version }) => typeof version !== "string" || version !== expected)
    .map(({ field, version }) => `${field} is ${JSON.stringify(version)}, expected ${JSON.stringify(expected)}.`);
  if (tag !== undefined && tag !== `v${String(expected)}`) problems.push(`Tag ${tag} does not match version ${String(expected)}.`);
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = versionProblems(process.argv[2]);
  for (const problem of problems) console.error(problem);
  process.exitCode = problems.length > 0 ? 1 : 0;
}
