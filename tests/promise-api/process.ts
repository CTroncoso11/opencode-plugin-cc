import { Effect } from "effect";
import type { CompanionFailure } from "../../plugins/opencode/src/core/errors.ts";
import { toPromise } from "../../plugins/opencode/src/core/promise.ts";
import { ProcessLive, run, spawnOrphan as spawnOrphanProgram, type Process } from "../../plugins/opencode/src/core/services/Process.ts";
import type { DetachedOptions, RunOptions } from "../../plugins/opencode/src/lib/process.ts";

export const onProcess = <A>(program: Effect.Effect<A, CompanionFailure, Process>) => toPromise(program.pipe(Effect.provide(ProcessLive)));

export const runCommand = (cmd: string, args: string[], opts: RunOptions = {}) => onProcess(run(cmd, args, opts));

export const spawnOrphan = (cmd: string, args: string[], opts: DetachedOptions = {}) => onProcess(spawnOrphanProgram(cmd, args, opts));
