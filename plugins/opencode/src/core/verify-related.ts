// --verify-related: run only the tests the run's changed files affect.
// `codegraph affected` first (an indexed repository), else the test runner's
// own related-tests option (jest, vitest), else the full verify command.

import fs from "node:fs";
import path from "node:path";
import { Effect, Option, Schema } from "effect";
import { fullPlan, relatedOption, withTestFiles, type RelatedPlan, type Scripts } from "./domain/related-tests.ts";
import { Codegraph } from "./services/Codegraph.ts";
import { Git } from "./services/Git.ts";

const decodePackage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})));

/** The scripts of the package.json in `cwd`; none when there is no readable one. */
export const packageScripts = (cwd: string): Effect.Effect<Scripts> =>
  Effect.sync(() => {
    try {
      return Option.match(decodePackage(fs.readFileSync(path.join(cwd, "package.json"), "utf8")), {
        onNone: (): Scripts => ({}),
        onSome: (pkg): Scripts => pkg.scripts ?? {},
      });
    } catch {
      return {};
    }
  });

export interface RelatedInput {
  /** The repository the run changed. */
  readonly directory: string;
  /** The working-tree snapshot before the run. */
  readonly since: string;
  /** The full verify command. */
  readonly command: string;
  /** Where the verify command runs. */
  readonly cwd: string;
  /** The folder with the `.codegraph/` index (the workspace of a job worktree); `directory` when unset. */
  readonly index?: string | undefined;
}

/** Choose the narrowest verify command that still covers the change. */
export const relatedPlan = ({ directory, since, command, cwd, index = directory }: RelatedInput): Effect.Effect<RelatedPlan, never, Codegraph | Git> =>
  Effect.gen(function* () {
    const changes = yield* (yield* Git).changes(directory, since);
    const changed = Option.match(changes, { onNone: (): ReadonlyArray<string> => [], onSome: (diff) => diff.files });
    if (changed.length === 0) return fullPlan(command, "no changed files found");
    const scripts = yield* packageScripts(cwd);
    const codegraph = yield* Codegraph;
    const status = yield* codegraph.status(index);
    if (Option.isSome(status.cli) && status.indexed) {
      const tests = yield* codegraph.affected(index, changed);
      if (Option.isSome(tests) && tests.value.length > 0) {
        const narrowed = withTestFiles(command, scripts, tests.value);
        if (narrowed !== null) return { command: narrowed, reason: "codegraph", detail: `${tests.value.length} test file(s) from codegraph affected` } satisfies RelatedPlan;
      }
    }
    const related = relatedOption(command, scripts, changed);
    if (related !== null) return { command: related, reason: "runner", detail: `the test runner's related tests of ${changed.length} changed file(s)` } satisfies RelatedPlan;
    return fullPlan(command, "no related-test source for this command");
  });
