// Copy Claude Code project rules (CLAUDE.md) into a managed block of
// AGENTS.md, so OpenCode follows the same rules.

import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "./fs.mjs";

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
 * keep their line as written.
 * @param {string} file - absolute path
 * @param {string} workspace
 * @param {string[]} [chain] - files being expanded, for cycle detection
 * @returns {string}
 */
export function expandRules(file, workspace, chain = []) {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let inFence = false;
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const match = !inFence && line.match(IMPORT_LINE);
    if (!match || chain.length >= MAX_IMPORT_DEPTH) return line;
    const imported = path.resolve(path.dirname(file), match[1]);
    if (!isPathInside(workspace, imported) || chain.includes(imported) || imported === file) return line;
    if (!fs.statSync(imported, { throwIfNoEntry: false })?.isFile()) return line;
    return expandRules(imported, workspace, [...chain, file]).trimEnd();
  }).join("\n");
}

/**
 * Read the rule sources that exist.
 * @param {string} workspace
 * @param {string[]} [sources] - paths relative to the workspace
 * @returns {{ source: string, text: string }[]}
 */
export function collectRules(workspace, sources = DEFAULT_SOURCES) {
  return sources
    .map((source) => ({ source: source.split(path.sep).join("/"), file: path.resolve(workspace, source) }))
    .filter(({ file }) => fs.statSync(file, { throwIfNoEntry: false })?.isFile())
    .map(({ source, file }) => ({ source, text: expandRules(file, workspace).trim() }))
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
