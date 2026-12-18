// Copy the project's Claude Code rules (CLAUDE.md) into a managed block of
// AGENTS.md, so OpenCode follows the same rules. Text outside the block is kept.

import fs from "node:fs";
import path from "node:path";
import { Console, Effect } from "effect";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { isPathInside, realPathOrResolved, relativeDisplayPath } from "../../lib/fs.ts";
import {
  DEFAULT_SOURCES, DEFAULT_TARGET, collectRules, hasBlock, mergeBlock, removeBlock, renderBlock, type RuleSource,
} from "../../lib/rules-sync.ts";
import { commandInput } from "../cli.ts";
import { SyncRulesOptions, type SyncRulesFlags } from "../domain/flags.ts";
import { NotFoundError, UsageError, type CompanionFailure } from "../errors.ts";
import { legacy } from "../legacy.ts";
import { WorkspaceOnGit, type Workspace } from "../services/Workspace.ts";

export type SyncOutcome = "created" | "added" | "updated" | "unchanged" | "removed" | "no-block";

export interface SyncResult {
  readonly target: string;
  readonly sources: ReadonlyArray<string>;
  readonly outcome: SyncOutcome;
  readonly written: boolean;
  readonly upToDate: boolean;
}

/** What a sync or a removal does to the target's text (null: the target does not exist). */
export function planSync(existing: string | null, rules: ReadonlyArray<RuleSource> | null): { readonly next: string | null; readonly outcome: SyncOutcome } {
  if (rules === null) {
    return {
      next: existing === null ? null : removeBlock(existing),
      outcome: existing !== null && hasBlock(existing) ? "removed" : "no-block",
    };
  }
  const next = mergeBlock(existing, renderBlock(rules));
  const outcome = next === existing ? "unchanged" : existing === null ? "created" : hasBlock(existing) ? "updated" : "added";
  return { next, outcome };
}

export function describeSync({ target, sources, outcome }: Pick<SyncResult, "target" | "sources" | "outcome">, check: boolean): string {
  const from = sources.length > 0 ? ` from ${sources.join(", ")}` : "";
  if (check) return outcome === "unchanged" ? `${target} is up to date${from}.` : `${target} is out of date${from}; run sync-rules to update it.`;
  switch (outcome) {
    case "created": return `Created ${target} with the rules${from}.`;
    case "added": return `Added the managed rules block${from} to the end of ${target}.`;
    case "updated": return `Updated the managed rules block in ${target}${from}.`;
    case "removed": return `Removed the managed rules block from ${target}.`;
    case "no-block": return `${target} has no managed rules block.`;
    case "unchanged": return `${target} is already up to date${from}.`;
  }
}

const inWorkspace = (workspace: string, relative: string, flag: string) => {
  const absolute = path.resolve(workspace, relative);
  return isPathInside(workspace, absolute)
    ? Effect.succeed(absolute)
    : Effect.fail(new UsageError({ message: `${flag} ${relative} is outside the workspace ${workspace}.` }));
};

/** The target's absolute path, after checking it and every --source. */
const checkedTarget = (workspace: string, options: SyncRulesFlags) =>
  Effect.gen(function* () {
    if (options.check && options.remove) return yield* new UsageError({ message: "Use either --check or --remove, not both." });
    const target = yield* inWorkspace(workspace, options.target ?? DEFAULT_TARGET, "--target");
    for (const source of options.source ?? []) {
      const file = yield* inWorkspace(workspace, source, "--source");
      if (realPathOrResolved(file) === realPathOrResolved(target)) {
        return yield* new UsageError({ message: `--source ${source} is the target file.` });
      }
    }
    return target;
  });

const readRules = (workspace: string, sources: ReadonlyArray<string>, target: string, targetName: string) =>
  Effect.gen(function* () {
    const rules = yield* legacy(() => collectRules(workspace, sources, target));
    if (rules.length > 0) return rules;
    return yield* new NotFoundError({
      message: `No rules found: none of ${sources.join(", ")} exists in ${workspace} with text, apart from the target ${targetName}.`,
    });
  });

export const syncRules = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Workspace> =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, SyncRulesOptions);
    const target = yield* checkedTarget(workspace, options);
    const sources = options.source ?? DEFAULT_SOURCES;
    const existing = yield* legacy(() => (fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null));
    const rules = options.remove ? null : yield* readRules(workspace, sources, target, options.target ?? DEFAULT_TARGET);
    const { next, outcome } = planSync(existing, rules);

    const changed = next !== existing;
    const write = changed && !options.check && !options["dry-run"] && next !== null;
    if (write) {
      yield* legacy(() => {
        if (next === "") fs.rmSync(target);
        else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, next, "utf8");
        }
      });
    }

    const result: SyncResult = {
      target: relativeDisplayPath(workspace, target),
      sources: rules?.map((rule) => rule.source) ?? [],
      outcome,
      written: write,
      upToDate: !changed,
    };
    if (options.json) yield* Console.log(JSON.stringify(result));
    else if (options["dry-run"]) yield* Console.log(next ?? "");
    else yield* Console.log(describeSync(result, options.check === true));
    return options.check && changed ? EXIT.FAILED : EXIT.OK;
  });

export const layer = WorkspaceOnGit;
