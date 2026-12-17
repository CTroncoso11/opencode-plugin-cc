// Copy the project's Claude Code rules (CLAUDE.md) into a managed block of
// AGENTS.md, so OpenCode follows the same rules. Text outside the block is kept.

import fs from "node:fs";
import path from "node:path";

import { EXIT, CompanionError, usageError } from "../lib/errors.mjs";
import { commandContext } from "../lib/cli.mjs";
import { isPathInside, realPathOrResolved, relativeDisplayPath } from "../lib/fs.mjs";
import {
  DEFAULT_SOURCES, DEFAULT_TARGET, collectRules, hasBlock, mergeBlock, removeBlock, renderBlock,
} from "../lib/rules-sync.mjs";

export const schema = {
  valueOptions: ["target"],
  booleanOptions: ["check", "dry-run", "remove", "json"],
  listOptions: ["source"],
};

export async function run(argv) {
  const { options, workspace } = await commandContext(argv, schema);
  if (options.check && options.remove) throw usageError("Use either --check or --remove, not both.");
  const inWorkspace = (relative, flag) => {
    const absolute = path.resolve(workspace, relative);
    if (!isPathInside(workspace, absolute)) throw usageError(`${flag} ${relative} is outside the workspace ${workspace}.`);
    return absolute;
  };
  const targetName = String(options.target ?? DEFAULT_TARGET);
  const target = inWorkspace(targetName, "--target");
  const sources = options.source ?? DEFAULT_SOURCES;
  for (const source of options.source ?? []) {
    if (realPathOrResolved(inWorkspace(source, "--source")) === realPathOrResolved(target)) {
      throw usageError(`--source ${source} is the target file.`);
    }
  }

  const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
  let next;
  let rules = [];
  if (options.remove) {
    next = existing === null ? null : removeBlock(existing);
  } else {
    rules = collectRules(workspace, sources, target);
    if (rules.length === 0) {
      throw new CompanionError(`No rules found: none of ${sources.join(", ")} exists in ${workspace} with text, apart from the target ${targetName}.`, EXIT.NOT_FOUND);
    }
    next = mergeBlock(existing, renderBlock(rules));
  }

  const changed = next !== existing;
  const outcome = options.remove
    ? (existing !== null && hasBlock(existing) ? "removed" : "no-block")
    : !changed ? "unchanged" : existing === null ? "created" : hasBlock(existing) ? "updated" : "added";
  const write = changed && !options.check && !options["dry-run"] && next !== null;
  if (write) {
    if (next === "") fs.rmSync(target);
    else fs.writeFileSync(target, next, "utf8");
  }

  const result = {
    target: relativeDisplayPath(workspace, target),
    sources: rules.map((rule) => rule.source),
    outcome,
    written: write,
    upToDate: !changed,
  };
  if (options.json) {
    console.log(JSON.stringify(result));
  } else if (options["dry-run"]) {
    console.log(next ?? "");
  } else {
    console.log(describe(result, !!options.check));
  }
  return options.check && changed ? EXIT.FAILED : EXIT.OK;
}

/**
 * @param {{ target: string, sources: string[], outcome: string }} result
 * @param {boolean} check
 * @returns {string}
 */
function describe({ target, sources, outcome }, check) {
  const from = sources.length > 0 ? ` from ${sources.join(", ")}` : "";
  if (check) return outcome === "unchanged" ? `${target} is up to date${from}.` : `${target} is out of date${from}; run sync-rules to update it.`;
  switch (outcome) {
    case "created": return `Created ${target} with the rules${from}.`;
    case "added": return `Added the managed rules block${from} to the end of ${target}.`;
    case "updated": return `Updated the managed rules block in ${target}${from}.`;
    case "removed": return `Removed the managed rules block from ${target}.`;
    case "no-block": return `${target} has no managed rules block.`;
    default: return `${target} is already up to date${from}.`;
  }
}
