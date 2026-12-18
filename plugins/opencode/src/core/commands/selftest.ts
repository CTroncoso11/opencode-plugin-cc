import { Console, Effect, Layer } from "effect";
import { EXIT } from "../../lib/errors.ts";
import { entryArgs } from "../../lib/plugin-paths.ts";
import { commandInput } from "../cli.ts";
import {
  fail, HOOK_INPUTS, hookCheck, mcpCheck, MCP_REQUESTS, pass, renderSelftest, setupCheck, skip, TASK_PROMPT, type SelftestCheck,
} from "../domain/selftest.ts";
import { SelftestOptions } from "../domain/ux-flags.ts";
import { Process, ProcessLive } from "../services/Process.ts";
import { StateStore, StateStoreWithLock } from "../services/StateStore.ts";
import { WorkspaceOnGit } from "../services/Workspace.ts";

const COMPANION = "opencode-companion.mjs";
const MCP_SERVER = "mcp-server.mjs";
const DEFAULT_MAX_WAIT_SECONDS = "180";

export const selftest = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { options, workspace } = yield* commandInput(argv, SelftestOptions);
    const processes = yield* Process;
    const state = yield* StateStore;
    const exec = (entry: string, args: ReadonlyArray<string>, input?: string) =>
      processes.run(process.execPath, entryArgs(entry, args), { cwd: workspace, input });
    const companion = (args: ReadonlyArray<string>) => exec(COMPANION, [...args, "--cwd", workspace]);
    const hook = (name: string, entry: string, args: ReadonlyArray<string>, input: string) =>
      exec(entry, args, input).pipe(Effect.map((result) => hookCheck(name, result)));

    const checks: SelftestCheck[] = [];
    const setup = yield* companion(["setup", "--json"]);
    checks.push(setup.exitCode === 0 ? setupCheck(setup.stdout) : fail("setup", setup.stderr || `exit ${setup.exitCode}`));
    const ready = checks[0]?.status === "PASS";

    if (options["skip-task"] === true) {
      checks.push(skip("task", "--skip-task"));
    } else if (!ready) {
      checks.push(skip("task", "setup failed"));
    } else {
      const model = options.model === undefined ? [] : ["--model", options.model];
      const task = yield* companion(["task", "--wait", "--max-wait", options["max-wait"] ?? DEFAULT_MAX_WAIT_SECONDS, "--name", "selftest", ...model, TASK_PROMPT]);
      checks.push(task.exitCode === 0 ? pass("task", "a tiny task finished") : fail("task", `exit ${task.exitCode}: ${task.stderr || task.stdout}`));
    }

    const mcp = yield* exec(MCP_SERVER, [], MCP_REQUESTS);
    checks.push(mcp.exitCode === 0 ? mcpCheck(mcp.stdout) : fail("mcp-server", mcp.stderr || `exit ${mcp.exitCode}`));

    checks.push(yield* hook("hook-session-end", "session-lifecycle-hook.mjs", ["SessionEnd"], HOOK_INPUTS.lifecycle(workspace)));
    checks.push(yield* hook("hook-cross-review", "cross-review-hook.mjs", ["PostToolUse"], HOOK_INPUTS.crossReview(workspace)));
    const gateOn = (yield* state.load(workspace)).config.reviewGate === true;
    checks.push(gateOn
      ? skip("hook-stop-gate", "the review gate is on; the hook would start a review")
      : yield* hook("hook-stop-gate", "stop-review-gate-hook.mjs", [], HOOK_INPUTS.stopGate(workspace)));

    const failed = checks.some((check) => check.status === "FAIL");
    yield* Console.log(options.json ? JSON.stringify({ ok: !failed, checks }) : renderSelftest(checks));
    return failed ? EXIT.FAILED : EXIT.OK;
  });

export const layer = Layer.mergeAll(ProcessLive, StateStoreWithLock, WorkspaceOnGit);
