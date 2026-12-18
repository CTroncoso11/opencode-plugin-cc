// Copy Claude Code project rules (CLAUDE.md) into a managed block of
// AGENTS.md, so OpenCode follows the same rules.

import fs from "node:fs";
import path from "node:path";
import { isPathInside, realPathOrResolved, relativeDisplayPath } from "./fs.ts";

export const DEFAULT_SOURCES: ReadonlyArray<string> = ["CLAUDE.md", ".claude/CLAUDE.md"];
export const DEFAULT_TARGET = "AGENTS.md";
export const BLOCK_START = "<!-- BEGIN opencode-companion sync-rules (managed: edit the source files and run sync-rules again) -->";
export const BLOCK_END = "<!-- END opencode-companion sync-rules -->";

const MAX_IMPORT_DEPTH = 5;
const IMPORT_LINE = /^@(\S+)\s*$/;
const BLOCK_PATTERN = /<!-- BEGIN opencode-companion sync-rules[^\n]*-->[\s\S]*?<!-- END opencode-companion sync-rules -->[ \t]*(\r?\n)?/;

export interface RuleSource {
  readonly source: string;
  readonly text: string;
}

export interface ExpandOptions {
  /** Real paths of files whose imports are left out (the sync target). */
  readonly skip?: ReadonlyArray<string>;
  /** Real paths of the files that import this one. */
  readonly chain?: ReadonlyArray<string>;
}

const isFile = (file: string): boolean => fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;

const lineEnd = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");

/**
 * The text of a rules file (an absolute path), with `@path` import lines
 * replaced by the imported file. Imports outside the workspace, missing files
 * and cycles keep their line as written. An import of a file in `skip` (the
 * sync target) is left out: its text is already there.
 */
export function expandRules(file: string, workspace: string, { skip = [], chain = [] }: ExpandOptions = {}): string {
  const real = realPathOrResolved(file);
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let inFence = false;
  return text.split(/\r?\n/).flatMap((line) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const target = inFence ? undefined : IMPORT_LINE.exec(line)?.[1];
    if (target === undefined || chain.length >= MAX_IMPORT_DEPTH) return [line];
    const imported = path.resolve(path.dirname(file), target);
    if (!isPathInside(workspace, imported) || !isFile(imported)) return [line];
    const importedReal = realPathOrResolved(imported);
    if (skip.includes(importedReal)) return [];
    if (importedReal === real || chain.includes(importedReal)) return [line];
    return [expandRules(imported, workspace, { skip, chain: [...chain, real] }).trimEnd()];
  }).join("\n");
}

/**
 * Read the rule sources (paths relative to the workspace) that exist. A
 * source that is the target itself (an absolute path; for example a
 * CLAUDE.md symlink to AGENTS.md) is left out.
 */
export function collectRules(workspace: string, sources: ReadonlyArray<string> = DEFAULT_SOURCES, target?: string): RuleSource[] {
  const skip = target ? [realPathOrResolved(target)] : [];
  return sources
    .map((source) => path.resolve(workspace, source))
    .filter((file) => isFile(file) && !skip.includes(realPathOrResolved(file)))
    .map((file) => ({ source: relativeDisplayPath(workspace, file), text: expandRules(file, workspace, { skip }).trim() }))
    .filter(({ text }) => text);
}

/** The managed block for some rule sources. */
export function renderBlock(rules: ReadonlyArray<RuleSource>): string {
  const body = rules.map(({ source, text }) => `<!-- source: ${source} -->\n\n${text}`).join("\n\n");
  return `${BLOCK_START}\n\n${body}\n\n${BLOCK_END}\n`;
}

/** Put `block` into `existing` (null when the target does not exist): replace the managed block, or append one. */
export function mergeBlock(existing: string | null, block: string): string {
  if (existing === null || existing.trim() === "") return block;
  const eol = lineEnd(existing);
  const native = block.replace(/\n/g, eol);
  if (BLOCK_PATTERN.test(existing)) return existing.replace(BLOCK_PATTERN, () => native);
  return `${existing.replace(/\s*$/, "")}${eol}${eol}${native}`;
}

/** Remove the managed block. */
export function removeBlock(existing: string): string {
  if (!BLOCK_PATTERN.test(existing)) return existing;
  const rest = existing.replace(BLOCK_PATTERN, "").replace(/\s*$/, "");
  return rest ? `${rest}${lineEnd(existing)}` : "";
}

export function hasBlock(text: string): boolean {
  return BLOCK_PATTERN.test(text);
}
