// Runs the flows' Effect programs against live stores and a fake Worktree.

import { Cause, Effect, Exit, Layer, Option } from "effect";
import { TestConsole } from "effect/testing";
import type { CompanionFailure } from "../../../plugins/opencode/src/core/errors.ts";
import { layer as waitLayer, type JobWaitServices } from "../../../plugins/opencode/src/core/job-wait.ts";
import { AuditLogLive, type AuditLog } from "../../../plugins/opencode/src/core/services/AuditLog.ts";
import { FileLockLive, type FileLock } from "../../../plugins/opencode/src/core/services/FileLock.ts";
import type { StateStore } from "../../../plugins/opencode/src/core/services/StateStore.ts";
import type { Worktree } from "../../../plugins/opencode/src/core/services/Worktree.ts";
import { fakeWorktree, type WorktreeBehavior } from "./fake-services.ts";

export type Needs = Worktree | StateStore | AuditLog | FileLock | JobWaitServices;

/** The services a flow command uses, with the Worktree replaced by a fake. */
export function flowsWorld(behavior: WorktreeBehavior = {}) {
  const worktrees = fakeWorktree(behavior);
  const layer: Layer.Layer<Needs> = Layer.mergeAll(worktrees.layer, AuditLogLive, FileLockLive, waitLayer);
  return { calls: worktrees.calls, layer };
}

export const failureOf = <A>(exit: Exit.Exit<A, CompanionFailure>): CompanionFailure | undefined => {
  const found = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();
  return Option.isSome(found) ? found.value : undefined;
};

export interface Executed<A> {
  readonly exit: Exit.Exit<A, CompanionFailure>;
  readonly stdout: ReadonlyArray<string>;
}

/** Run a program with the test console; the clock is the real one, as the programs wait for real servers; the lines it printed come back with its exit. */
export const exec = <A>(program: Effect.Effect<A, CompanionFailure, Needs>, layer: Layer.Layer<Needs>): Promise<Executed<A>> =>
  Effect.runPromise(Effect.gen(function* () {
    const exit = yield* Effect.exit(program);
    return { exit, stdout: (yield* TestConsole.logLines).map(String) };
  }).pipe(Effect.provide(Layer.mergeAll(layer, TestConsole.layer))));

/** The value of a successful exit; fails the test otherwise. */
export function succeeded<A>(exit: Exit.Exit<A, CompanionFailure>): A {
  if (!Exit.isSuccess(exit)) throw new Error(`expected success, got ${failureOf(exit)?.message ?? "an interruption"}`);
  return exit.value;
}
