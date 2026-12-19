import { Clock, Effect } from "effect";
import type { OptionSchema } from "../../lib/args.ts";
import type { ExitCode } from "../../lib/errors.ts";
import { blockingWait } from "../../lib/task-launch.ts";
import { startApproval, layer as approvalLayer } from "../approval.ts";
import { ApproveOptions } from "../domain/flags.ts";
import { UsageError, type CompanionFailure } from "../errors.ts";
import { extendedCommandInput, legacy, loadPacks } from "../legacy.ts";
import type { Settings } from "../services/Settings.ts";
import type { StateStore } from "../services/StateStore.ts";
import type { LaunchServices } from "../task-launch.ts";

/** The options of approve before the packs extend them (--verify, --verify-retries). */
export const APPROVE_SCHEMA: OptionSchema = {
  valueOptions: ["model", "prompt-file", "max-wait"],
  booleanOptions: ["background", "wait"],
};

export const approve = (argv: ReadonlyArray<string>): Effect.Effect<ExitCode, CompanionFailure, StateStore | Settings | LaunchServices> =>
  Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* loadPacks;
    const { raw: options, positional, workspace } = yield* extendedCommandInput(argv, ApproveOptions, APPROVE_SCHEMA, "approve");
    const wait = yield* legacy(() => blockingWait(options, startedAt));
    const [ref, ...noteWords] = positional;
    if (!ref) return yield* new UsageError({ message: "approve needs the ID of a --plan-first task." });
    return yield* startApproval({ workspace, ref, options, noteWords, wait });
  });

export const layer = approvalLayer;
