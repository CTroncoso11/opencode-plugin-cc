// Copy Claude Code project rules (CLAUDE.md) into a managed block of
// AGENTS.md, so OpenCode follows the same rules.

import fs from "node:fs";
import path from "node:path";
import { isPathInside, realPathOrResolved, relativeDisplayPath } from "./fs.mjs";

export const DEFAULT_SOURCES = ["CLAUDE.md", ".claude/CLAUDE.md"];
export const DEFAULT_TARGET = "AGENTS.md";
export const BLOCK_START = "<!-- BEGIN opencode-companion sync-rules (managed: edit the source files and run sync-rules again) -->";
export const BLOCK_END = "<!-- END opencode-companion sync-rules -->";

const MAX_IMPORT_DEPTH = 5;
const IMPORT_LINE = /^@(\S+)\s*$/;
const BLOCK_PATTERN = /<!-- BEGIN opencode-companion sync-rules[^\n]*-->[\s\S]*?<!-- END opencode-companion sync-rules -->[ \t]*(\r?\n)?/;


/**
 * The text of a rules file, with `@path` import lines replaced by the
 * imported file. Imports outside the workspace, missing files and cycles
 * keep their line as written. An import of a file in `skip` (the sync
 * target) is left out: its text is already there.
 * @param {string} file - absolute path
 * @param {string} workspace
 * @param {{ skip?: string[], chain?: string[] }} [opts] - `skip` and `chain` hold real paths
 * @returns {string}
 */
export function expandRules(file, workspace, { skip = [], chain = [] } = {}) {
  const real = realPathOrResolved(file);
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let inFence = false;
  return text.split(/\r?\n/).flatMap((line) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const match = !inFence && line.match(IMPORT_LINE);
    if (!match || chain.length >= MAX_IMPORT_DEPTH) return [line];
    const imported = path.resolve(path.dirname(file), match[1]);
    if (!isPathInside(workspace, imported)) return [line];
    if (!fs.statSync(imported, { throwIfNoEntry: false })?.isFile()) return [line];
    const importedReal = realPathOrResolved(imported);
    if (skip.includes(importedReal)) return [];
    if (importedReal === real || chain.includes(importedReal)) return [line];
    return [expandRules(imported, workspace, { skip, chain: [...chain, real] }).trimEnd()];
  }).join("\n");
}

/**
 * Read the rule sources that exist. A source that is the target itself
 * (for example a CLAUDE.md symlink to AGENTS.md) is left out.
 * @param {string} workspace
 * @param {string[]} [sources] - paths relative to the workspace
 * @param {string} [target] - absolute path of the file the rules go to
 * @returns {{ source: string, text: string }[]}
 */
export function collectRules(workspace, sources = DEFAULT_SOURCES, target) {
  const skip = target ? [realPathOrResolved(target)] : [];
  return sources
    .map((source) => path.resolve(workspace, source))
    .filter((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() && !skip.includes(realPathOrResolved(file)))
    .map((file) => ({ source: relativeDisplayPath(workspace, file), text: expandRules(file, workspace, { skip }).trim() }))
    .filter(({ text }) => text);
}

/**
 * The managed block for some rule sources.
 * @param {{ source: string, text: string }[]} rules
 * @returns {string}
 */
export function renderBlock(rules) {
  const body = rules.map(({ source, text }) => `<!-- source: ${source} -->\n\n${text}`).join("\n\n");
  return `${BLOCK_START}\n\n${body}\n\n${BLOCK_END}\n`;
}

/**
 * Put `block` into `existing`: replace the managed block, or append one.
 * @param {string|null} existing - the target's text, or null when it does not exist
 * @param {string} block
 * @returns {string}
 */
export function mergeBlock(existing, block) {
  if (existing === null || existing.trim() === "") return block;
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const native = block.replace(/\n/g, eol);
  if (BLOCK_PATTERN.test(existing)) return existing.replace(BLOCK_PATTERN, () => native);
  return `${existing.replace(/\s*$/, "")}${eol}${eol}${native}`;
}

/**
 * Remove the managed block.
 * @param {string} existing
 * @returns {string}
 */
export function removeBlock(existing) {
  if (!BLOCK_PATTERN.test(existing)) return existing;
  const rest = existing.replace(BLOCK_PATTERN, "").replace(/\s*$/, "");
  return rest ? `${rest}${existing.includes("\r\n") ? "\r\n" : "\n"}` : "";
}

/**
 * @param {string} text
 * @returns {boolean}
 */
export function hasBlock(text) {
  return BLOCK_PATTERN.test(text);
}
