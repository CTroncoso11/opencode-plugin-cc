// @ts-check
// The marketplace manifest has one tracked copy, .claude-plugin/marketplace.json
// on `main`. Its plugin comes from the compiled `release` branch, so a user adds
// the marketplace without a branch name. The other copies are made from it and
// differ only in where the plugin is:
// - the release tree holds the compiled plugin, so it is "./plugins/opencode" there;
// - plugins/.claude-plugin/marketplace.json (ignored by git, written by the
//   build) loads the plugin of this checkout in place, for development.

import fs from "node:fs";
import path from "node:path";
import { isRecord } from "./version.mjs";

export const MARKETPLACE_FILE = ".claude-plugin/marketplace.json";
export const RELEASE_BRANCH = "release";
/** The plugin folder, in the repository and in the release tree. */
export const PLUGIN_PATH = "plugins/opencode";

/**
 * The manifest with the plugin at `source`, a path relative to the marketplace.
 * @param {string} text
 * @param {string} source
 * @returns {string}
 */
export function withPluginSource(text, source) {
  /** @type {unknown} */
  const manifest = JSON.parse(text);
  if (!isRecord(manifest) || !Array.isArray(manifest.plugins) || manifest.plugins.length !== 1 || !isRecord(manifest.plugins[0])) {
    throw new Error(`${MARKETPLACE_FILE} must list exactly one plugin.`);
  }
  return `${JSON.stringify({ ...manifest, plugins: [{ ...manifest.plugins[0], source }] }, null, 2)}\n`;
}

/**
 * What keeps the tracked manifest from installing the compiled plugin.
 * @param {string} text
 * @returns {string[]}
 */
export function sourceProblems(text) {
  /** @type {unknown} */
  const manifest = JSON.parse(text);
  const entries = isRecord(manifest) && Array.isArray(manifest.plugins) ? manifest.plugins : [];
  const entry = entries[0];
  const source = isRecord(entry) ? entry.source : undefined;
  if (entries.length !== 1 || !isRecord(entry) || !isRecord(source)) {
    return [`${MARKETPLACE_FILE} must list one plugin with a git-subdir source; main has no compiled files.`];
  }
  const expected = { source: "git-subdir", url: `${String(entry.repository)}.git`, path: PLUGIN_PATH, ref: RELEASE_BRANCH };
  return Object.entries(expected)
    .filter(([key, value]) => source[key] !== value)
    .map(([key, value]) => `${MARKETPLACE_FILE}: source.${key} is ${JSON.stringify(source[key])}, not ${JSON.stringify(value)}.`);
}

/**
 * Write the marketplace that loads the plugin of this checkout in place.
 * @param {string} root the repository
 * @returns {string} the folder to add as a marketplace
 */
export function writeLocalMarketplace(root) {
  const folder = path.join(root, path.dirname(PLUGIN_PATH));
  const file = path.join(folder, MARKETPLACE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, withPluginSource(fs.readFileSync(path.join(root, MARKETPLACE_FILE), "utf8"), `./${path.basename(PLUGIN_PATH)}`));
  return folder;
}
