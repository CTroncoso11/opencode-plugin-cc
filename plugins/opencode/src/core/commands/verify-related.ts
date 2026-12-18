// `verify-related --since <tree> --cwd <repo> [--index <dir>] -- <verify command>`:
// the command --verify-related puts in place of a task's --verify command. It
// runs after the task, so it sees the files the task changed.

import path from "node:path";
import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { runVerifyCommand } from "../../lib/verify.ts";
import { commandInput } from "../cli.ts";
import { defineOptions, Value } from "../domain/options.ts";
import { UsageError } from "../errors.ts";
import { CodegraphLive } from "../services/Codegraph.ts";
import { GitLive } from "../services/Git.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";
import { relatedPlan } from "../verify-related.ts";

export const VerifyRelatedOptions = defineOptions({ since: Value, index: Value });

export const verifyRelated = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, positional, workspace } = yield* commandInput(argv, VerifyRelatedOptions);
    const command = positional.join(" ").trim();
    if (!command || !options.since) return yield* new UsageError({ message: "verify-related needs --since <tree> and the verify command after --." });
    const cwd = process.cwd();
    const plan = yield* relatedPlan({ directory: workspace, since: options.since, command, cwd, index: options.index && path.resolve(options.index) });
    yield* Console.error(`[verify-related] ${plan.reason === "full" ? `full verify (${plan.detail})` : plan.detail}: ${plan.command}`);
    const run = yield* Effect.promise(() => runVerifyCommand(plan.command, { cwd }));
    if (run.output) yield* Console.log(run.output);
    return run.passed ? EXIT.OK : EXIT.FAILED;
  });

export const layer = Layer.mergeAll(CodegraphLive, GitLive, WorkspaceOnGit);
