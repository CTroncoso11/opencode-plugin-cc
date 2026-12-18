import { Console, Effect, Layer } from "effect";
import { EXIT, type ExitCode } from "../../lib/errors.ts";
import { commandInput } from "../cli.ts";
import { nonTestPaths } from "../domain/tdd.ts";
import { greenPrompt, redPrompt } from "../domain/flow-prompts.ts";
import { TddOptions } from "../domain/flow-flags.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { countOption, limitFlags, promptText } from "../flow-options.ts";
import { runTask } from "../flow-task.ts";
import { loadPacks } from "../legacy.ts";
import { FlowHost, FlowHostLive } from "../services/FlowHost.ts";
import { WorkspaceOnGit, type Workspace } from "../services/Workspace.ts";

const DEFAULT_RETRIES = 2;

export interface TddReport {
  readonly ok: boolean;
  readonly phase: "red" | "green" | "done";
  readonly jobId: string | null;
  readonly applied: boolean;
  readonly message: string;
}

const describe = (report: TddReport): string =>
  [
    `TDD ${report.ok ? "passed" : `failed in the ${report.phase} phase`}: ${report.message}`,
    report.jobId && !report.applied ? `The changes are in the worktree of ${report.jobId}: apply ${report.jobId} or discard ${report.jobId}.` : null,
  ].filter(Boolean).join("\n");

/** Red: OpenCode writes only tests and they must fail. Green: it writes the code in the same session and they must pass. */
export const tdd = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, Workspace | FlowHost> =>
  Effect.gen(function* () {
    yield* loadPacks;
    const { options, positional, workspace } = yield* commandInput(argv, TddOptions);
    const goal = yield* promptText(options, positional, "task text");
    const verify = options.verify;
    if (!verify?.trim()) return yield* new UsageError({ message: 'tdd needs --verify "<test command>": it must fail before the code and pass after it.' });
    const retries = yield* countOption("verify-retries", options["verify-retries"], DEFAULT_RETRIES);
    const host = yield* FlowHost;
    const limits = limitFlags(options);

    const finish = (report: TddReport) =>
      Console.log(options.json ? JSON.stringify(report, null, 2) : describe(report)).pipe(Effect.as(report.ok ? EXIT.OK : EXIT.FAILED));

    const red = yield* runTask({
      cwd: workspace, prompt: redPrompt(goal, undefined), agent: "build", model: options["test-model"] ?? options.model, title: options.title ?? "tdd red",
      flags: ["--isolate", ...limits],
    });
    const redFailed = (message: string) => finish({ ok: false, phase: "red", jobId: red.jobId, applied: false, message });
    if (!red.ok) return yield* redFailed(`the test-writing job failed (exit ${red.exitCode})`);
    const written = yield* host.change(workspace, red.jobId);
    if (!written?.patch) return yield* redFailed("OpenCode wrote no tests");
    const production = nonTestPaths(written.patch);
    if (production.length > 0) return yield* redFailed(`the red phase changed files that are not tests: ${production.join(", ")}`);
    const before = yield* host.verify(verify, written.path);
    if (before.passed) return yield* redFailed("the tests pass before any code exists, so they do not test the new behavior");

    const green = yield* runTask({
      cwd: workspace, prompt: greenPrompt(goal, before.output), agent: "build", model: options.model, title: options.title ?? "tdd green",
      flags: ["--resume-job", red.jobId, "--verify", verify, "--verify-retries", String(retries), ...limits],
    });
    const greenFailed = (message: string) => finish({ ok: false, phase: "green", jobId: green.jobId, applied: false, message });
    if (!green.ok) return yield* greenFailed(`the code job failed (exit ${green.exitCode})`);
    const after = yield* host.verify(verify, written.path);
    if (!after.passed) return yield* greenFailed("the tests still fail after the code");

    if (!options.apply) return yield* finish({ ok: true, phase: "done", jobId: green.jobId, applied: false, message: "tests failed first and pass now" });
    const applied = yield* host.run("apply", [green.jobId], { cwd: workspace });
    const ok = applied.exitCode === EXIT.OK;
    return yield* finish({
      ok, phase: ok ? "done" : "green", jobId: green.jobId, applied: ok,
      message: ok ? "tests failed first and pass now; applied" : `apply failed: ${(applied.stderr || applied.stdout).trim().split("\n").at(-1) ?? ""}`,
    });
  });

export const layer = Layer.mergeAll(FlowHostLive, WorkspaceOnGit);
