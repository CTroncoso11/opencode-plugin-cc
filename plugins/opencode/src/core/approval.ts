// Approve a --plan-first plan and start its build job: for `approve` and for
// `task --resume-job <plan> --approve`. The build inherits the plan's flags,
// model and worktree; the approval's own options override them.

import { Effect, Layer } from "effect";
import { readPrompt, type ParsedOptions } from "../lib/args.ts";
import { requireJob } from "../lib/cli.ts";
import type { ExitCode } from "../lib/errors.ts";
import { readJob, type StoredJob } from "../lib/job-control.ts";
import { stringField } from "../lib/json.ts";
import { approvalBlocker, approvalFlags, approvedBy, DEFAULT_APPROVAL_NOTE, type PlanJob } from "../lib/plan-first.ts";
import { generateJobId, type StateData } from "../lib/state.ts";
import type { WaitWindow } from "../lib/task-launch.ts";
import { createJobRecord } from "../lib/tracked-jobs.ts";
import { validateVerifyOptions } from "../lib/verify.ts";
import { connectChecked } from "./connect.ts";
import { UsageError, type CompanionFailure } from "./errors.ts";
import { legacy } from "./legacy.ts";
import { Settings, SettingsLive } from "./services/Settings.ts";
import { StateStore, StateStoreWithLock } from "./services/StateStore.ts";
import { launchTask, layer as launchLayer, type LaunchServices } from "./task-launch.ts";
import { nowIso } from "./time.ts";

const blocked = (message: string | null): Effect.Effect<void, UsageError> =>
  message === null ? Effect.void : Effect.fail(new UsageError({ message }));

/** Why `plan` cannot be approved, checked against the stored records as they are. */
const blockerIn = (state: StateData, plan: PlanJob): string | null => approvalBlocker(plan, (state.jobs ?? []).map(readJob));

/** Fail with a UsageError unless `plan` is a finished plan that can be approved now. */
export const assertApprovablePlan = (plan: StoredJob, workspace: string): Effect.Effect<void, UsageError, StateStore> =>
  Effect.gen(function* () {
    yield* blocked(blockerIn(yield* (yield* StateStore).read(workspace), plan));
  });

/**
 * Approve a plan for one builder job, under the state lock, so two approvals
 * that start together never both build it.
 */
export const reservePlanApproval = (workspace: string, planJobId: string, builderJobId: string): Effect.Effect<void, CompanionFailure, StateStore> =>
  Effect.gen(function* () {
    const at = yield* nowIso;
    const blocker = yield* (yield* StateStore).modify(workspace, (state) => {
      const plan = state.jobs?.find((job) => job.id === planJobId);
      const reason = blockerIn(state, plan ? readJob(plan) : { id: planJobId });
      if (plan && reason === null) plan["planApproval"] = approvedBy(builderJobId, at);
      return [reason, state] as const;
    });
    yield* blocked(blocker);
  });

/**
 * Reserve the plan for `builderJobId`, then run `record` (which writes the
 * builder's job record) with no interruption in between, so a plan is never
 * left approved by a job that does not exist.
 */
export const reserveForBuilder = <A, R>(
  workspace: string, planJobId: string, builderJobId: string, record: Effect.Effect<A, CompanionFailure, R>,
): Effect.Effect<A, CompanionFailure, StateStore | R> =>
  Effect.uninterruptible(reservePlanApproval(workspace, planJobId, builderJobId).pipe(Effect.andThen(record)));

export interface ApprovalRequest {
  /** The caller's workspace. */
  readonly workspace: string;
  /** The plan job's ID or prefix. */
  readonly ref: string;
  /** The approval's parsed options. */
  readonly options: ParsedOptions;
  /** The reviewer's notes. */
  readonly noteWords: ReadonlyArray<string>;
  /** Wait for the build like `run` (--wait). */
  readonly wait: WaitWindow | null;
}

export const startApproval = ({ workspace: cwdWorkspace, ref, options, noteWords, wait }: ApprovalRequest): Effect.Effect<ExitCode, CompanionFailure, StateStore | Settings | LaunchServices> =>
  Effect.gen(function* () {
    const { job: plan, workspace } = yield* legacy(() => requireJob(ref, cwdWorkspace));
    yield* assertApprovablePlan(plan, workspace);
    const flags = approvalFlags(plan, options);
    yield* legacy(() => validateVerifyOptions(flags));

    const notes = (yield* legacy(() => readPrompt(options, noteWords))) || DEFAULT_APPROVAL_NOTE;
    const explicit = options["model"];
    const model = explicit
      ? (yield* (yield* Settings).model(String(explicit), { workspace, command: "task" })).model ?? null
      : stringField(plan["request"], "model") ?? null;
    yield* connectChecked(workspace, { models: [model] });

    const id = generateJobId("task");
    const request = { taskText: notes, agentName: "build", isWrite: true, resumeSessionId: plan.opencodeSessionId, model, flags };
    const job = yield* reserveForBuilder(workspace, plan.id, id, legacy(() => createJobRecord(workspace, "task", {
      id, agent: "build", model, resumeSessionId: plan.opencodeSessionId, request,
      parentJobId: plan.id, title: plan.title ?? null, recipe: plan["recipe"] ?? null, files: plan["files"] ?? [], worktree: plan.worktree ?? null,
    })));
    return yield* launchTask(workspace, job, { background: !!options["background"], wait });
  });

/** The services an approval uses. */
export const layer = Layer.mergeAll(StateStoreWithLock, SettingsLive, launchLayer);
